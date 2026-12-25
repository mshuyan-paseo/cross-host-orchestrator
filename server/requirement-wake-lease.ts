import { randomUUID } from "node:crypto";
import {
  buildRequirementWakeLease,
  DEFAULT_REQUIREMENT_WAKE_LEASE_TTL_MS,
  REQUIREMENT_WAKE_LEASE_MAX_TTL_MS,
  REQUIREMENT_WAKE_LEASE_METADATA_KEY,
  type RequirementWakeLease,
} from "../shared/requirement-wake.ts";
import { describeError } from "./sanitize.ts";

/**
 * R124 — writer-side coordinator for the cross-plugin SW yield lease
 * `agent.metadata["cross-host-orchestrator-requirement-wake-lease"]`.
 *
 * r2 hardening (M-02 / M-08 / 建议-3):
 *  - DUAL CLOCKS: lease wall fields (`heartbeatAt`, `ttlMs`, `leaseUntil`, `seq`) stay in wall ms
 *    because session-workbench validates them with its own wall clock; renewal timing tracks BOTH
 *    (a) a monotonic interval since the last successful write (`monotonicNow - writtenMonotonic >=
 *    ttlMs/2`, immune to wall jumps) AND (b) cross-plugin wall remaining life (`leaseUntil - wallNow
 *    <= ttlMs/2`, including already-expired) plus detected clock jumps (`|wallElapsed -
 *    monoElapsed| > clockJumpThresholdMs`). A lightweight self timer scheduled purely on the
 *    monotonic clock short-checks wall health (default every 1000ms) and immediately re-issues the
 *    lease at the current wall time after rollback or forward jump, so wall rollback never stretches
 *    the yield and a forward jump never leaves an 89s suppression gap.
 *  - GENERATION + COALESCED SINGLE WORKER: every explicit invalidation (release/untrack,
 *    releaseAll/disable, dispose, or an overlapping sync that drops a previously active controller)
 *    synchronously increments a monotonic `generation` and the sync request sequence. Only one
 *    worker/pass runs at a time; overlapping `sync()` calls coalesce onto the latest desired state.
 *    Each write checks generation/desired/disposed before AND after `await writeMetadata`; an
 *    in-flight write that returns after invalidation is immediately compensated with
 *    `{[KEY]: null}` so no ghost lease (nor later B/C ghost writes) can survive.
 *  - Only this exclusive top-level key is ever patched. Other metadata keys are never touched.
 */

export type RequirementWakeLeaseSyncStatus = "active" | "inactive" | "unknown";

export interface RequirementWakeLeaseSyncEntry {
  agentId: string;
  /** active: valid SW projection with suppression capability; inactive: release; unknown: transient read failure. */
  status: RequirementWakeLeaseSyncStatus;
}

export interface RequirementWakeLeaseRecord {
  seq: number;
  heartbeatAt: number;
  ttlMs: number;
  leaseUntil: number;
  written: boolean;
}

export type RequirementWakeLeasePatch = Record<string, RequirementWakeLease | null>;

type TimerHandle = unknown;

