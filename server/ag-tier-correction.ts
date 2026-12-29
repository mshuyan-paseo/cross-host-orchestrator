import type { PaseoAgentUpdate } from "@getpaseo/client";
import type { PaseoApi } from "./dsh-policy-service.ts";
import { hasDispatchLabel, isAntigravityProvider, isAntigravityThinkingRejected, normalizeThinkingOptionId } from "../shared/dsh-policy.ts";

/**
 * R200 A4 — run-time correction for dispatched Antigravity sessions.
 *
 * Paseo 0.23.0 has no pre-update hook: creation/open are hard-rejected by ag-tier-guard.ts, while
 * post-create changes are observed through the official agent_update stream (started with
 * paseo.agents.list({subscribe:{}})) and each session's official PaseoAgentHandle.subscribe().
 * R226 (S-A3): the fixed long-lived `server.paseo.agents.ref(agentId).applyConfig({ thinkingOptionId })`
 * writes the cap back through the same live AgentManager.applyAgentConfig path as the retired
 * loopback setter, without reopening the runtime.
 * Only dispatched Antigravity sessions on THIS host are touched; manual/top-level sessions never.
 */

export const AG_TIER_CORRECTION_WINDOW_MS = 60_000;
export const AG_TIER_CORRECTION_MAX_PER_WINDOW = 3;
export const AG_TIER_CORRECTION_TARGET = "high";
const AGENT_ID_MAX = 160;

export interface AgTierCorrectorOptions {
  setThinkingOption: (agentId: string, thinkingOptionId: string) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  onCorrected?: (agentId: string, at: number) => void;
  onHalted?: (agentId: string, haltedAt: number, until: number) => void;
  windowMs?: number;
  maxPerWindow?: number;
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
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
  const states = new Map<string, AgentState>();
  const handleUnsubscribers = new Map<string, () => void>();
  let disposed = false;
  let attachToken = 0;
  let attached: PaseoApi | null = null;
  let streamUnsubscribe: (() => void) | null = null;
  let streamRelease: { release: () => Promise<void> } | null = null;

  const detach = (): void => {
    attachToken += 1;
    if (streamUnsubscribe) { try { streamUnsubscribe(); } catch { /* already released */ } streamUnsubscribe = null; }
    if (streamRelease) { const release = streamRelease.release; streamRelease = null; try { void Promise.resolve(release.call(streamRelease)).catch(() => undefined); } catch { /* already released */ } }
    for (const unsubscribe of handleUnsubscribers.values()) { try { unsubscribe(); } catch { /* handle already gone */ } }
    handleUnsubscribers.clear();
    attached = null;
  };

  const stateFor = (agentId: string): AgentState => {
    let state = states.get(agentId);
    if (!state) { state = { attemptTimes: [], inFlight: false, awaitingCorrection: false, haltedUntil: 0 }; states.set(agentId, state); }
    return state;
  };

  /** R2-S4: release a closed/archived/removed session's handle listener and per-agent state now. */
  const cleanupAgent = (rawId: unknown): void => {
    const agentId = typeof rawId === "string" ? rawId.trim() : "";
    if (!agentId) return;
    const unsubscribe = handleUnsubscribers.get(agentId);
    if (unsubscribe) {
      handleUnsubscribers.delete(agentId);
      try { unsubscribe(); } catch { /* handle already gone */ }
    }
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

  const ensureHandle = (paseo: PaseoApi, rawId: unknown): string | null => {
    const agentId = typeof rawId === "string" ? rawId.trim() : "";
    if (!agentId || handleUnsubscribers.has(agentId)) return agentId || null;
    try {
      const handle = paseo.agents.ref(agentId);
      const unsubscribe = handle.subscribe((update) => {
        if (disposed) return;
        const rec = asRecord(update);
        if (rec?.kind === "remove") {
          cleanupAgent(rec.agentId);
          return;
        }
        const agent = agentFromAgentUpdate(update);
        if (agent) processAgent(agent);
      });
      handleUnsubscribers.set(agentId, unsubscribe);
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      log(`[R200-A4] unable to observe dispatched antigravity agent ${safeAgentId(agentId)}: ${name}`);
    }
    return agentId;
  };

  const attachPaseo = async (paseo: PaseoApi): Promise<void> => {
    if (disposed) return;
    if (attached === paseo) return;
    detach();
    const token = attachToken;
    attached = paseo;
    try {
      // Global local listener is used ONLY to discover new agent ids; per-agent observation below
      // is registered through the official PaseoAgentHandle.subscribe API.
      const discovery = paseo.agents.subscribe((update) => {
        if (disposed || token !== attachToken) return;
        const rec = asRecord(update);
        if (rec?.kind === "remove") {
          cleanupAgent(rec.agentId);
          return;
        }
        const agent = agentFromAgentUpdate(update);
        if (!agent) return;
        const id = typeof agent.id === "string" ? agent.id.trim() : "";
        if (!id) return;
        if (!handleUnsubscribers.has(id) && !isTerminalAgent(agent)) {
          if (!isAntigravityProvider(agent.provider)) return;
          // Register the handle BEFORE processing this first update; later updates flow through it.
          ensureHandle(paseo, id);
        }
        processAgent(agent);
      });
      streamUnsubscribe = discovery;
      // Official way to start the daemon agent_update stream; its release closes the stream.
      const listed = await paseo.agents.list({ includeBackground: true, subscribe: {} });
      if (disposed || token !== attachToken) {
        try { await listed.subscription?.release(); } catch { /* already released */ }
        return;
      }
      streamRelease = listed.subscription ?? null;
      for (const entry of listed.entries) {
        const rec = asRecord(entry);
        const agent = asRecord(rec?.agent ?? entry);
        if (!agent || typeof agent.id !== "string") continue;
        if (!isAntigravityProvider(agent.provider) || isTerminalAgent(agent)) continue;
        ensureHandle(paseo, agent.id);
        processAgent(agent);
      }
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      log(`[R200-A4] agent_update observation unavailable on this host: ${name}`);
    }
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
