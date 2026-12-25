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
 * r4 stop-loss redesign (R3-REGRESSION-01 / R3-REGRESSION-02 / 可选 W-03): the r3
 * `pendingGhosts` + `resolveStaleGhosts` synchronous-recursion patch is fully removed and
 * replaced by a monotonic write-sequence (`opId`) + asynchronous event-driven unified
 * convergence state machine:
 *  - Every underlying `setMetadata` call is assigned a strictly increasing `opId` and tracked
 *    in `inFlightOps` until its promise actually settles (including writes that already timed
 *    out at the bounded outer layer). `kind:"set"` carries `seq/lease`, `kind:"clear"` is a
 *    `{[KEY]:null}` cleanup; both snapshot the two-level generation at issue.
 *  - Core anti-split-brain invariant: whenever ANY underlying write finally settles (normal,
 *    late-after-timeout resolve, or reject) the op is removed from `inFlightOps` and:
 *      * a resolved `clear` that finds a confirmed `active` record with `op.opId < active.opId`
 *        may have physically wiped the newer lease -> the record is immediately marked dirty
 *        (`hasActiveLease` drops to false at once) and a single asynchronous convergence pass is
 *        scheduled to rewrite the newest seq back and confirm durability;
 *      * a late-resolved `set` on an invalidated controller (untrack/disable/dispose) is never
 *        adopted; it only marks a ghost and wakes the unified worker, which issues one bounded
 *        `{[KEY]:null}` unless a newer clear already committed after it;
 *      * a late-resolved `set` still in desired with matching generation and `seq >= active.seq`
 *        and a still-valid dual-clock lease is safely adopted as the newest active (W-03: never
 *        null out a valid lease); an older late `set` (`op.opId < active.opId`) marks the newer
 *        record dirty and schedules a rewrite instead of erasing it.
 *  - NO synchronous self-recursion anywhere: every late-settle follow-up only mutates state and
 *    wakes the single worker loop through one microtask (`scheduleWorker()`), so even many
 *    consecutive hung/timed-out writes keep O(1) stack depth (R3-REGRESSION-02).
 *
 * Retained r2/r3 contracts: P-01 bounded monotonic write timeout (default 5000ms, never pins
 * `passRunning`/`evaluatorRunning`; cleanup itself is bounded), P-02 dual-clock same-source
 * `hasActiveLease`, R-01 global/per-controller two-level generations, R-02 write-failure rotation
 * to healthy peers, M-08 no ghost writes, 建议-3 overlapping `sync` folded into a single write.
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
   * r4: a record marked dirty by a late stale write is never reported active until reconverged.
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
  /** r4: monotonic write opId of the underlying write that confirmed this record. */
  opId: number;
}

/** r4: one underlying setMetadata call, tracked until its promise actually settles. */
interface WriteOp {
  opId: number;
  agentId: string;
  kind: "set" | "clear";
  /** Lease seq for kind:"set"; 0 for kind:"clear". */
  seq: number;
  lease: RequirementWakeLease | null;
  globalGeneration: number;
  controllerGeneration: number;
  writtenMonotonic: number;
}

type WriteOutcome =
  | { status: "ok"; opId: number; settledTick: number }
  | { status: "error"; error: unknown; opId: number }
  | { status: "timeout"; opId: number };

