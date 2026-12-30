import type { PaseoAgentUpdate } from "@getpaseo/client";
import type { PaseoApi } from "./dsh-policy-service.ts";
import { hasDispatchLabel, isAntigravityProvider, isAntigravityThinkingRejected, normalizeThinkingOptionId } from "../shared/dsh-policy.ts";

/**
 * R200 A4 — run-time correction for dispatched Antigravity sessions.
 *
 * Paseo 0.23.x has no pre-update hook: creation/open are hard-rejected by ag-tier-guard.ts, while
 * post-create changes are observed through the official agent_update stream (started with
 * paseo.agents.list({includeBackground:true, subscribe:{}, sort, page})) plus ONE global local
 * `paseo.agents.subscribe()` listener. Per-session `agents.ref(id).subscribe()` is intentionally not
 * used: in @getpaseo/client 0.23.1 it only registers another callback on the same agentListeners
 * registry, so N observed AG sessions turned every upsert into N+1 processAgent invocations.
 * R226 (S-A3): the fixed long-lived `server.paseo.agents.ref(agentId).applyConfig({ thinkingOptionId })`
 * writes the cap back through the same live AgentManager.applyAgentConfig path as the retired
 * loopback setter, without reopening the runtime.
 * R239: attach is single-flight and only becomes `attached` after the first subscription + full
 * baseline scan succeeds. Transient failures release partial resources and retry with bounded
 * exponential backoff (and an explicit later attachPaseo() can re-enter immediately). Baseline
 * pagination is bounded and pins `created_at` ascending so a live `updated_at DESC` keyset cannot
 * drift while pages are being read.
 * Only dispatched Antigravity sessions on THIS host are touched; manual/top-level sessions never.
 */

export const AG_TIER_CORRECTION_WINDOW_MS = 60_000;
export const AG_TIER_CORRECTION_MAX_PER_WINDOW = 3;
export const AG_TIER_CORRECTION_TARGET = "high";
export const AG_TIER_CORRECTION_PAGE_LIMIT = 200;
export const AG_TIER_CORRECTION_MAX_PAGES = 50;
export const AG_TIER_CORRECTION_RETRY_BASE_MS = 1_000;
export const AG_TIER_CORRECTION_RETRY_MAX_MS = 30_000;
const AGENT_ID_MAX = 160;

export interface AgTierCorrectorOptions {
  setThinkingOption: (agentId: string, thinkingOptionId: string) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  onCorrected?: (agentId: string, at: number) => void;
  onHalted?: (agentId: string, haltedAt: number, until: number) => void;
  windowMs?: number;
  maxPerWindow?: number;
  /** Initial retry delay after a transient observation failure; doubles up to retryMaxMs. */
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** Bounded baseline subscription scan: page size (protocol wire maximum 200) and page cap. */
  pageLimit?: number;
  maxPages?: number;
  /** Timer seam for tests; production defaults to setTimeout/clearTimeout. */
  scheduleRetry?: (callback: () => void, delayMs: number) => () => void;
}

export interface AgTierCorrector {
  attachPaseo(paseo: PaseoApi): Promise<void>;
  dispose(): void;
}

interface AgentState {
  attemptTimes: number[];
  inFlight: boolean;
  /** True from issuing a correction until the host confirms the session left every offending tier. */
  awaitingCorrection: boolean;
  haltedUntil: number;
}

interface OwnedStreamSubscription {
  release: () => Promise<void>;
}

