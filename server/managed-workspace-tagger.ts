import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  MANAGED_WORKSPACE_METADATA_KEY,
  buildManagedWorkspaceMetadata,
  extractCreateWorkspaceCall,
  isManagedWorkspaceMetadata,
  isManagedWorkspaceOptOut,
} from "../shared/managed-workspace.ts";
import { sanitizeErrorText } from "./sanitize.ts";
import { QueryDeadline } from "./target-host-client.ts";
import type { PaseoServiceApi } from "./service-paseo.ts";
import type { OrchestratorRole } from "../shared/scheduler.ts";

/**
 * R252 (REQ-38) — controller-side cross-host `create_workspace` auto-tagger.
 *
 * Paseo 0.23.1 does not forward `callerAgentId` over the wire for cross-host
 * `create_workspace(serverId)` calls, so the target host's `workspace.create.before` cannot prove
 * who created the workspace. The controller closes that gap by observing completed tool calls on
 * registered controller-root timelines and applying the managed marker through the remote host's
 * public `workspaces.ref(id).setMetadata` API.
 *
 * Two capture channels feed the same callId-deduped pipeline:
 *  1. realtime: `notification-delivery.ts` forwards every completed timeline `tool_call` via its
 *     optional `onToolCallCompleted(controllerAgentId, item)` callback;
 *  2. fallback: this module's own `agent.turn.after` hook reads ONLY entries strictly matching the
 *     hook's non-blank `turnId` on a registered controller root. It walks bounded
 *     `timeline.pages({ direction: "tail", wholeTurns: true })` pages (max 20 under one shared
 *     deadline) to cover large turns spanning pages, or gracefully falls back to one
 *     `refetch({ direction: "tail", limit: 1, wholeTurns: true })` page on older hosts without
 *     `pages`. Missing/null/blank turnId, pages without a matching entry, and older turns are
 *     never scanned (no tail-entry fallback, no cross-turn bleed).
 *
 * Enabled ONLY when `getRole() === "controller"` (independent of notification-delivery settings)
 * and only through the fixed long-lived `server.paseo` service identity. Local/self, explicit
 * opt-out and already-managed calls cause no remote write. Each remote client is released exactly
 * once in a finally; transient failures get exactly one bounded retry; final failures emit one
 * sanitized stderr line and are NOT remembered in the completed-call FIFO.
 */

export const DEFAULT_TAGGER_TIMEOUT_MS = 10_000;
export const DEFAULT_TAGGER_RETRY_DELAY_MS = 2_000;
export const DEFAULT_TAGGER_MAX_PROCESSED_CALL_IDS = 500;
export const DEFAULT_TAGGER_MAX_TIMELINE_PAGES = 20;
export const REMOTE_API_DISPOSE_TIMEOUT_MS = 2_000;
const MAX_TRACKED_ROOTS = 2_000;

export interface ManagedWorkspaceTaggerOptions {
  /** Fixed long-lived `server.paseo` service identity. Never a hook-scoped API. */
  paseo: PaseoServiceApi;
  addHook: PluginServerContext["addHook"];
  getRole: () => OrchestratorRole;
  /** Optional additional root-identity predicate (for example from the caller's registry). */
  isControllerRoot?: (agentId: string) => boolean;
  now?: () => number;
  log?: (line: string) => void;
  logError?: (line: string) => void;
  /** Injectable bounded retry wait; defaults to an unref'd real timer. */
  delay?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  retryDelayMs?: number;
  maxProcessedCallIds?: number;
  /** R252 r2: max `timeline.pages()` pages scanned by one fallback under its shared deadline. */
  maxTimelinePages?: number;
  /** R252 r2 S-02: bounded wait for a hung remote client release; defaults to 2000ms. */
  disposeTimeoutMs?: number;
}

export interface ManagedWorkspaceTaggerService {
  trackControllerRoot(agentId: string): void;
  /** Synchronous callback surface wired into notification-delivery. */
  onToolCallCompleted(controllerAgentId: string, item: unknown): void;
  /** Awaitable pipeline entry used by tests and the fallback scanner. */
  handleCompletedToolCall(controllerAgentId: string, item: unknown): Promise<void>;
  dispose(): void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function nonBlankString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finitePositive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * R252 r2 S-02: release a remote client without ever letting a hung `dispose()` pin `finally` or
 * the inFlight callId set. The timer is unref'd and cleared as soon as either side settles; late
 * rejections/resolutions are swallowed and never cause a second dispose.
 */
export function releaseRemoteApiBounded(
  remoteApi: Pick<PaseoServiceApi, "dispose">,
  timeoutMs: number = REMOTE_API_DISPOSE_TIMEOUT_MS,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(finish, Math.max(1, finitePositive(timeoutMs, REMOTE_API_DISPOSE_TIMEOUT_MS)));
    try { (timer as { unref?: () => void }).unref?.(); } catch { /* best-effort unref */ }
    try {
      Promise.resolve(remoteApi.dispose()).then(finish, finish);
    } catch {
      finish();
    }
  });
}