export interface RequirementWakeLeaseCoordinatorOptions {
  /** Unique id of this plugin instance; defaults to a random UUID. */
  instanceId?: string;
  /** Lease TTL in ms (default 180000, max 300000). */
  ttlMs?: number;
  /** Legacy wall clock injection (alias of wallNow). */
  now?: () => number;
  /** Wall clock source (ms). Defaults to Date.now. */
  wallNow?: () => number;
  /** Monotonic clock source. Defaults to performance.now for production; injected wall fake follows wallNow. */
  monotonicNow?: () => number;
  writeMetadata: (agentId: string, patch: RequirementWakeLeasePatch) => Promise<void>;
  log?: (line: string) => void;
  logError?: (line: string) => void;
  /** Retry delay after a failed write (default min(30s, ttl/6), at least 1s). */
  retryDelayMs?: number;
  /** r2 M-02: monotonic short-check cadence for wall health (default 1000ms). */
  wallCheckIntervalMs?: number;
  /** r2 M-02: wall-vs-monotonic drift threshold triggering immediate re-issue (default 5000ms). */
  clockJumpThresholdMs?: number;
  setTimer?: (callback: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
}

export interface RequirementWakeLeaseCoordinator {
  readonly instanceId: string;
  readonly ttlMs: number;
  sync(entries: readonly RequirementWakeLeaseSyncEntry[]): Promise<void>;
  nextDueAt(): number | null;
  release(agentId: string): Promise<void>;
  releaseAll(): Promise<void>;
  /** r2 M-03: true only when a successful, current-generation, unexpired wall lease is held. */
  hasActiveLease(agentId: string): boolean;
  getGeneration(): number;
  getLeaseRecord(agentId: string): RequirementWakeLeaseRecord | undefined;
  dispose(): void;
}

interface ActiveLeaseRecord {
  seq: number;
  heartbeatAt: number;
  ttlMs: number;
  leaseUntil: number;
  /** Monotonic timestamp at which this lease was issued (for mono half-TTL tracking). */
  writtenMonotonic: number;
  /** Coordinator generation that issued this lease; stale generations are never trusted by the wake gate. */
  generation: number;
}

export const DEFAULT_REQUIREMENT_LEASE_WALL_CHECK_INTERVAL_MS = 1000;
export const DEFAULT_REQUIREMENT_LEASE_CLOCK_JUMP_MS = 5000;

export function createRequirementWakeLeaseCoordinator(options: RequirementWakeLeaseCoordinatorOptions): RequirementWakeLeaseCoordinator {
  const wallNow = options.wallNow ?? options.now ?? (() => Date.now());
  const injectedWall = options.wallNow !== undefined || options.now !== undefined;
  const monotonicNow = options.monotonicNow ?? (injectedWall ? () => wallNow() : () => performance.now());
  const requestedTtl = options.ttlMs;
  const ttlMs = typeof requestedTtl === "number" && Number.isInteger(requestedTtl) && requestedTtl > 0 && requestedTtl <= REQUIREMENT_WAKE_LEASE_MAX_TTL_MS
    ? requestedTtl
    : DEFAULT_REQUIREMENT_WAKE_LEASE_TTL_MS;
  const providedInstance = typeof options.instanceId === "string" && options.instanceId.trim().length > 0 ? options.instanceId.trim() : null;
  const instanceId = providedInstance ?? `cho-${randomUUID()}`;
  const defaultRetry = Math.min(30_000, Math.max(1_000, Math.floor(ttlMs / 6)));
  const retryDelayMs = typeof options.retryDelayMs === "number" && Number.isFinite(options.retryDelayMs) && options.retryDelayMs > 0 ? options.retryDelayMs : defaultRetry;
  const wallCheckIntervalMs = typeof options.wallCheckIntervalMs === "number" && Number.isFinite(options.wallCheckIntervalMs) && options.wallCheckIntervalMs > 0
    ? Math.max(1, Math.floor(options.wallCheckIntervalMs))
    : DEFAULT_REQUIREMENT_LEASE_WALL_CHECK_INTERVAL_MS;
  const clockJumpThresholdMs = typeof options.clockJumpThresholdMs === "number" && Number.isFinite(options.clockJumpThresholdMs) && options.clockJumpThresholdMs >= 0
    ? options.clockJumpThresholdMs
    : DEFAULT_REQUIREMENT_LEASE_CLOCK_JUMP_MS;
  const log = options.log ?? (() => {});
  const logError = options.logError ?? ((line: string) => process.stderr.write(`${line}\n`));
  const defaultSetTimer = (callback: () => void, ms: number): TimerHandle => {
    const handle = setTimeout(callback, Math.max(0, ms));
    if (typeof handle === "object" && handle !== null && "unref" in handle && typeof (handle as { unref?: () => void }).unref === "function") {
      (handle as { unref: () => void }).unref();
    }
    return handle;
  };
  const defaultClearTimer = (handle: TimerHandle) => clearTimeout(handle as ReturnType<typeof setTimeout>);
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;

  /** Desired state from the latest sync; absent means inactive. */
  let desired = new Map<string, RequirementWakeLeaseSyncStatus>();
  const active = new Map<string, ActiveLeaseRecord>();
  const seqCounters = new Map<string, number>();
  /** Agents for which this instance attempted a write (so cleanup knows a key may exist). */
  const attempted = new Set<string>();
  /** Monotonic retry deadlines for failed writes or failed cleanup. */
  const retryAt = new Map<string, number>();
  const lastStatus = new Map<string, RequirementWakeLeaseSyncStatus>();
  let generation = 0;
  let disposed = false;
  let syncRequestSeq = 0;
  let processedSeq = 0;
  let passRunning = false;
  /**
   * M-08: a single-controller release/untrack invalidates the current generation. The aborted
   * generation must not immediately continue by issuing active leases for other controllers in a
   * replacement pass; only cleanup is allowed until the next explicit sync (or the next 1s
   * monotonic health check). This prevents "untrack A during A's in-flight write" from writing
   * B/C ghost leases in the same stop event.
   */
  let activeWritesPaused = false;
  let checkTimer: TimerHandle | null = null;
  const waiters: Array<{ seq: number; resolve: () => void }> = [];

  function isRecordDue(record: ActiveLeaseRecord, wall: number, mono: number): boolean {
    if (!Number.isFinite(wall) || !Number.isFinite(mono)) return true;
    const half = Math.floor(record.ttlMs / 2);
    const monoElapsed = mono - record.writtenMonotonic;
    const wallElapsed = wall - record.heartbeatAt;
    const remaining = record.leaseUntil - wall;
    if (monoElapsed >= half) return true;
    if (remaining <= half) return true;
    if (wall >= record.leaseUntil) return true;
    if (Math.abs(wallElapsed - monoElapsed) > clockJumpThresholdMs) return true;
    return false;
  }

  function clearCheckTimer(): void {
    if (checkTimer !== null) {
      clearTimer(checkTimer);
      checkTimer = null;
    }
  }

  function scheduleCheck(): void {
    clearCheckTimer();
    if (disposed) return;
    const hasRetryOrPendingCleanup = retryAt.size > 0 || attempted.size > 0;
    let hasPendingActiveDesired = false;
    if (activeWritesPaused) {
      for (const status of desired.values()) if (status === "active") hasPendingActiveDesired = true;
    }
    if (active.size === 0 && !hasRetryOrPendingCleanup && !hasPendingActiveDesired) return;
    checkTimer = setTimer(() => {
      checkTimer = null;
      onCheckTimer();
    }, wallCheckIntervalMs);
  }

  function onCheckTimer(): void {
    if (disposed) return;
    const wall = wallNow();
    const mono = monotonicNow();
    let due = activeWritesPaused && Array.from(desired.values()).some((status) => status === "active");
    if (due) activeWritesPaused = false;
    for (const [agentId, record] of active) {
      if (desired.get(agentId) !== "active") {
        due = true;
        break;
      }
      if (isRecordDue(record, wall, mono)) {
        due = true;
        break;
      }
    }
    if (!due) {
      for (const [agentId, at] of retryAt) {
        if (mono >= at) {
          // Retry a failed active write or failed inactive cleanup only while still relevant.
          if (attempted.has(agentId) || desired.get(agentId) === "active") {
            due = true;
            break;
          }
        }
      }
    }
    if (due) {
      syncRequestSeq += 1;
      kick();
    } else {
      scheduleCheck();
    }
  }

  function resolveWaiters(): void {
    for (;;) {
      const next = waiters[0];
      if (!next || next.seq > processedSeq) break;
      waiters.shift();
      next.resolve();
    }
  }

  async function cleanup(agentId: string): Promise<void> {
    if (!attempted.has(agentId)) {
      active.delete(agentId);
      retryAt.delete(agentId);
      return;
    }
    try {
      await options.writeMetadata(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: null });
      log(`[requirement-wake-lease] cleared agent=${agentId}`);
      active.delete(agentId);
      retryAt.delete(agentId);
      attempted.delete(agentId);
    } catch (error) {
      // Never leave a stale active record: the gate fails closed until cleanup succeeds.
      active.delete(agentId);
      retryAt.set(agentId, monotonicNow() + retryDelayMs);
      logError(`[requirement-wake-lease] cleanup failed agent=${agentId}: ${describeError(error)}`);
    }
  }