interface CurrentAttachment {
  target: PaseoApi;
  token: number;
  settled: boolean;
  promise: Promise<void>;
  cleanup: () => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function positiveDuration(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function releaseOwnedSubscription(subscription: OwnedStreamSubscription | null | undefined): void {
  if (!subscription) return;
  try {
    const release = subscription.release;
    void Promise.resolve(release.call(subscription)).catch(() => undefined);
  } catch {
    /* already released */
  }
}

function safeAgentId(value: string): string {
  return value.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, AGENT_ID_MAX) || "unknown";
}

/** Extract the host-authoritative agent snapshot from an official agent_update payload. */
export function agentFromAgentUpdate(update: PaseoAgentUpdate): Record<string, unknown> | null {
  const rec = asRecord(update);
  if (!rec || rec.kind !== "upsert") return null;
  return asRecord(rec.agent);
}

function isTerminalAgent(agent: Record<string, unknown>): boolean {
  if (agent.status === "closed") return true;
  return agent.archivedAt !== undefined && agent.archivedAt !== null && agent.archivedAt !== "";
}

/**
 * Pure scope check: only dispatched Antigravity sessions whose effective (or requested) thinking
 * level is outside the A4 whitelist need correction. Manual/top-level sessions never qualify.
 */
export function shouldCorrectAgTier(agent: Record<string, unknown> | null): { agentId: string; reason: string } | null {
  if (!agent) return null;
  const agentId = typeof agent.id === "string" ? agent.id.trim() : "";
  if (!agentId) return null;
  if (!isAntigravityProvider(agent.provider)) return null;
  const labels = asRecord(agent.labels);
  if (!hasDispatchLabel(labels)) return null;
  // Official AgentSnapshotPayload exposes both requested and provider-effective level.
  const effective = agent.effectiveThinkingOptionId;
  const requested = agent.thinkingOptionId;
  const offending = isAntigravityThinkingRejected(effective) ? effective : isAntigravityThinkingRejected(requested) ? requested : null;
  if (offending === null) return null;
  return { agentId, reason: normalizeThinkingOptionId(offending).slice(0, 32) };
}

export function createAgTierCorrector(options: AgTierCorrectorOptions): AgTierCorrector {
  const nowFn = options.now ?? (() => Date.now());
  const log = options.log ?? (() => {});
  const windowMs = options.windowMs ?? AG_TIER_CORRECTION_WINDOW_MS;
  const maxPerWindow = options.maxPerWindow ?? AG_TIER_CORRECTION_MAX_PER_WINDOW;
  const retryBaseMs = positiveDuration(options.retryBaseMs, AG_TIER_CORRECTION_RETRY_BASE_MS);
  const retryMaxMs = Math.max(retryBaseMs, positiveDuration(options.retryMaxMs, AG_TIER_CORRECTION_RETRY_MAX_MS));
  // R239 R2 S-3: @getpaseo/protocol@0.23.1 fetch_agents_request.page.limit is max(200).
  const pageLimit = boundedInteger(options.pageLimit, AG_TIER_CORRECTION_PAGE_LIMIT, 1, 200);
  const maxPages = boundedInteger(options.maxPages, AG_TIER_CORRECTION_MAX_PAGES, 1, 1_000);
  const scheduleRetryImpl = options.scheduleRetry ?? ((callback: () => void, delayMs: number) => {
    const timer: ReturnType<typeof setTimeout> = setTimeout(callback, delayMs);
    // A pending observation retry must never keep a short-lived Node process alive by itself;
    // the plugin host remains alive for the timer to fire and dispose() still cancels it.
    (timer as unknown as { unref?: () => void }).unref?.();
    return () => clearTimeout(timer);
  });
  const states = new Map<string, AgentState>();
  let disposed = false;
  let generation = 0;
  let current: CurrentAttachment | null = null;
  let attached: PaseoApi | null = null;
  let retryCancel: (() => void) | null = null;
  let retryTarget: PaseoApi | null = null;
  let retryAttempt = 0;

  const clearRetryTimer = (): void => {
    retryTarget = null;
    const cancel = retryCancel;
    retryCancel = null;
    if (!cancel) return;
    try { cancel(); } catch { /* timer already fired or was cancelled */ }
  };

  const detach = (): void => {
    generation += 1;
    clearRetryTimer();
    attached = null;
    const previous = current;
    current = null;
    previous?.cleanup();
  };

  const stateFor = (agentId: string): AgentState => {
    let state = states.get(agentId);
    if (!state) { state = { attemptTimes: [], inFlight: false, awaitingCorrection: false, haltedUntil: 0 }; states.set(agentId, state); }
    return state;
  };

  /** R2-S4: reclaim a closed/archived/removed session's per-agent state now. */
  const cleanupAgent = (rawId: unknown): void => {
    const agentId = typeof rawId === "string" ? rawId.trim() : "";
    if (!agentId) return;
    states.delete(agentId);
  };

  const processAgent = (agent: Record<string, unknown> | null): void => {
    if (disposed || !agent) return;
    const agentId = typeof agent.id === "string" ? agent.id.trim() : "";
    if (!agentId) return;
    if (isTerminalAgent(agent)) {
      cleanupAgent(agentId);
      return;
    }
    const target = shouldCorrectAgTier(agent);
    const existing = states.get(agentId);
    if (!target) {
      // Host confirmed both requested/effective levels are safe again: arm for a future fresh rise.
      if (existing) existing.awaitingCorrection = false;
      return;
    }
    const now = nowFn();
    const state = stateFor(target.agentId);
    state.attemptTimes = state.attemptTimes.filter((at) => now - at < windowMs);
    if (state.haltedUntil > now) return;
    if (state.haltedUntil !== 0) { state.haltedUntil = 0; state.attemptTimes = []; }
    // One external escalation can surface as several agent_update snapshots (requested/effective/
    // runtime state) before the provider confirms high. Only one correction per pending window.
    if (state.inFlight || state.awaitingCorrection) return;
    const safe = safeAgentId(target.agentId);
    if (state.attemptTimes.length >= maxPerWindow) {
      state.haltedUntil = now + windowMs;
      log(`[R200-A4] WARNING auto-correction halted for dispatched antigravity agent ${safe}: more than ${maxPerWindow} escalations within ${Math.round(windowMs / 1000)}s (last=${target.reason}); manual intervention required until the window resets`);
      options.onHalted?.(target.agentId, now, state.haltedUntil);
      return;
    }
    state.attemptTimes.push(now);
    state.inFlight = true;
    state.awaitingCorrection = true;
    void Promise.resolve()
      .then(() => options.setThinkingOption(target.agentId, AG_TIER_CORRECTION_TARGET))
      .then(() => {
        if (disposed) return;
        const at = nowFn();
        log(`[R200-A4] corrected dispatched antigravity agent ${safe}: thinking option ${target.reason} -> ${AG_TIER_CORRECTION_TARGET}`);
        options.onCorrected?.(target.agentId, at);
      }, (error: unknown) => {
        state.awaitingCorrection = false;
        if (disposed) return;
        const name = error instanceof Error ? error.name : "Error";
        log(`[R200-A4] auto-correction failed for dispatched antigravity agent ${safe}: ${name}`);
      })
      .finally(() => { state.inFlight = false; });
  };

  const scheduleRetry = (paseo: PaseoApi, delayMs: number): void => {
    if (disposed) return;
    clearRetryTimer();
    retryTarget = paseo;
    retryCancel = scheduleRetryImpl(() => {
      retryCancel = null;
      const target = retryTarget;
      retryTarget = null;
      if (disposed || !target || attached === target) return;
      if (current && !current.settled && current.target === target) return;
      void attachPaseo(target).catch(() => undefined);
    }, delayMs);
  };

  const startAttempt = (paseo: PaseoApi): Promise<void> => {
    const token = ++generation;
    let discoveryUnsubscribe: (() => void) | null = null;
    let ownedSubscription: OwnedStreamSubscription | null = null;
    // R239 R2 M-1: live updates observed ONLY while baseline pagination is in flight are fresher
    // than listed snapshots for the same id. This set is released (set to null) as soon as this
    // attach round succeeds or aborts; the steady-state listener never writes to any cache.
    let liveSeen: Set<string> | null = new Set<string>();
    const cleanup = (): void => {
      liveSeen = null;
      if (discoveryUnsubscribe) {
        const unsubscribe = discoveryUnsubscribe;
        discoveryUnsubscribe = null;
        try { unsubscribe(); } catch { /* already released */ }
      }
      if (ownedSubscription) {
        const subscription = ownedSubscription;
        ownedSubscription = null;
        releaseOwnedSubscription(subscription);
      }
    };
    const attempt: CurrentAttachment = { target: paseo, token, settled: false, promise: Promise.resolve(), cleanup };
    current = attempt;
    const isCurrent = (): boolean => !disposed && token === generation && current === attempt;

    const processListed = (entries: unknown): void => {
      if (!Array.isArray(entries)) return;
      for (const entry of entries) {
        const rec = asRecord(entry);
        const agent = asRecord(rec?.agent ?? entry);
        if (!agent || typeof agent.id !== "string") continue;
        const id = agent.id.trim();
        if (!id || !liveSeen || liveSeen.has(id)) continue;
        if (!isAntigravityProvider(agent.provider) || isTerminalAgent(agent)) continue;
        processAgent(agent);
      }
    };

    const run = async (): Promise<void> => {
      try {
        const agentsApi = (paseo as unknown as { agents?: { subscribe?: unknown; list?: unknown } } | null | undefined)?.agents;
        if (!agentsApi || typeof agentsApi.subscribe !== "function" || typeof agentsApi.list !== "function") {
          // Structural absence is not a transient rejection: log once and stay unattached so a later
          // explicit attach can retry if the host API becomes available, without scheduling timers.
          if (current === attempt) current = null;
          cleanup();
          if (!disposed && token === generation) {
            attached = null;
            log("[R200-A4] agent_update observation unavailable on this host: TypeError");
          }
          return;
        }
        const sort = [{ key: "created_at" as const, direction: "asc" as const }];
        // The ONLY local observation listener for this attachment. The owned list subscription
        // below starts the daemon agent_update stream and feeds the same client registry.
        discoveryUnsubscribe = paseo.agents.subscribe((update) => {
          if (!isCurrent()) return;
          const rec = asRecord(update);
          if (rec?.kind === "remove") {
            const removedId = typeof rec.agentId === "string" ? rec.agentId.trim() : "";
            if (removedId && liveSeen) liveSeen.add(removedId);
            cleanupAgent(rec.agentId);
            return;
          }
          const agent = agentFromAgentUpdate(update);
          if (!agent) return;
          const id = typeof agent.id === "string" ? agent.id.trim() : "";
          if (id && liveSeen) liveSeen.add(id);
          processAgent(agent);
        });
        // Official way to start the daemon agent_update stream; its release closes the stream.
        // Immutable created_at ascending sort avoids keyset drift under 0.23.1's default updated_at DESC.
        const first = await paseo.agents.list({
          includeBackground: true,
          subscribe: {},
          sort,
          page: { limit: pageLimit },
        });
        // Capture the owned subscription even when this attempt became stale while awaiting the
        // reply: a late resolve after dispose/supersede must still release the daemon stream.
        const lateSubscription = first?.subscription as OwnedStreamSubscription | undefined;
        if (lateSubscription && typeof lateSubscription.release === "function") ownedSubscription = lateSubscription;
        if (!isCurrent()) {
          cleanup();
          return;
        }
        if (!ownedSubscription) throw new Error("agent_update subscription unavailable");
        let pagesScanned = 1;
        let incompleteReason: string | null = null;
        processListed(first.entries);
        const seenCursors = new Set<string>();
        let pageInfo = asRecord(first.pageInfo);
        for (;;) {
          if (pageInfo?.hasMore !== true) break;
          if (pagesScanned >= maxPages) {
            incompleteReason = `page cap ${maxPages} reached`;
            break;
          }
          const nextCursor = typeof pageInfo.nextCursor === "string" && pageInfo.nextCursor.length > 0 ? pageInfo.nextCursor : null;
          if (!nextCursor) {
            incompleteReason = "missing next cursor";
            break;
          }
          if (seenCursors.has(nextCursor)) {
            incompleteReason = "repeated cursor";
            break;
          }
          seenCursors.add(nextCursor);
          const pageResult = await paseo.agents.list({
            includeBackground: true,
            sort,
            page: { limit: pageLimit, cursor: nextCursor },
          });
          if (!isCurrent()) {
            cleanup();
            return;
          }
          pagesScanned += 1;
          processListed(pageResult?.entries);
          pageInfo = asRecord(pageResult?.pageInfo);
        }
        if (!isCurrent()) {
          cleanup();
          return;
        }
        // Baseline pagination is complete: release the temporary dedupe set. From here on the
        // single global listener is steady-state and must retain O(1) memory for unrelated events.
        liveSeen = null;
        // Only a fully established subscription + bounded baseline marks this API as attached.
        attempt.settled = true;
        attached = paseo;
        const recoveredAfter = retryAttempt;
        retryAttempt = 0;
        clearRetryTimer();
        if (recoveredAfter > 0) {
          log(`[R200-A4] agent_update observation established on this host after ${recoveredAfter} retr${recoveredAfter === 1 ? "y" : "ies"}`);
        }
        if (incompleteReason) {
          log(`[R200-A4] baseline scan incomplete on this host after ${pagesScanned} pages: ${incompleteReason}; live agent_update events still apply`);
        }
      } catch (error) {
        cleanup();
        if (current === attempt) current = null;
        if (disposed || token !== generation) return;
        attached = null;
        const name = error instanceof Error ? error.name : "Error";
        retryAttempt += 1;
        const delayMs = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(retryAttempt - 1, 30));
        // First failure immediately; afterwards only power-of-two anniversaries (2,4,8,...) so a
        // longer host outage cannot flood the plugin log while retries remain active.
        if (retryAttempt === 1 || (retryAttempt & (retryAttempt - 1)) === 0) {
          log(`[R200-A4] agent_update observation unavailable on this host: ${name}; retry ${retryAttempt} in ${delayMs}ms`);
        }
        scheduleRetry(paseo, delayMs);
      }
    };
    const promise = run();
    attempt.promise = promise;
    return promise;
  };

  const attachPaseo = async (paseo: PaseoApi): Promise<void> => {
    if (disposed) return;
    if (attached === paseo && current?.settled === true) return;
    // Single-flight: concurrent/lifecycle-repeated attach calls for the same API share one attempt.
    if (current && !current.settled && current.target === paseo) return current.promise;
    // Explicit attach re-entry (or a new API) supersedes any previous attempt and pending retry timer.
    detach();
    return startAttempt(paseo);
  };

  return {
    attachPaseo,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      detach();
      states.clear();
    },
  };
}
