import { randomUUID } from "node:crypto";
import {
  buildRequirementWakeLease,
  DEFAULT_REQUIREMENT_WAKE_LEASE_TTL_MS,
  readRequirementWakeLeaseValue,
  REQUIREMENT_WAKE_LEASE_MAX_TTL_MS,
  REQUIREMENT_WAKE_LEASE_METADATA_KEY,
  type RequirementWakeLease,
} from "../shared/requirement-wake.ts";
import { describeError } from "./sanitize.ts";

/**
 * R124 — writer-side coordinator for the cross-plugin SW yield lease
 * `agent.metadata["cross-host-orchestrator-requirement-wake-lease"]`.
 *
 * r2 hardening (M-02 / M-08 / 建议-3) retained below; r3 final closure adds:
 *  - P-01 bounded monotonic write timeout (default 5000ms): a hung setMetadata can never pin
 *    `passRunning`/`evaluatorRunning`. Timeout is treated as a bounded failed write; the worker
 *    releases immediately and continues other controllers. The timed-out underlying promise is
 *    tracked: a late resolve on an invalidated controller (untrack/disable/dispose/newer seq)
 *    automatically triggers a bounded `{[KEY]:null}` ghost compensation, while a newer confirmed
 *    seq is never erased (it is restored/idempotently re-asserted instead).
 *  - P-02 `hasActiveLease(agentId, wallNow?, monotonicNow?)` validates BOTH clocks: local monotonic
 *    lifetime plus the exact shared `readRequirementWakeLeaseValue` rules used by the real SW
 *    reader (including future-skew rejection after a wall rollback). A lease the SW would reject
 *    is never treated as an active yield gate.
 *  - R-01 two-level generations: globalGeneration changes only on releaseAll/disable/dispose;
 *    per-controller `controllerGenerations` change on single release/untrack/sync invalidation of
 *    that controller only. Untracking B never invalidates healthy peers A/C.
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
  /** Retry delay after a failed/timed-out write (default min(30s, ttl/6), at least 1s). */
  retryDelayMs?: number;
  /** r3 P-01: monotonic per-write timeout (default 5000ms); timeout behaves as a bounded write failure. */
  writeTimeoutMs?: number;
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
  readonly writeTimeoutMs: number;
  sync(entries: readonly RequirementWakeLeaseSyncEntry[]): Promise<void>;
  nextDueAt(): number | null;
  release(agentId: string): Promise<void>;
  releaseAll(): Promise<void>;
  /**
   * r3 P-02: true only when a successful, current-global/current-controller-generation,
   * monotonically unexpired lease is ALSO accepted by the shared SW-equivalent wall reader at the
   * supplied (or current) wall time. Optional explicit wall/monotonic timestamps aid deterministic tests.
   */
  hasActiveLease(agentId: string, wallNow?: number, monotonicNow?: number): boolean;
  /** Global generation (only releaseAll/disable/dispose bump it). */
  getGeneration(): number;
  getControllerGeneration(agentId: string): number;
  getLeaseRecord(agentId: string): RequirementWakeLeaseRecord | undefined;
  dispose(): void;
}

interface ActiveLeaseRecord {
  agentId: string;
  seq: number;
  heartbeatAt: number;
  ttlMs: number;
  leaseUntil: number;
  /** Monotonic timestamp at which this lease was issued (for mono half-TTL tracking). */
  writtenMonotonic: number;
  /** Global generation at issue; releaseAll/disable/dispose invalidates every record. */
  globalGeneration: number;
  /** Per-controller generation at issue; untrack/release(agent) invalidates only that controller. */
  controllerGeneration: number;
  /** Full validated lease object used for same-source wall validity checks / restoration. */
  lease: RequirementWakeLease;
}

interface TimedOutAttempt {
  agentId: string;
  seq: number;
  globalGeneration: number;
  controllerGeneration: number;
  lease: RequirementWakeLease;
  writtenMonotonic: number;
}

type WriteOutcome =
  | { status: "ok" }
  | { status: "error"; error: unknown }
  | { status: "timeout" };