function firstNumericSeq(entry: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = entry[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * Official FetchAgentTimelinePayload pages carry entries in chronological ascending order (oldest
 * first, newest last). `pages({direction:"tail"})` yields the newest page first, so per page we
 * walk newest→oldest to honor the "seen target then older turn" stop rule. Legacy/synthetic pages
 * without numeric seq metadata are already expected newest→oldest (or homogeneous turns).
 */
function orderPageEntriesNewestFirst(entries: Record<string, unknown>[]): Record<string, unknown>[] {
  let first: number | undefined;
  let last: number | undefined;
  for (const entry of entries) {
    const seq = firstNumericSeq(entry, ["seqStart", "seq"]);
    if (seq === undefined) continue;
    if (first === undefined) first = seq;
    last = seq;
  }
  if (first !== undefined && last !== undefined && last > first) return [...entries].reverse();
  return entries;
}

export function createManagedWorkspaceTagger(options: ManagedWorkspaceTaggerOptions): ManagedWorkspaceTaggerService {
  const paseo = options.paseo;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  const logError = options.logError ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const delay = options.delay ?? ((ms: number) => new Promise<void>((resolve) => {
    const handle = setTimeout(resolve, ms);
    (handle as { unref?: () => void }).unref?.();
  }));
  const timeoutMs = finitePositive(options.timeoutMs, DEFAULT_TAGGER_TIMEOUT_MS);
  const retryDelayMs = finitePositive(options.retryDelayMs, DEFAULT_TAGGER_RETRY_DELAY_MS);
  const maxProcessedCallIds = Math.max(1, Math.floor(finitePositive(options.maxProcessedCallIds, DEFAULT_TAGGER_MAX_PROCESSED_CALL_IDS)));
  const maxTimelinePages = Math.max(1, Math.floor(finitePositive(options.maxTimelinePages, DEFAULT_TAGGER_MAX_TIMELINE_PAGES)));
  const disposeTimeoutMs = finitePositive(options.disposeTimeoutMs, REMOTE_API_DISPOSE_TIMEOUT_MS);

  let disposed = false;
  const hookRemovers: Array<() => void> = [];
  const trackedRoots = new Set<string>();
  const processedCallIds = new Set<string>();
  const inFlightCallIds = new Set<string>();

  function safeWrite(sink: (line: string) => void, line: string): void {
    if (disposed) return;
    try {
      sink(line);
    } catch {
      // Logging must never break tagging or hooks.
    }
  }

  function safeLogValue(value: unknown): string {
    return sanitizeErrorText(typeof value === "string" ? value : String(value ?? ""));
  }

  function rememberProcessed(callId: string): void {
    if (processedCallIds.has(callId)) return;
    processedCallIds.add(callId);
    while (processedCallIds.size > maxProcessedCallIds) {
      const oldest = processedCallIds.values().next().value;
      if (typeof oldest !== "string") break;
      processedCallIds.delete(oldest);
    }
  }

  function trackControllerRoot(agentId: string): void {
    if (disposed) return;
    const id = nonBlankString(agentId);
    if (!id) return;
    trackedRoots.add(id);
    while (trackedRoots.size > MAX_TRACKED_ROOTS) {
      const oldest = trackedRoots.values().next().value;
      if (typeof oldest !== "string") break;
      trackedRoots.delete(oldest);
    }
  }

  function isTrackedControllerRoot(agentId: string): boolean {
    if (trackedRoots.has(agentId)) return true;
    if (typeof options.isControllerRoot === "function") {
      try {
        return options.isControllerRoot(agentId) === true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function isControllerRole(): boolean {
    try {
      return options.getRole() === "controller";
    } catch {
      return false;
    }
  }

  /**
   * One bounded remote-tagging attempt. Deterministic skips (self host / unregistered host)
   * resolve normally; transient/unavailable-host failures throw so the bounded retry applies.
   */
  async function attemptTag(controllerAgentId: string, serverId: string, workspaceId: string): Promise<void> {
    const deadline = new QueryDeadline(timeoutMs);
    try {
      let rawDirectory: unknown;
      try {
        rawDirectory = await deadline.race(paseo.hosts.list());
      } catch (err) {
        throw err;
      }
      if (disposed) return;
      if (!isPlainRecord(rawDirectory)) throw new Error("hosts.list returned a malformed directory");
      const self = isPlainRecord(rawDirectory.self) ? rawDirectory.self : null;
      const selfServerId = self ? nonBlankString(self.serverId) : undefined;
      if (!selfServerId) throw new Error("hosts.list returned no self serverId");
      if (!Array.isArray(rawDirectory.hosts)) throw new Error("hosts.list returned a malformed hosts list");
      if (serverId === selfServerId) return;
      const host = (rawDirectory.hosts as unknown[]).find(
        (entry): entry is Record<string, unknown> => isPlainRecord(entry) && entry.serverId === serverId,
      );
      if (!host) return; // Unregistered host: deterministic skip, remembered by callId.
      if (host.enabled !== true || host.status !== "online") {
        throw new Error(`target host ${serverId} is unavailable (enabled=${String(host.enabled)}, status=${String(host.status)})`);
      }
      if (disposed) return;
      const patch = {
        [MANAGED_WORKSPACE_METADATA_KEY]: buildManagedWorkspaceMetadata({
          source: "controller-timeline",
          createdByAgentId: controllerAgentId,
          createdByServerId: selfServerId,
          createdAt: new Date(now()).toISOString(),
        }),
      } as unknown as Parameters<ReturnType<PaseoServiceApi["workspaces"]["ref"]>["setMetadata"]>[0];
      const pendingClient = paseo.hosts.client(serverId);
      let remoteApi: PaseoServiceApi;
      try {
        remoteApi = await deadline.race(pendingClient);
      } catch (err) {
        // A client that answers after the deadline is released as soon as it arrives, exactly once.
        void pendingClient.then((client) => client.dispose()).catch(() => undefined);
        throw err;
      }
      let released = false;
      const release = async (): Promise<void> => {
        if (released) return;
        released = true;
        try {
          await releaseRemoteApiBounded(remoteApi, disposeTimeoutMs);
        } catch {
          // Release failures must not mask the tagging result or force a second dispose.
        }
      };
      try {
        if (disposed) return;
        await deadline.race(remoteApi.workspaces.ref(workspaceId).setMetadata(patch));
      } finally {
        await release();
      }
    } finally {
      deadline.dispose();
    }
  }

  async function handleCompletedToolCall(controllerAgentId: string, item: unknown): Promise<void> {
    if (disposed) return;
    // R252 r2 M-02: realtime/direct deliveries share the exact same tracked-controller-root boundary
    // as the agent.turn.after fallback. Untracked interactive roots are never tagged via realtime.
    if (!isTrackedControllerRoot(controllerAgentId)) return;
    if (!isControllerRole()) return;
    const extracted = extractCreateWorkspaceCall(item);
    if (!extracted) return;
    const { callId, serverId, explicitMetadata, workspaceId } = extracted;
    if (processedCallIds.has(callId) || inFlightCallIds.has(callId)) return;
    if (isManagedWorkspaceOptOut(explicitMetadata)) {
      rememberProcessed(callId);
      return;
    }
    if (isManagedWorkspaceMetadata(explicitMetadata)) {
      // Already carries a valid managed marker atomically from the target host; no remote write.
      rememberProcessed(callId);
      return;
    }
    if (!serverId) {
      // Local creation: target-host workspace.create.before or local semantics own this case.
      rememberProcessed(callId);
      return;
    }
    inFlightCallIds.add(callId);
    try {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        if (disposed) return;
        try {
          await attemptTag(controllerAgentId, serverId, workspaceId);
        } catch (err) {
          if (disposed) return;
          if (attempt < 2) {
            await delay(retryDelayMs);
            if (disposed) return;
            continue;
          }
          const safeError = sanitizeErrorText(err);
          safeWrite(
            logError,
            `[managed-workspace-tagger] failed to tag workspace=${safeLogValue(workspaceId)} server=${safeLogValue(serverId)} call=${safeLogValue(callId)} agent=${safeLogValue(controllerAgentId)}: ${safeError}`,
          );
          return; // Not remembered: a later delivery of the same call may retry.
        }
        if (disposed) return;
        rememberProcessed(callId);
        return;
      }
    } finally {
      inFlightCallIds.delete(callId);
    }
  }

  function onToolCallCompleted(controllerAgentId: string, item: unknown): void {
    if (disposed) return;
    void handleCompletedToolCall(controllerAgentId, item).catch(() => undefined);
  }

  async function scanTurnTimeline(agentId: string, turnId: unknown): Promise<void> {
    if (disposed) return;
    // R252 r2 M-01: missing/null/blank turnId is an empty scan; never fetch or inspect tail entries.
    const targetTurnId = nonBlankString(turnId);
    if (targetTurnId === undefined) return;
    const deadline = new QueryDeadline(timeoutMs);
    const candidates: Record<string, unknown>[] = [];
    try {
      const timeline = paseo.agents.ref(agentId).timeline as {
        pages?: (options: { direction: "tail"; wholeTurns: true }) => AsyncIterable<unknown>;
        refetch: (options: { direction: "tail"; limit: 1; wholeTurns: true }) => Promise<unknown>;
      };
      if (typeof timeline.pages === "function") {
        let iterator: AsyncIterator<unknown> | undefined;
        try {
          const iterable = timeline.pages({ direction: "tail", wholeTurns: true });
          if (iterable && typeof (iterable as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function") {
            iterator = (iterable as AsyncIterable<unknown>)[Symbol.asyncIterator]();
          }
          if (!iterator) {
            safeWrite(
              logError,
              `[managed-workspace-tagger] timeline scan returned malformed entries agent=${safeLogValue(agentId)}`,
            );
            return;
          }
          let seenTargetTurn = false;
          for (let pageIndex = 0; pageIndex < maxTimelinePages; pageIndex += 1) {
            if (disposed) return;
            const next = await deadline.race(Promise.resolve(iterator.next()));
            if (disposed) return;
            if (next.done) break;
            const rawPage: unknown = next.value;
            if (!isPlainRecord(rawPage) || !Array.isArray(rawPage.entries)) {
              safeWrite(
                logError,
                `[managed-workspace-tagger] timeline scan returned malformed entries agent=${safeLogValue(agentId)}`,
              );
              return;
            }
            const pageEntries = (rawPage.entries as unknown[]).filter((entry): entry is Record<string, unknown> => isPlainRecord(entry));
            if (pageEntries.length === 0) break;
            const ordered = orderPageEntriesNewestFirst(pageEntries);
            let pageMatches = 0;
            let stopPaging = false;
            for (const entry of ordered) {
              if (entry.turnId === targetTurnId) {
                seenTargetTurn = true;
                pageMatches += 1;
                candidates.push(entry);
              } else if (seenTargetTurn) {
                // Once the target turn has been seen, a non-target entry is an older turn: stop
                // paging immediately and never scan other turns.
                stopPaging = true;
                break;
              }
            }
            if (stopPaging) break;
            // No matching entry on the returned page (for example a newer turn already started):
            // this is an empty result; never walk further back into other turns.
            if (pageMatches === 0) break;
            if (rawPage.hasOlder !== true) break;
          }
        } finally {
          try {
            const returned = iterator?.return?.();
            if (returned && typeof (returned as Promise<unknown>).catch === "function") {
              void (returned as Promise<unknown>).catch(() => undefined);
            }
          } catch {
            // Closing a best-effort iterator must never disturb the turn lifecycle.
          }
        }
      } else {
        const raw = await deadline.race(timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true }));
        if (disposed) return;
        if (!isPlainRecord(raw) || !Array.isArray(raw.entries)) {
          safeWrite(
            logError,
            `[managed-workspace-tagger] timeline scan returned malformed entries agent=${safeLogValue(agentId)}`,
          );
          return;
        }
        const entries = (raw.entries as unknown[]).filter((entry): entry is Record<string, unknown> => isPlainRecord(entry));
        for (const entry of entries) {
          if (entry.turnId === targetTurnId) candidates.push(entry);
        }
      }
    } catch (err) {
      if (disposed) return;
      safeWrite(
        logError,
        `[managed-workspace-tagger] timeline scan failed agent=${safeLogValue(agentId)}: ${sanitizeErrorText(err)}`,
      );
      return;
    } finally {
      deadline.dispose();
    }
    if (disposed) return;
    for (const entry of candidates) {
      if (disposed) return;
      await handleCompletedToolCall(agentId, entry.item);
    }
  }

  function registerHook(name: Parameters<PluginServerContext["addHook"]>[0], handler: (...args: never[]) => unknown): void {
    const remove = options.addHook(name, handler as never) as unknown;
    if (typeof remove === "function") hookRemovers.push(remove as () => void);
  }

  registerHook("agent.turn.after", async ({ agent, turnId }: { agent?: unknown; turnId?: unknown }) => {
    if (disposed) return;
    try {
      if (!isControllerRole()) return;
      const record = isPlainRecord(agent) ? agent : null;
      const id = record ? nonBlankString(record.id) : undefined;
      if (!id || !isTrackedControllerRoot(id)) return;
      await scanTurnTimeline(id, turnId);
    } catch {
      // Fallback scanning is best effort and must never throw into the host turn lifecycle.
    }
  });

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const remove of hookRemovers.splice(0)) {
      try {
        remove();
      } catch {
        // Host may already have torn down the hook registry.
      }
    }
    trackedRoots.clear();
    processedCallIds.clear();
    inFlightCallIds.clear();
  }

  return { trackControllerRoot, onToolCallCompleted, handleCompletedToolCall, dispose };
}