  async function writeLeaseGuarded(agentId: string, startGeneration: number, targetSeq: number): Promise<"written" | "failed" | "stale"> {
    if (disposed || generation !== startGeneration || syncRequestSeq !== targetSeq || desired.get(agentId) !== "active") return "stale";
    const seq = (seqCounters.get(agentId) ?? 0) + 1;
    seqCounters.set(agentId, seq);
    attempted.add(agentId);
    const wallIssued = wallNow();
    const monoIssued = monotonicNow();
    let lease: RequirementWakeLease;
    try {
      lease = buildRequirementWakeLease({ instanceId, agentId, heartbeatAt: wallIssued, seq, ttlMs });
    } catch (error) {
      retryAt.set(agentId, monotonicNow() + retryDelayMs);
      logError(`[requirement-wake-lease] build failed agent=${agentId}: ${describeError(error)}`);
      return "failed";
    }
    try {
      await options.writeMetadata(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: lease });
    } catch (error) {
      retryAt.set(agentId, monotonicNow() + retryDelayMs);
      logError(`[requirement-wake-lease] write failed agent=${agentId}: ${describeError(error)}`);
      return disposed || generation !== startGeneration || desired.get(agentId) !== "active" ? "stale" : "failed";
    }
    const stale = disposed || generation !== startGeneration || desired.get(agentId) !== "active";
    if (stale) {
      // M-08: the write left the host while an invalidation happened in flight. Compensate now
      // with {KEY:null}; never mark this as an active lease, never return to write later agents.
      active.delete(agentId);
      retryAt.delete(agentId);
      try {
        await options.writeMetadata(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: null });
        attempted.delete(agentId);
        log(`[requirement-wake-lease] cleared ghost agent=${agentId} seq=${lease.seq}`);
      } catch (error) {
        retryAt.set(agentId, monotonicNow() + retryDelayMs);
        logError(`[requirement-wake-lease] ghost cleanup failed agent=${agentId}: ${describeError(error)}`);
      }
      return "stale";
    }
    active.set(agentId, {
      seq: lease.seq,
      heartbeatAt: lease.heartbeatAt,
      ttlMs: lease.ttlMs,
      leaseUntil: lease.leaseUntil,
      writtenMonotonic: monoIssued,
      generation: startGeneration,
    });
    retryAt.delete(agentId);
    log(`[requirement-wake-lease] set agent=${agentId} seq=${lease.seq} leaseUntil=${lease.leaseUntil}`);
    return "written";
  }

  async function runPasses(): Promise<void> {
    while (processedSeq < syncRequestSeq) {
      const targetSeq = syncRequestSeq;
      const startGeneration = generation;
      const snapshot = new Map(desired);
      const ids = new Set<string>([...attempted, ...snapshot.keys()]);
      let aborted = false;
      for (const agentId of ids) {
        if (syncRequestSeq !== targetSeq) {
          aborted = true;
          break;
        }
        const status = snapshot.get(agentId) ?? "inactive";
        if (status === "active" && activeWritesPaused) continue;
        const wall = wallNow();
        const mono = monotonicNow();
        if (status === "inactive") {
          lastStatus.set(agentId, "inactive");
          if (attempted.has(agentId)) {
            const retry = retryAt.get(agentId);
            if (retry !== undefined && mono < retry) continue;
            await cleanup(agentId);
          }
          continue;
        }
        if (status === "unknown") {
          lastStatus.set(agentId, "unknown");
          const record = active.get(agentId);
          if (record) {
            const retry = retryAt.get(agentId);
            if (isRecordDue(record, wall, mono) && (retry === undefined || mono >= retry)) retryAt.set(agentId, mono + retryDelayMs);
          }
          continue;
        }
        // active desired
        if (disposed || generation !== startGeneration) {
          aborted = true;
          break;
        }
        lastStatus.set(agentId, "active");
        const record = active.get(agentId);
        const retry = retryAt.get(agentId);
        if (retry !== undefined && mono < retry) continue;
        const retryDue = retry !== undefined && mono >= retry;
        if (record && !retryDue && !isRecordDue(record, wall, mono)) continue;
        const outcome = await writeLeaseGuarded(agentId, startGeneration, targetSeq);
        if (outcome === "stale") {
          aborted = true;
          break;
        }
      }
      if (aborted) continue;
      processedSeq = targetSeq;
      // Arm the monotonic short-check before resolving callers so `await sync()` guarantees the
      // self-renewal/wall-health timer is live immediately on return.
      scheduleCheck();
      resolveWaiters();
    }
  }

  function kick(): void {
    if (passRunning) return;
    passRunning = true;
    void runPasses()
      .catch(() => {})
      .finally(() => {
        passRunning = false;
        resolveWaiters();
        scheduleCheck();
        if (processedSeq < syncRequestSeq) kick();
      });
  }

  return {
    get instanceId() { return instanceId; },
    get ttlMs() { return ttlMs; },
    async sync(entries) {
      if (disposed) return;
      const next = new Map<string, RequirementWakeLeaseSyncStatus>();
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry && typeof entry.agentId === "string" && entry.agentId.length > 0 && (entry.status === "active" || entry.status === "inactive" || entry.status === "unknown")) {
          next.set(entry.agentId, entry.status);
        }
      }
      let invalidation = false;
      for (const agentId of attempted) {
        if (next.get(agentId) !== "active") {
          invalidation = true;
          break;
        }
      }
      if (invalidation) generation += 1;
      activeWritesPaused = false; // an explicit latest-state sync always resumes active management
      desired = next;
      syncRequestSeq += 1;
      const seq = syncRequestSeq;
      const promise = new Promise<void>((resolve) => { waiters.push({ seq, resolve }); });
      kick();
      return promise;
    },
    nextDueAt() {
      let earliest: number | null = null;
      const consider = (at: number) => {
        if (!Number.isFinite(at)) return;
        if (earliest === null || at < earliest) earliest = at;
      };
      for (const [agentId, record] of active) {
        const status = lastStatus.get(agentId) ?? "active";
        if (status === "inactive") continue;
        const retry = retryAt.get(agentId);
        if (retry !== undefined) consider(retry);
        else consider(record.writtenMonotonic + Math.floor(record.ttlMs / 2));
      }
      for (const [agentId, retry] of retryAt) {
        if (active.has(agentId)) continue;
        if (lastStatus.get(agentId) === "inactive" && !attempted.has(agentId)) continue;
        consider(retry);
      }
      return earliest;
    },
    release(agentId) {
      generation += 1;
      activeWritesPaused = true;
      desired.set(agentId, "inactive");
      lastStatus.set(agentId, "inactive");
      syncRequestSeq += 1;
      const seq = syncRequestSeq;
      const promise = new Promise<void>((resolve) => { waiters.push({ seq, resolve }); });
      kick();
      return promise;
    },
    async releaseAll() {
      generation += 1;
      desired = new Map();
      syncRequestSeq += 1;
      const seq = syncRequestSeq;
      const promise = new Promise<void>((resolve) => { waiters.push({ seq, resolve }); });
      kick();
      return promise;
    },
    hasActiveLease(agentId) {
      const record = active.get(agentId);
      if (!record) return false;
      if (record.generation !== generation) return false;
      if (desired.get(agentId) !== "active") return false;
      const wall = wallNow();
      if (!Number.isFinite(wall)) return false;
      return wall < record.leaseUntil;
    },
    getGeneration() { return generation; },
    getLeaseRecord(agentId) {
      const record = active.get(agentId);
      return record ? { seq: record.seq, heartbeatAt: record.heartbeatAt, ttlMs: record.ttlMs, leaseUntil: record.leaseUntil, written: true } : undefined;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      desired = new Map();
      syncRequestSeq += 1;
      clearCheckTimer();
      // A pass/failed retry worker will clean attempted leases; an in-flight write compensates itself.
      kick();
    },
  };
}