interface WriteSpec {
  kind: "set" | "clear";
  seq: number;
  lease: RequirementWakeLease | null;
}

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

  /** r4: strictly increasing id assigned to every underlying setMetadata call. */
  let nextOpId = 0;
  /** r4: strictly increasing tick assigned when an underlying write actually settles. */
  let settleTick = 0;
  /** r4: underlying writes (including timed-out ones) still unsettled, agentId -> opId -> op. */
  const inFlightOps = new Map<string, Map<number, WriteOp>>();
  /** r4: confirmed records whose physical durability is suspect after a late stale write. */
  const dirtyActive = new Set<string>();
  /**
   * r5 F-01 / r6 F-04 (W-03 singleflight): per-agent in-flight dirty-lease reassert token bound to
   * the specific ActiveLeaseRecord instance being reasserted. Binding by record identity guarantees
   * an older pending reassert crossing release/releaseAll/re-sync can never block or corrupt a
   * newer record's singleflight/reassertAgain state, while still keeping convergencePending()=false
   * (zero microtask spin) whenever the current record already has a reassert in flight.
   */
  const reassertInFlight = new Map<string, { record: ActiveLeaseRecord }>();
  /** r5 F-01: a newer stale invalidate landed while the current record's reassert was in flight. */
  const reassertAgain = new Set<string>();
  /** r4/r6: settleTick of the most recent resolved set / clear / physical commit per agent. */
  const lastSetCommitTick = new Map<string, number>();
  const lastClearCommitTick = new Map<string, number>();
  const lastPhysicalCommit = new Map<string, { tick: number; opId: number }>();
  /** r4: lastSetCommitTick covered by the most recently issued ghost clear (dedupe). */
  const lastClearIssueAtSetTick = new Map<string, number>();
  /** r4: single microtask wake flag for the unified worker (no synchronous recursion). */
  let workerWakeScheduled = false;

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

  function registerInFlight(op: WriteOp): void {
    let map = inFlightOps.get(op.agentId);
    if (!map) {
      map = new Map();
      inFlightOps.set(op.agentId, map);
    }
    map.set(op.opId, op);
  }

  function removeInFlight(op: WriteOp): void {
    const map = inFlightOps.get(op.agentId);
    if (!map) return;
    map.delete(op.opId);
    if (map.size === 0) inFlightOps.delete(op.agentId);
  }

  function hasInFlightKind(agentId: string, kind: "set" | "clear"): boolean {
    const map = inFlightOps.get(agentId);
    if (!map) return false;
    for (const op of map.values()) if (op.kind === kind) return true;
    return false;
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

  /** r4: dual-clock same-source validity used to decide whether a late set may be adopted. */
  function isLeaseClockValid(agentId: string, lease: RequirementWakeLease, writtenMonotonic: number): boolean {
    const wall = wallNow();
    const mono = monotonicNow();
    if (!Number.isFinite(wall) || !Number.isFinite(mono)) return false;
    if (mono < writtenMonotonic) return false;
    if (mono - writtenMonotonic >= lease.ttlMs) return false;
    return readRequirementWakeLeaseValue(lease, agentId, wall).active === true;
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
   * r4: the single asynchronous wake for the unified worker. Late settles only set state and call
   * this; it queues ONE microtask that kicks the worker (a no-op if a pass is already running —
   * the running pass re-checks convergence before exiting). Never recurses synchronously.
   */
  function scheduleWorker(): void {
    if (workerWakeScheduled) return;
    workerWakeScheduled = true;
    queueMicrotask(() => {
      workerWakeScheduled = false;
      kick();
    });
  }

  function isReassertInFlightFor(agentId: string, record: ActiveLeaseRecord): boolean {
    return reassertInFlight.get(agentId)?.record === record;
  }

  /**
   * r5 F-01 / r6 F-04: mark a confirmed record dirty. If a reassert for THIS exact active record
   * is already in flight, record that another reassert will be needed once the current one settles
   * (event-driven), rather than issuing a duplicate same-seq write now (W-03 singleflight).
   */
  function markDirty(agentId: string): void {
    dirtyActive.add(agentId);
    const rec = active.get(agentId);
    if (rec && isReassertInFlightFor(agentId, rec)) reassertAgain.add(agentId);
  }

  /**
   * r4/r6 F-04: unified physical-commit settle invariant for EVERY underlying write — regardless
   * of whether it resolved before (`late === false`) or after (`late === true`) its write timeout.
   * Never splits normal vs late resolved commits into separate invariant tracks:
   *  - Any resolved `clear` with `op.opId < rec.opId` against a current active record immediately
   *    marks that record dirty (`hasActiveLease` drops to false) and wakes async reassert.
   *  - Any resolved `set` (normal OR late!) with `op.opId < rec.opId || op.seq < rec.seq` against
   *    a newer current active record immediately marks that newer record dirty and wakes async
   *    reassert — even across releaseAll/untrack/re-sync generation boundaries.
   *  - Any resolved `set` (normal OR late!) whose controller is no longer active/current marks
   *    ghost cleanup needed and wakes the unified worker for one bounded `{KEY:null}` cleanup.
   * Only mutates state and schedules ONE async microtask wake (O(1) stack, zero sync recursion).
   */
  function settleOp(op: WriteOp, resolved: boolean, late: boolean, error?: unknown): number {
    removeInFlight(op);
    const tick = ++settleTick;
    if (op.kind === "clear") {
      if (resolved) {
        lastClearCommitTick.set(op.agentId, tick);
        lastPhysicalCommit.set(op.agentId, { tick, opId: op.opId });
        const rec = active.get(op.agentId);
        if (rec && isRecordCurrent(op.agentId, rec) && op.opId < rec.opId) {
          markDirty(op.agentId);
          log(`[requirement-wake-lease] stale ${late ? "late " : ""}clear invalidated newer lease agent=${op.agentId} seq=${rec.seq}`);
          scheduleWorker();
          return tick;
        }
        if (late) {
          if (!active.has(op.agentId) && !hasInFlightKind(op.agentId, "set")) {
            attempted.delete(op.agentId);
            retryAt.delete(op.agentId);
          }
          scheduleWorker();
        }
      } else if (late) {
        scheduleWorker();
      }
      return tick;
    }

    // kind === "set"
    if (!resolved) {
      if (late) {
        logError(`[requirement-wake-lease] late write rejected agent=${op.agentId} seq=${op.seq}: ${describeError(error)}`);
        scheduleWorker();
      }
      return tick;
    }

    lastSetCommitTick.set(op.agentId, tick);
    lastPhysicalCommit.set(op.agentId, { tick, opId: op.opId });

    const rec = active.get(op.agentId);
    const recIsCurrent = rec !== undefined && isRecordCurrent(op.agentId, rec);
    const opIsCurrent = !disposed
      && desired.get(op.agentId) === "active"
      && op.globalGeneration === globalGeneration
      && op.controllerGeneration === getControllerGeneration(op.agentId);

    // 1) Already the exact authoritative write of the current active record: nothing to repair.
    if (recIsCurrent && rec.opId === op.opId && opIsCurrent) return tick;

    // 2) Unified overwrite invariant (applies to BOTH !late and late, including cross-generation):
    // a physically resolved older set just overwrote a newer current active lease -> immediately
    // fail closed (`markDirty`) and asynchronously reassert the newest lease.
    if (recIsCurrent && (op.opId < rec.opId || op.seq < rec.seq)) {
      markDirty(op.agentId);
      log(`[requirement-wake-lease] stale ${late ? "late " : ""}set invalidated newer lease agent=${op.agentId} seq=${rec.seq}`);
      scheduleWorker();
      return tick;
    }

    // 3) Unified ghost invariant (applies to BOTH !late and late): the controller is no longer in
    // this op's active generation (untrack / releaseAll / disable / dispose). Never adopt; ensure
    // the unified worker schedules one bounded `{KEY:null}` cleanup when non-active/non-unknown.
    if (!opIsCurrent) {
      attempted.add(op.agentId);
      const status = desired.get(op.agentId);
      if (disposed || (status !== "active" && status !== "unknown")) retryAt.delete(op.agentId);
      scheduleWorker();
      return tick;
    }

    // 4) Current-generation set not older than active:
    // - normal (!late): the awaiting caller (writeLeaseGuarded / rewriteDirtyLease) owns adoption.
    // - late: W-03 safe adoption if newest seq and still dual-clock valid, else prompt renewal.
    if (!late) return tick;

    if (op.lease && op.seq >= (rec?.seq ?? 0) && isLeaseClockValid(op.agentId, op.lease, op.writtenMonotonic)) {
      // W-03: still desired, matching generation, newest seq and dual-clock valid -> safely adopt.
      active.set(op.agentId, {
        agentId: op.agentId,
        seq: op.seq,
        heartbeatAt: op.lease.heartbeatAt,
        ttlMs: op.lease.ttlMs,
        leaseUntil: op.lease.leaseUntil,
        writtenMonotonic: op.writtenMonotonic,
        globalGeneration: op.globalGeneration,
        controllerGeneration: op.controllerGeneration,
        lease: op.lease,
        opId: op.opId,
      });
      dirtyActive.delete(op.agentId);
      reassertAgain.delete(op.agentId);
      retryAt.delete(op.agentId);
      log(`[requirement-wake-lease] late-write-adopted agent=${op.agentId} seq=${op.seq}`);
      scheduleCheck();
      return tick;
    }
    // Still desired but the late lease is not adoptable (expired/clock-invalid): fail closed if
    // it physically overwrote a previous active record and force a prompt renewal.
    if (recIsCurrent) {
      active.delete(op.agentId);
      dirtyActive.delete(op.agentId);
      reassertInFlight.delete(op.agentId);
      reassertAgain.delete(op.agentId);
    }
    retryAt.set(op.agentId, monotonicNow());
    scheduleCheck();
    scheduleWorker();
    return tick;
  }

  /**
   * r3 P-01 bounded write primitive, r4 opId-tracked. The underlying promise is always observed
   * (no unhandled rejection) and registered in inFlightOps until it actually settles. A
   * settled-before-timeout call clears its timeout timer; if timeout fires first the outer promise
   * resolves `{status:"timeout"}` immediately and the later underlying settle is delivered to
   * `settleOp` as a late event for the convergence state machine.
   */
  function writeMetadataBounded(agentId: string, patch: RequirementWakeLeasePatch, spec: WriteSpec): Promise<WriteOutcome> {
    const opId = ++nextOpId;
    const op: WriteOp = {
      opId,
      agentId,
      kind: spec.kind,
      seq: spec.seq,
      lease: spec.lease,
      globalGeneration,
      controllerGeneration: getControllerGeneration(agentId),
      writtenMonotonic: monotonicNow(),
    };
    registerInFlight(op);
    let finished = false;
    let timer: TimerHandle | null = null;
    let resolveOuter!: (outcome: WriteOutcome) => void;
    const outer = new Promise<WriteOutcome>((resolve) => { resolveOuter = resolve; });
    const underlying = Promise.resolve().then(() => options.writeMetadata(agentId, patch));
    underlying.then(
      () => {
        const late = finished;
        const settledTick = settleOp(op, true, late);
        if (finished) return;
        finished = true;
        if (timer !== null) { clearTimer(timer); timer = null; }
        resolveOuter({ status: "ok", opId, settledTick });
      },
      (error) => {
        const late = finished;
        settleOp(op, false, late, error);
        if (finished) return;
        finished = true;
        if (timer !== null) { clearTimer(timer); timer = null; }
        resolveOuter({ status: "error", error, opId });
      },
    );
    const armTimeout = (): void => {
      if (finished || timer !== null) return;
      timer = setTimer(() => {
        if (finished) return;
        finished = true;
        timer = null;
        resolveOuter({ status: "timeout", opId });
      }, writeTimeoutMs);
    };
    // Arm the timeout in a microtask: real Node microtasks run before any future timer, while
    // synchronous fake-clock advance loops finish their current tick before the timer is inserted.
    // Immediate microtask-settled writes therefore clear it before it can ever fire.
    queueMicrotask(armTimeout);
    return outer;
  }

  /** r4/r5/r6: fire-and-forget bounded rewrite of a dirty-but-current confirmed lease (same seq). */
  function rewriteDirtyLease(agentId: string, record: ActiveLeaseRecord): void {
    // r5 F-01 / r6 F-04 / W-03 singleflight: token bound to this exact record instance.
    const token = { record };
    reassertInFlight.set(agentId, token);
    void writeMetadataBounded(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: record.lease }, { kind: "set", seq: record.seq, lease: record.lease }).then((outcome) => {
      if (reassertInFlight.get(agentId) === token) reassertInFlight.delete(agentId);
      const cur = active.get(agentId);
      if (outcome.status === "ok") {
        if (cur === record && isRecordCurrent(agentId, record)) {
          record.opId = outcome.opId;
          const last = lastPhysicalCommit.get(agentId);
          const overwrittenInGap = last !== undefined && last.tick > outcome.settledTick && last.opId < outcome.opId;
          if (reassertAgain.has(agentId) || overwrittenInGap) {
            // A newer stale invalidate landed while this reassert was in flight (or in the microtask
            // gap before this continuation ran): stay dirty and let the event-driven worker issue
            // one more reassert (never a duplicate while in flight).
            reassertAgain.delete(agentId);
            dirtyActive.add(agentId);
          } else {
            dirtyActive.delete(agentId);
          }
          log(`[requirement-wake-lease] re-asserted newer lease agent=${agentId} seq=${record.seq}`);
        } else if (cur === record) {
          // Record was invalidated while this reassert was in flight; settleOp already queued ghost cleanup.
          active.delete(agentId);
          dirtyActive.delete(agentId);
          reassertAgain.delete(agentId);
        }
        // When cur !== record (a newer record replaced it), never touch the newer record's reassertAgain.
      } else if (cur === record) {
        // Fail closed: the physical lease may be stale; force a normal renewal/retry.
        active.delete(agentId);
        dirtyActive.delete(agentId);
        reassertAgain.delete(agentId);
        retryAt.set(agentId, monotonicNow() + retryDelayMs);
        if (outcome.status === "timeout") {
          logError(`[requirement-wake-lease] re-assert timed out agent=${agentId} seq=${record.seq} timeoutMs=${writeTimeoutMs}`);
        } else {
          logError(`[requirement-wake-lease] re-assert failed agent=${agentId} seq=${record.seq}: ${describeError(outcome.error)}`);
        }
        scheduleCheck();
      }
      scheduleWorker();
    });
  }

  /** r4: fire-and-forget bounded ghost {KEY:null} cleanup for an invalidated controller. */
  function clearGhost(agentId: string): void {
    lastClearIssueAtSetTick.set(agentId, lastSetCommitTick.get(agentId) ?? 0);
    void writeMetadataBounded(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: null }, { kind: "clear", seq: 0, lease: null }).then((outcome) => {
      if (outcome.status === "ok") {
        log(`[requirement-wake-lease] cleared ghost agent=${agentId}`);
        const cur = active.get(agentId);
        if (!cur || cur.opId <= outcome.opId) {
          active.delete(agentId);
          dirtyActive.delete(agentId);
        }
        if (desired.get(agentId) !== "active" && !hasInFlightKind(agentId, "set")) {
          attempted.delete(agentId);
          retryAt.delete(agentId);
        }
      } else {
        if (desired.get(agentId) !== "active") retryAt.set(agentId, monotonicNow() + retryDelayMs);
        const reason = outcome.status === "timeout"
          ? `timed out timeoutMs=${writeTimeoutMs}`
          : `failed: ${describeError(outcome.error)}`;
        logError(`[requirement-wake-lease] ghost cleanup ${reason} agent=${agentId}`);
        scheduleCheck();
      }
      scheduleWorker();
    });
  }

  /**
   * r4: one synchronous convergence step. It issues at most one fire-and-forget bounded write and
   * returns whether it issued work; it never awaits, so a hung convergence write can never block
   * the sync pass. The issued write's settle/outcome re-wakes the worker for further convergence.
   */
  function convergenceStep(): boolean {
    // 1) Active records: prune any non-current record first (matching convergencePending), then
    // rewrite dirty current records under singleflight.
    for (const [agentId, record] of active) {
      if (!isRecordCurrent(agentId, record)) {
        active.delete(agentId);
        dirtyActive.delete(agentId);
        if (isReassertInFlightFor(agentId, record)) reassertInFlight.delete(agentId);
        reassertAgain.delete(agentId);
        attempted.add(agentId);
        continue;
      }
      if (!dirtyActive.has(agentId)) continue;
      // r5 F-01 / W-03: a reassert already in flight owns this dirty record; wait for its
      // settle/timeout event instead of issuing a duplicate same-seq write.
      if (isReassertInFlightFor(agentId, record)) continue;
      rewriteDirtyLease(agentId, record);
      return true;
    }
    // 2) Ghost cleanup for non-desired agents with a committed-but-uncleared ghost.
    const mono = monotonicNow();
    for (const agentId of attempted) {
      const status = desired.get(agentId);
      // active: renewal handled by sync/retry path; unknown: transient refresh failure keeps the lease.
      if (!disposed && (status === "active" || status === "unknown")) continue;
      const setTick = lastSetCommitTick.get(agentId) ?? 0;
      const clearTick = lastClearCommitTick.get(agentId) ?? 0;
      if (setTick <= clearTick) {
        if (!hasInFlightKind(agentId, "set")) {
          attempted.delete(agentId);
          retryAt.delete(agentId);
        }
        continue;
      }
      const issuedAt = lastClearIssueAtSetTick.get(agentId) ?? 0;
      const newGhost = setTick > issuedAt;
      if (!newGhost) {
        if (hasInFlightKind(agentId, "clear")) continue;
        const retry = retryAt.get(agentId);
        if (retry !== undefined && mono < retry) continue;
      }
      clearGhost(agentId);
      return true;
    }
    return false;
  }

  /** r4: cheap sync predicate mirroring convergenceStep, used to re-kick after a pass exits. */
  function convergencePending(): boolean {
    for (const [agentId, record] of active) {
      if (!isRecordCurrent(agentId, record)) return true;
      if (dirtyActive.has(agentId)) {
        // r5 F-01: an in-flight reassert owns the dirty record; convergence is event-driven from its
        // settle/timeout. Reporting pending here would re-kick in a microtask spin and starve the
        // event loop while the reassert is a real pending promise.
        if (isReassertInFlightFor(agentId, record)) continue;
        return true;
      }
    }
    const mono = monotonicNow();
    for (const agentId of attempted) {
      const status = desired.get(agentId);
      if (!disposed && (status === "active" || status === "unknown")) continue;
      const setTick = lastSetCommitTick.get(agentId) ?? 0;
      const clearTick = lastClearCommitTick.get(agentId) ?? 0;
      if (setTick <= clearTick) continue;
      const issuedAt = lastClearIssueAtSetTick.get(agentId) ?? 0;
      if (setTick <= issuedAt) {
        if (hasInFlightKind(agentId, "clear")) continue;
        const retry = retryAt.get(agentId);
        if (retry !== undefined && mono < retry) continue;
      }
      return true;
    }
    return false;
  }

  async function cleanup(agentId: string): Promise<void> {
    if (!attempted.has(agentId)) {
      active.delete(agentId);
      dirtyActive.delete(agentId);
      retryAt.delete(agentId);
      return;
    }
    lastClearIssueAtSetTick.set(agentId, lastSetCommitTick.get(agentId) ?? 0);
    const outcome = await writeMetadataBounded(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: null }, { kind: "clear", seq: 0, lease: null });
    if (outcome.status === "ok") {
      log(`[requirement-wake-lease] cleared agent=${agentId}`);
      const cur = active.get(agentId);
      if (!cur || cur.opId <= outcome.opId) {
        active.delete(agentId);
        dirtyActive.delete(agentId);
      }
      retryAt.delete(agentId);
      if (!hasInFlightKind(agentId, "set")) attempted.delete(agentId);
      return;
    }
    // Never leave a stale active record: the gate fails closed until cleanup succeeds.
    const cur = active.get(agentId);
    if (!cur || cur.opId <= outcome.opId) {
      active.delete(agentId);
      dirtyActive.delete(agentId);
    }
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
    const outcome = await writeMetadataBounded(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: lease }, { kind: "set", seq, lease });
    if (outcome.status === "timeout") {
      const invalid = invalidNow();
      if (!invalid) retryAt.set(agentId, monotonicNow() + retryDelayMs);
      logError(`[requirement-wake-lease] write timed out agent=${agentId} seq=${seq} timeoutMs=${writeTimeoutMs}`);
      if (!invalid) scheduleCheck();
      return invalid ? "stale" : "failed";
    }
    if (outcome.status === "error") {
      if (invalidNow()) return "stale";
      retryAt.set(agentId, monotonicNow() + retryDelayMs);
      logError(`[requirement-wake-lease] write failed agent=${agentId}: ${describeError(outcome.error)}`);
      return "failed";
    }
    const stale = invalidNow();
    if (stale) {
      // M-08: the write left the host while a global or per-controller invalidation happened in
      // flight. Compensate with a bounded {KEY:null}; never mark active or continue later agents.
      const cur = active.get(agentId);
      if (!cur || cur.opId <= outcome.opId) {
        active.delete(agentId);
        dirtyActive.delete(agentId);
      }
      retryAt.delete(agentId);
      await cleanup(agentId);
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
      opId: outcome.opId,
    });
    const lastCommit = lastPhysicalCommit.get(agentId);
    if (lastCommit && lastCommit.tick > outcome.settledTick && lastCommit.opId < outcome.opId) {
      markDirty(agentId);
      scheduleWorker();
    } else {
      dirtyActive.delete(agentId);
    }
    retryAt.delete(agentId);
    log(`[requirement-wake-lease] set agent=${agentId} seq=${lease.seq} leaseUntil=${lease.leaseUntil}`);
    return "written";
  }

  async function runPasses(): Promise<void> {
    for (;;) {
      if (processedSeq < syncRequestSeq) {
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
          // r4: a dirty record is owned by the convergence rewrite, not the renewal path.
          if (dirtyActive.has(agentId)) continue;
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
        continue;
      }
      // No pending sync request: run one fire-and-forget convergence step (never blocks the pass).
      const issued = convergenceStep();
      if (!issued) break;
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
        if (processedSeq < syncRequestSeq || convergencePending()) kick();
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
          dirtyActive.delete(agentId);
          reassertInFlight.delete(agentId);
          reassertAgain.delete(agentId);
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
      dirtyActive.delete(agentId);
      reassertInFlight.delete(agentId);
      reassertAgain.delete(agentId);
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
      dirtyActive.clear();
      reassertInFlight.clear();
      reassertAgain.clear();
      retryAt.clear();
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
      // r4: a record invalidated by a late stale write is never an active gate until reconverged.
      if (dirtyActive.has(agentId)) return false;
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
      if (!record || dirtyActive.has(agentId)) return undefined;
      return { seq: record.seq, heartbeatAt: record.heartbeatAt, ttlMs: record.ttlMs, leaseUntil: record.leaseUntil, written: true };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      globalGeneration += 1;
      active.clear();
      dirtyActive.clear();
      reassertInFlight.clear();
      reassertAgain.clear();
      retryAt.clear();
      desired = new Map();
      syncRequestSeq += 1;
      clearCheckTimer();
      // A pass/failed retry worker will clean attempted leases with bounded timeouts; an
      // in-flight write compensates itself on late settle without blocking pass release.
      kick();
    },
  };
}