type LateOutcome = { kind: "resolved" } | { kind: "rejected"; error: unknown };

export const DEFAULT_REQUIREMENT_LEASE_WALL_CHECK_INTERVAL_MS = 1000;
export const DEFAULT_REQUIREMENT_LEASE_CLOCK_JUMP_MS = 5000;
export const DEFAULT_REQUIREMENT_LEASE_WRITE_TIMEOUT_MS = 5000;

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
  const requestedWriteTimeout = options.writeTimeoutMs;
  const writeTimeoutMs = typeof requestedWriteTimeout === "number" && Number.isFinite(requestedWriteTimeout) && requestedWriteTimeout > 0
    ? Math.max(1, Math.floor(requestedWriteTimeout))
    : DEFAULT_REQUIREMENT_LEASE_WRITE_TIMEOUT_MS;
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
  /** Monotonic retry deadlines for failed/timed-out writes or failed/timed-out cleanup. */
  const retryAt = new Map<string, number>();
  const lastStatus = new Map<string, RequirementWakeLeaseSyncStatus>();
  /** r3 R-01: global invalidation only releaseAll/disable/dispose. */
  let globalGeneration = 0;
  /** r3 R-01: per-controller invalidation for untrack/release(agentId)/that controller's sync drop. */
  const controllerGenerations = new Map<string, number>();
  /** Underlying writes (including timed-out ones) still unsettled, keyed by agent -> issued seq set. */
  const outstandingSeqWrites = new Map<string, Set<number>>();
  /** Timed-out old seqs that resolved late while newer writes were outstanding; resolved on later settle. */
  const staleGhostSeqs = new Map<string, Set<number>>();
  const staleGhostResolving = new Set<string>();
  let disposed = false;
  let syncRequestSeq = 0;
  let processedSeq = 0;
  let passRunning = false;
  /**
   * M-08: a single-controller release/untrack temporarily pauses active writes only for the
   * replacement pass triggered by that stop event (cleanup still runs); healthy peers' already
   * confirmed leases remain valid and the next sync/1s health check resumes normal management.
   */
  let activeWritesPaused = false;
  let checkTimer: TimerHandle | null = null;
  const waiters: Array<{ seq: number; resolve: () => void }> = [];

  function getControllerGeneration(agentId: string): number {
    return controllerGenerations.get(agentId) ?? 0;
  }

  function bumpControllerGeneration(agentId: string): void {
    controllerGenerations.set(agentId, getControllerGeneration(agentId) + 1);
  }

  function isRecordCurrent(agentId: string, record: ActiveLeaseRecord): boolean {
    if (disposed) return false;
    if (desired.get(agentId) !== "active") return false;
    if (record.globalGeneration !== globalGeneration) return false;
    if (record.controllerGeneration !== getControllerGeneration(agentId)) return false;
    return true;
  }

  function addOutstanding(agentId: string, seq: number): void {
    let set = outstandingSeqWrites.get(agentId);
    if (!set) {
      set = new Set();
      outstandingSeqWrites.set(agentId, set);
    }
    set.add(seq);
  }

  function removeOutstanding(agentId: string, seq: number): void {
    const set = outstandingSeqWrites.get(agentId);
    if (!set) return;
    set.delete(seq);
    if (set.size === 0) outstandingSeqWrites.delete(agentId);
  }

  function hasOutstandingNewer(agentId: string, seq: number): boolean {
    const set = outstandingSeqWrites.get(agentId);
    if (!set) return false;
    for (const candidate of set) if (candidate > seq) return true;
    return false;
  }

  function addStaleGhost(agentId: string, seq: number): void {
    let set = staleGhostSeqs.get(agentId);
    if (!set) {
      set = new Set();
      staleGhostSeqs.set(agentId, set);
    }
    set.add(seq);
  }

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
      if (desired.get(agentId) !== "active" || record.globalGeneration !== globalGeneration || record.controllerGeneration !== getControllerGeneration(agentId)) {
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

  /**
   * r3 P-01 bounded write primitive. The underlying promise is always observed (no unhandled
   * rejection). A settled-before-timeout call clears its timeout timer. If timeout fires first,
   * the outer promise resolves `{status:"timeout"}` immediately, and a later underlying settle is
   * delivered to `onLate` so the coordinator can compensate stale ghosts without blocking the pass.
   */
  function writeMetadataBounded(
    agentId: string,
    patch: RequirementWakeLeasePatch,
    hooks?: { onLate?: (late: LateOutcome) => void; trackedSeq?: number },
  ): Promise<WriteOutcome> {
    let finished = false;
    let timer: TimerHandle | null = null;
    let resolveOuter!: (outcome: WriteOutcome) => void;
    const outer = new Promise<WriteOutcome>((resolve) => { resolveOuter = resolve; });
    const trackedSeq = hooks?.trackedSeq;
    if (trackedSeq !== undefined) addOutstanding(agentId, trackedSeq);
    const underlying = Promise.resolve().then(() => options.writeMetadata(agentId, patch));
    underlying.then(
      () => {
        if (trackedSeq !== undefined) removeOutstanding(agentId, trackedSeq);
        if (finished) {
          try { hooks?.onLate?.({ kind: "resolved" }); } catch { /* compensation is best-effort async */ }
          return;
        }
        finished = true;
        if (timer !== null) { clearTimer(timer); timer = null; }
        resolveOuter({ status: "ok" });
      },
      (error) => {
        if (trackedSeq !== undefined) removeOutstanding(agentId, trackedSeq);
        if (finished) {
          try { hooks?.onLate?.({ kind: "rejected", error }); } catch { /* already logged at timeout */ }
          return;
        }
        finished = true;
        if (timer !== null) { clearTimer(timer); timer = null; }
        resolveOuter({ status: "error", error });
      },
    );
    const armTimeout = (): void => {
      if (finished || timer !== null) return;
      timer = setTimer(() => {
        if (finished) return;
        finished = true;
        timer = null;
        resolveOuter({ status: "timeout" });
      }, writeTimeoutMs);
    };
    // Arm the timeout in a microtask: real Node microtasks run before any future timer, while
    // synchronous fake-clock advance loops finish their current tick before the timer is inserted.
    // Immediate microtask-settled writes therefore clear it before it can ever fire (same ordering
    // as a real immediately-resolved setMetadata promise vs. a later macrotask timeout).
    queueMicrotask(armTimeout);
    return outer;
  }

  async function restoreLatestLease(agentId: string, record: ActiveLeaseRecord): Promise<boolean> {
    // Re-assert the newer confirmed lease object (same seq, never a new/incremented lease and
    // never {KEY:null}) if an older timed-out write committed after it.
    const outcome = await writeMetadataBounded(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: record.lease }, {
      onLate: (late) => {
        if (late.kind !== "resolved") return;
        const latest = active.get(agentId);
        if (latest && latest.seq > record.seq && isRecordCurrent(agentId, latest)) void restoreLatestLease(agentId, latest);
      },
    });
    if (outcome.status === "ok") {
      log(`[requirement-wake-lease] restored newer lease agent=${agentId} seq=${record.seq}`);
      return true;
    }
    // Fail closed: the physical lease may be the stale older one; force a normal renewal/retry.
    active.delete(agentId);
    retryAt.set(agentId, monotonicNow() + retryDelayMs);
    if (outcome.status === "timeout") {
      logError(`[requirement-wake-lease] restore timed out agent=${agentId} seq=${record.seq} timeoutMs=${writeTimeoutMs}`);
    } else {
      logError(`[requirement-wake-lease] restore failed agent=${agentId} seq=${record.seq}: ${describeError(outcome.error)}`);
    }
    return false;
  }

  async function cleanupGhostBounded(agentId: string, staleSeq: number): Promise<void> {
    const outcome = await writeMetadataBounded(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: null }, {
      onLate: (late) => {
        if (late.kind !== "resolved") return;
        const latest = active.get(agentId);
        if (latest && isRecordCurrent(agentId, latest)) void restoreLatestLease(agentId, latest);
      },
    });
    if (outcome.status === "ok") {
      log(`[requirement-wake-lease] cleared ghost agent=${agentId} seq=${staleSeq}`);
      const latest = active.get(agentId);
      if (!latest || latest.seq <= staleSeq || !isRecordCurrent(agentId, latest)) active.delete(agentId);
      if (!latest || latest.seq <= staleSeq) attempted.delete(agentId);
      return;
    }
    const reason = outcome.status === "timeout"
      ? `timed out timeoutMs=${writeTimeoutMs}`
      : `failed: ${describeError(outcome.error)}`;
    if (latestStillReferenced(agentId, staleSeq)) retryAt.set(agentId, monotonicNow() + retryDelayMs);
    logError(`[requirement-wake-lease] ghost cleanup ${reason} agent=${agentId} seq=${staleSeq}`);
  }

  function latestStillReferenced(agentId: string, staleSeq: number): boolean {
    const latest = active.get(agentId);
    return !latest || latest.seq <= staleSeq;
  }

  async function resolveStaleGhosts(agentId: string): Promise<void> {
    if (staleGhostResolving.has(agentId)) return;
    const pendingGhosts = staleGhostSeqs.get(agentId);
    if (!pendingGhosts || pendingGhosts.size === 0) return;
    staleGhostResolving.add(agentId);
    try {
      const ghosts = staleGhostSeqs.get(agentId);
      if (!ghosts || ghosts.size === 0) return;
      const maxGhost = Math.max(...ghosts);
      if (hasOutstandingNewer(agentId, maxGhost)) return; // newer write still in flight; wait for its settle
      ghosts.clear();
      staleGhostSeqs.delete(agentId);
      const latest = active.get(agentId);
      if (latest && latest.seq > maxGhost && isRecordCurrent(agentId, latest)) {
        // The newer write settled/resolved after the old ghost and already superseded it physically.
        return;
      }
      await cleanupGhostBounded(agentId, maxGhost);
    } finally {
      staleGhostResolving.delete(agentId);
      if (staleGhostSeqs.get(agentId)?.size) void resolveStaleGhosts(agentId);
    }
  }

  async function handleTimedOutLateResolve(attempt: TimedOutAttempt): Promise<void> {
    const latestActive = active.get(attempt.agentId);
    const currentController = !disposed
      && attempt.globalGeneration === globalGeneration
      && attempt.controllerGeneration === getControllerGeneration(attempt.agentId)
      && desired.get(attempt.agentId) === "active";
    const newerIssued = (seqCounters.get(attempt.agentId) ?? 0) > attempt.seq;
    if (currentController && !newerIssued && !latestActive) {
      // No newer attempt was issued and the controller is still current: the late durable write
      // is actually the latest lease, so adopt it instead of leaving a ghost or forcing churn.
      const record: ActiveLeaseRecord = {
        agentId: attempt.agentId,
        seq: attempt.seq,
        heartbeatAt: attempt.lease.heartbeatAt,
        ttlMs: attempt.lease.ttlMs,
        leaseUntil: attempt.lease.leaseUntil,
        writtenMonotonic: attempt.writtenMonotonic,
        globalGeneration: attempt.globalGeneration,
        controllerGeneration: attempt.controllerGeneration,
        lease: attempt.lease,
      };
      active.set(attempt.agentId, record);
      retryAt.delete(attempt.agentId);
      log(`[requirement-wake-lease] late-write-adopted agent=${attempt.agentId} seq=${attempt.seq}`);
      scheduleCheck();
      return;
    }
    if (latestActive && latestActive.seq > attempt.seq && isRecordCurrent(attempt.agentId, latestActive)) {
      // Never send {KEY:null} over a newer confirmed lease; compensate stale late commit by
      // re-asserting the newer lease object (same seq) under the bounded write timeout.
      await restoreLatestLease(attempt.agentId, latestActive);
      return;
    }
    if (hasOutstandingNewer(attempt.agentId, attempt.seq)) {
      // A newer seq is still physically in flight. Do not null now (would race it); remember the
      // ghost and decide once the newer write settles.
      addStaleGhost(attempt.agentId, attempt.seq);
      return;
    }
    await cleanupGhostBounded(attempt.agentId, attempt.seq);
  }

  async function cleanup(agentId: string): Promise<void> {
    if (!attempted.has(agentId)) {
      active.delete(agentId);
      retryAt.delete(agentId);
      return;
    }
    const outcome = await writeMetadataBounded(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: null }, {
      onLate: (late) => {
        if (late.kind !== "resolved") return;
        const latest = active.get(agentId);
        if (latest && isRecordCurrent(agentId, latest)) void restoreLatestLease(agentId, latest);
      },
    });
    if (outcome.status === "ok") {
      log(`[requirement-wake-lease] cleared agent=${agentId}`);
      active.delete(agentId);
      retryAt.delete(agentId);
      attempted.delete(agentId);
      return;
    }
    // Never leave a stale active record: the gate fails closed until cleanup succeeds.
    active.delete(agentId);
    retryAt.set(agentId, monotonicNow() + retryDelayMs);
    if (outcome.status === "timeout") {
      logError(`[requirement-wake-lease] cleanup timed out agent=${agentId} timeoutMs=${writeTimeoutMs}`);
    } else {
      logError(`[requirement-wake-lease] cleanup failed agent=${agentId}: ${describeError(outcome.error)}`);
    }
  }

  async function writeLeaseGuarded(agentId: string, startGlobalGeneration: number, startControllerGeneration: number, targetSeq: number): Promise<"written" | "failed" | "stale"> {
    if (disposed || globalGeneration !== startGlobalGeneration || getControllerGeneration(agentId) !== startControllerGeneration || syncRequestSeq !== targetSeq || desired.get(agentId) !== "active") return "stale";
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
    const invalidNow = (): boolean =>
      disposed
      || globalGeneration !== startGlobalGeneration
      || getControllerGeneration(agentId) !== startControllerGeneration
      || desired.get(agentId) !== "active";
    const attempt: TimedOutAttempt = { agentId, seq, globalGeneration: startGlobalGeneration, controllerGeneration: startControllerGeneration, lease, writtenMonotonic: monoIssued };
    const outcome = await writeMetadataBounded(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: lease }, {
      trackedSeq: seq,
      onLate: (late) => {
        if (late.kind === "resolved") {
          void handleTimedOutLateResolve(attempt);
        } else {
          logError(`[requirement-wake-lease] late write rejected agent=${agentId} seq=${seq}: ${describeError(late.error)}`);
          void resolveStaleGhosts(agentId);
        }
      },
    });
    if (outcome.status === "timeout") {
      const invalid = invalidNow();
      if (!invalid) retryAt.set(agentId, monotonicNow() + retryDelayMs);
      logError(`[requirement-wake-lease] write timed out agent=${agentId} seq=${seq} timeoutMs=${writeTimeoutMs}`);
      if (!invalid) scheduleCheck();
      void resolveStaleGhosts(agentId);
      return invalid ? "stale" : "failed";
    }
    if (outcome.status === "error") {
      if (invalidNow()) return "stale";
      retryAt.set(agentId, monotonicNow() + retryDelayMs);
      logError(`[requirement-wake-lease] write failed agent=${agentId}: ${describeError(outcome.error)}`);
      void resolveStaleGhosts(agentId);
      return "failed";
    }
    const stale = invalidNow();
    if (stale) {
      // M-08: the write left the host while a global or per-controller invalidation happened in
      // flight. Compensate with a bounded {KEY:null}; never mark active or continue later agents.
      active.delete(agentId);
      retryAt.delete(agentId);
      await cleanupGhostBounded(agentId, seq);
      return "stale";
    }
    active.set(agentId, {
      agentId,
      seq: lease.seq,
      heartbeatAt: lease.heartbeatAt,
      ttlMs: lease.ttlMs,
      leaseUntil: lease.leaseUntil,
      writtenMonotonic: monoIssued,
      globalGeneration: startGlobalGeneration,
      controllerGeneration: startControllerGeneration,
      lease,
    });
    retryAt.delete(agentId);
    log(`[requirement-wake-lease] set agent=${agentId} seq=${lease.seq} leaseUntil=${lease.leaseUntil}`);
    // A late older timed-out write might have adopted or physically preceded this success.
    void resolveStaleGhosts(agentId);
    return "written";
  }

  async function runPasses(): Promise<void> {
    while (processedSeq < syncRequestSeq) {
      const targetSeq = syncRequestSeq;
      const startGlobalGeneration = globalGeneration;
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
        if (disposed || globalGeneration !== startGlobalGeneration) {
          aborted = true;
          break;
        }
        const startControllerGeneration = getControllerGeneration(agentId);
        lastStatus.set(agentId, "active");
        const record = active.get(agentId);
        const retry = retryAt.get(agentId);
        if (retry !== undefined && mono < retry) continue;
        const retryDue = retry !== undefined && mono >= retry;
        if (record && !retryDue && !isRecordDue(record, wall, mono)) continue;
        const outcome = await writeLeaseGuarded(agentId, startGlobalGeneration, startControllerGeneration, targetSeq);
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
    get writeTimeoutMs() { return writeTimeoutMs; },
    async sync(entries) {
      if (disposed) return;
      const next = new Map<string, RequirementWakeLeaseSyncStatus>();
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry && typeof entry.agentId === "string" && entry.agentId.length > 0 && (entry.status === "active" || entry.status === "inactive" || entry.status === "unknown")) {
          next.set(entry.agentId, entry.status);
        }
      }
      // r3 R-01: sync invalidation is per affected controller; never global.
      for (const agentId of new Set<string>([...attempted, ...active.keys()])) {
        if (next.get(agentId) !== "active") {
          bumpControllerGeneration(agentId);
          active.delete(agentId);
          // An explicit inactive/untrack transition must clean immediately; do not wait for a
          // failed active-write retry deadline to expire before sending {KEY:null}.
          if (next.get(agentId) === "inactive") retryAt.delete(agentId);
        }
      }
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
      // r3 R-01: invalidate ONLY this controller's generation; healthy peers keep their records.
      bumpControllerGeneration(agentId);
      active.delete(agentId);
      retryAt.delete(agentId);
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
      // Global disable/releaseAll is the only non-dispose path that invalidates every controller.
      globalGeneration += 1;
      activeWritesPaused = false;
      active.clear();
      desired = new Map();
      syncRequestSeq += 1;
      const seq = syncRequestSeq;
      const promise = new Promise<void>((resolve) => { waiters.push({ seq, resolve }); });
      kick();
      return promise;
    },
    hasActiveLease(agentId, wallNowOverride, monotonicNowOverride) {
      const record = active.get(agentId);
      if (!record) return false;
      if (!isRecordCurrent(agentId, record)) return false;
      const wall = wallNowOverride === undefined ? wallNow() : wallNowOverride;
      const mono = monotonicNowOverride === undefined ? monotonicNow() : monotonicNowOverride;
      if (typeof wall !== "number" || !Number.isFinite(wall)) return false;
      if (typeof mono !== "number" || !Number.isFinite(mono)) return false;
      // Local monotonic validity: at/after the TTL the lease is expired even if wall rolled back.
      if (mono < record.writtenMonotonic) return false;
      if (mono - record.writtenMonotonic >= record.ttlMs) return false;
      // Exact shared SW reader semantics (future skew / expired / malformed etc.) on current wall.
      const read = readRequirementWakeLeaseValue(record.lease, agentId, wall);
      return read.active === true;
    },
    getGeneration() { return globalGeneration; },
    getControllerGeneration(agentId) { return getControllerGeneration(agentId); },
    getLeaseRecord(agentId) {
      const record = active.get(agentId);
      return record ? { seq: record.seq, heartbeatAt: record.heartbeatAt, ttlMs: record.ttlMs, leaseUntil: record.leaseUntil, written: true } : undefined;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      globalGeneration += 1;
      active.clear();
      desired = new Map();
      syncRequestSeq += 1;
      clearCheckTimer();
      // A pass/failed retry worker will clean attempted leases with bounded timeouts; an
      // in-flight write compensates itself on late resolve without blocking pass release.
      kick();
    },
  };
}
