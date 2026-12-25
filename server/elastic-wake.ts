import {
  projectionSupportsEmptyWakeSuppression,
  readRequirementWakeProjection,
  type RequirementProjectionStatus,
  type RequirementWakeProjection,
} from "../shared/requirement-wake.ts";
import type { ElasticHostEvaluation } from "./elastic-scheduler.ts";

/**
 * R124 — pure, deterministic wave planner for precise single-step controller wakes.
 *
 * This module has zero I/O, zero timers, zero randomness and never mutates its inputs. It replaces
 * the old "session-count gap" reminder trigger with an asymmetric demand-side + supply-side gate:
 *
 *  - supply: the elastic scheduler engine must report at least one real `admitted === true` target;
 *    paused and backing_off targets never count, and the exact backoff expiry is returned as the
 *    next evaluation time so a 429 half_open opportunity wakes at most one controller once.
 *  - demand: a managed controller must be verified, settled (idle/closed), not running, not paused,
 *    have no pending user message/permission and publish a valid, fresh session-workbench
 *    projection with `hasDispatchableWork === true`, non-empty `emptyIds` and `emptyWakeEligible`.
 *  - delivery: at most ONE controller is selected per wake, least-recently-granted first (never
 *    granted wins ties by rotation order), guarded by a local single-step lease (default 60s).
 *  - empty spins: a woken controller that completes without adding its own child sessions releases
 *    the lease early, hands over to the next waiting controller immediately and earns a bounded
 *    escalating per-fact backoff, eventually deduped until the fact changes or real progress
 *    happens. All state lives only in this plugin instance (restart resets it); no distributed lock.
 */

export const DEFAULT_SINGLE_STEP_WAKE_LEASE_MS = 60_000;
export const WAKE_IDLE_BACKOFF_SCHEDULE_MS: readonly number[] = Object.freeze([30_000, 60_000, 120_000, 300_000]);
export const WAKE_IDLE_MAX_CONSECUTIVE_SPINS = 3;

export type WakeTargetKind = "normal" | "half_open_probe";

export interface WakeSnapshotLike {
  error?: string;
  elasticSchedule?: { hosts?: readonly ElasticHostEvaluation[] | null } | null;
  recommendedOrder?: readonly ElasticHostEvaluation[] | null;
}

export interface WakeTargetSummary {
  hosts: ElasticHostEvaluation[];
  admitted: ElasticHostEvaluation[];
  normal: ElasticHostEvaluation[];
  halfOpen: ElasticHostEvaluation[];
  paused: ElasticHostEvaluation[];
  backingOff: ElasticHostEvaluation[];
  nextBackoffAt: number | null;
  allCandidatesBlockedByPauseOrBackoff: boolean;
}

export type WakeControllerBlockReason =
  | "eligible"
  | "not_tracked"
  | "not_verified"
  | "running"
  | "not_settled"
  | "paused"
  | "pending_user_message"
  | "archived"
  | "metadata_unavailable"
  | "projection_missing"
  | "projection_invalid"
  | "projection_expired"
  | "projection_future"
  | "work_unknown"
  | "no_dispatchable_work"
  | "empty_ids_missing"
  | "sw_wake_not_eligible"
  /** r3 R-02: valid SW projection needing SUP yield lease, but coordinator has no currently valid durable lease. */
  | "sw_lease_not_ready";

export interface WakeControllerInput {
  agentId: string;
  tracked: boolean;
  verified: boolean;
  running: boolean;
  /** Settled (idle/closed) controller lifecycle; defaults to !running when omitted. */
  settled?: boolean;
  paused?: boolean;
  hasPendingUserMessage?: boolean;
  archived?: boolean;
  /** A metadata refresh failed transiently; never treat as "missing SW" and never wake. */
  metadataUnavailable?: boolean;
  metadata?: unknown;
  /** Reminder-local send failure backoff; controller is skipped until this timestamp. */
  blockedUntil?: number;
  /**
   * r3 R-02: computed by the reminder from coordinator.hasActiveLease on the current wall and
   * monotonic clocks. Explicit false/non-true blocks a SW controller with `sw_lease_not_ready` so
   * the planner can rotate this single-step wake to a healthy peer. Omitted preserves legacy pure
   * callers that do not model the SW lease.
   */
  swLeaseActive?: boolean;
}

export interface WakeControllerEvaluation {
  agentId: string;
  eligible: boolean;
  work: boolean;
  wakeable: boolean;
  reason: WakeControllerBlockReason;
  workKey: string | null;
  projection: RequirementWakeProjection | null;
  projectionStatus: RequirementProjectionStatus;
  supportsSuppression: boolean;
  emptyWakeEligible: boolean;
}

export interface IdleSpinState {
  count: number;
  /** r2 M-01: monotonic deadline (monotonicNow clock domain), never wall time. */
  backoffUntil: number;
  factKey: string;
  suppressed: boolean;
}

export interface ProbeWakeGate {
  serverId: string;
  cycleKey: string | null;
  grantedAt: number;
}

export interface WakeLeaseState {
  agentId: string;
  /** r2 M-01: monotonic timestamps (monotonicNow clock domain), immune to wall clock jumps. */
  grantedAt: number;
  expiresAt: number;
  grantSeq: number;
  kind: WakeTargetKind;
  targetServerId: string;
  baselineOwnSignature: string;
  factKey: string;
  probeCycleKey?: string | null;
}

export interface ElasticWakeState {
  lease: WakeLeaseState | null;
  grantSeq: number;
  lastGrantedSeq: Record<string, number>;
  idle: Record<string, IdleSpinState>;
  probeGate: ProbeWakeGate | null;
}

export interface WakeCandidate {
  agentId: string;
  kind: WakeTargetKind;
  target: ElasticHostEvaluation;
  targetServerIds: string[];
  workKey: string;
  probeCycleKey: string | null;
}

export interface WakePlan {
  action: "wake" | "wait" | "silent";
  reason: string;
  state: ElasticWakeState;
  candidate: WakeCandidate | null;
  /** Compatibility deadline: wall deadline for target backoff, or wall-estimated local deadline. */
  nextWakeAt: number | null;
  /** r2 M-01: earliest local deadline in the monotonic clock domain (lease/idle backoff/send block). */
  nextWakeAtMonotonic: number | null;
  /** r2 M-01: earliest external target (engine) wall-clock backoff deadline, if any. */
  nextTargetBackoffAt: number | null;
  controllers: WakeControllerEvaluation[];
  targets: WakeTargetSummary;
}

export interface ElasticWakePlanInput {
  /** Wall clock now (ms). Used ONLY for external SW projection timestamps and target backoff deadlines. */
  now: number;
  /**
   * r2 M-01: monotonic now. ALL local durations (single-step lease expiry, idle-spin backoff,
   * send-failure blockedUntil) use this clock exclusively. When omitted (legacy callers/tests)
   * it falls back to `now`.
   */
  monotonicNow?: number;
  snapshot: WakeSnapshotLike | null | undefined;
  controllers: readonly WakeControllerInput[];
  rotation?: readonly string[];
  state?: ElasticWakeState | null;
  leaseTtlMs?: number;
  /**
   * r3 W-03: current registered target serverIds (from saved settings). A probeGate whose target
   * has left this registry is stale and is cleared so a new half-open target is not permanently
   * blocked. Omitted -> safe fallback: a non-empty healthy current snapshot host set omitting the
   * old target also establishes disappearance; empty/error snapshots never clear by themselves.
   */
  registeredServerIds?: readonly string[];
  /** Alias of registeredServerIds for callers that name the active target registry. */
  registeredTargetServerIds?: readonly string[];
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function createElasticWakeState(): ElasticWakeState {
  return { lease: null, grantSeq: 0, lastGrantedSeq: {}, idle: {}, probeGate: null };
}

export function cloneElasticWakeState(state: ElasticWakeState | null | undefined): ElasticWakeState {
  const base = createElasticWakeState();
  try {
    if (!state || typeof state !== "object") return base;
    base.grantSeq = Number.isSafeInteger(state.grantSeq) && state.grantSeq > 0 ? state.grantSeq : 0;
    if (state.lease && typeof state.lease === "object" && typeof state.lease.agentId === "string") {
      base.lease = {
        agentId: state.lease.agentId,
        grantedAt: state.lease.grantedAt,
        expiresAt: state.lease.expiresAt,
        grantSeq: state.lease.grantSeq,
        kind: state.lease.kind === "half_open_probe" ? "half_open_probe" : "normal",
        targetServerId: state.lease.targetServerId,
        baselineOwnSignature: typeof state.lease.baselineOwnSignature === "string" ? state.lease.baselineOwnSignature : "",
        factKey: typeof state.lease.factKey === "string" ? state.lease.factKey : "",
        ...(state.lease.probeCycleKey !== undefined ? { probeCycleKey: state.lease.probeCycleKey } : {}),
      };
    }
    for (const [agentId, seq] of Object.entries(state.lastGrantedSeq ?? {})) {
      if (typeof agentId === "string" && typeof seq === "number" && Number.isFinite(seq)) base.lastGrantedSeq[agentId] = seq;
    }
    for (const [agentId, record] of Object.entries(state.idle ?? {})) {
      if (!record || typeof record !== "object") continue;
      base.idle[agentId] = { count: record.count, backoffUntil: record.backoffUntil, factKey: record.factKey, suppressed: record.suppressed === true };
    }
    if (state.probeGate && typeof state.probeGate === "object" && typeof state.probeGate.serverId === "string") {
      base.probeGate = { serverId: state.probeGate.serverId, cycleKey: state.probeGate.cycleKey ?? null, grantedAt: state.probeGate.grantedAt };
    }
  } catch {
    return createElasticWakeState();
  }
  return base;
}

function emptyTargetSummary(): WakeTargetSummary {
  return { hosts: [], admitted: [], normal: [], halfOpen: [], paused: [], backingOff: [], nextBackoffAt: null, allCandidatesBlockedByPauseOrBackoff: false };
}

function backoffDeadline(host: ElasticHostEvaluation, now: number): number | null {
  const explicit = (host as ElasticHostEvaluation & { backoffUntil?: unknown }).backoffUntil;
  if (isFiniteNumber(explicit)) return explicit;
  if (isFiniteNumber(now) && typeof host.reason === "string") {
    const match = /剩\s*(\d+)s/.exec(host.reason);
    if (match) return now + Number(match[1]) * 1000;
  }
  return null;
}

const AUTHORITATIVE_ADMITTED_STATES: ReadonlySet<string> = new Set(["open", "degraded", "half_open"]);

/**
 * 可选-3 (r2): fail-closed authoritative admission predicate. `admitted: true` alone is not
 * trusted when the same evaluation contradicts itself: only open/degraded/half_open may be
 * admitted, and an admitted host may not be offline/unreachable/truncated or explicitly marked
 * ineligible / not capacity-admitted. Unknown/future states are rejected.
 */
export function isAuthoritativeAdmittedTarget(host: ElasticHostEvaluation | null | undefined): boolean {
  try {
    if (!host || typeof host !== "object") return false;
    if (host.admitted !== true) return false;
    if (typeof host.elasticState !== "string" || !AUTHORITATIVE_ADMITTED_STATES.has(host.elasticState)) return false;
    if (host.online === false || host.reachable === false || host.truncated === true) return false;
    if ((host as { eligible?: unknown }).eligible === false) return false;
    if ((host as { capacityAdmitted?: unknown }).capacityAdmitted === false) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Supply-side classification. ONLY an authoritative `admitted === true` evaluation counts (see
 * isAuthoritativeAdmittedTarget); legacy runningCount/recommendedTargets fields are never
 * consulted as dispatch authority and contradictory states fail closed.
 */
export function analyzeWakeTargets(snapshot: WakeSnapshotLike | null | undefined, now: number): WakeTargetSummary {
  try {
    if (!snapshot || typeof snapshot !== "object" || snapshot.error !== undefined) return emptyTargetSummary();
    const scheduleHosts = snapshot.elasticSchedule && Array.isArray(snapshot.elasticSchedule.hosts) ? snapshot.elasticSchedule.hosts : null;
    const raw = scheduleHosts ?? (Array.isArray(snapshot.recommendedOrder) ? snapshot.recommendedOrder : []);
    const hosts = raw.filter((host): host is ElasticHostEvaluation => Boolean(host && typeof host === "object" && typeof host.serverId === "string" && host.serverId.length > 0));
    const admitted = hosts.filter((host) => isAuthoritativeAdmittedTarget(host));
    const normal = admitted.filter((host) => host.elasticState !== "half_open");
    const halfOpen = admitted.filter((host) => host.elasticState === "half_open");
    const paused = hosts.filter((host) => host.elasticState === "paused");
    const backingOff = hosts.filter((host) => host.elasticState === "backing_off");
    let nextBackoffAt: number | null = null;
    if (isFiniteNumber(now)) {
      for (const host of backingOff) {
        const deadline = backoffDeadline(host, now);
        if (deadline !== null && deadline > now && (nextBackoffAt === null || deadline < nextBackoffAt)) nextBackoffAt = deadline;
      }
    }
    const allCandidatesBlockedByPauseOrBackoff = admitted.length === 0 && hosts.length > 0 && hosts.every((host) => host.elasticState === "paused" || host.elasticState === "backing_off");
    return { hosts, admitted, normal, halfOpen, paused, backingOff, nextBackoffAt, allCandidatesBlockedByPauseOrBackoff };
  } catch {
    return emptyTargetSummary();
  }
}

/** Pure per-controller demand gate with explicit fail-closed reasons. Never throws. */
export function evaluateWakeController(controller: WakeControllerInput | null | undefined, now: number): WakeControllerEvaluation {
  const agentId = controller && typeof controller.agentId === "string" ? controller.agentId : "";
  const blocked = (reason: WakeControllerBlockReason, partial: Partial<WakeControllerEvaluation> = {}): WakeControllerEvaluation => ({
    agentId,
    eligible: false,
    work: false,
    wakeable: false,
    reason,
    workKey: null,
    projection: null,
    projectionStatus: "missing",
    supportsSuppression: false,
    emptyWakeEligible: false,
    ...partial,
  });
  try {
    if (!controller || typeof controller !== "object" || controller.tracked !== true) return blocked("not_tracked");
    if (controller.verified !== true) return blocked("not_verified");
    // r2 M-07: parse the projection/work fact even while the controller is running so idle-spin
    // normalization can distinguish "busy" from "work really gone / fact changed".
    const fact = controller.metadataUnavailable === true
      ? { status: "missing" as RequirementProjectionStatus, work: false, workKey: null as string | null, projection: null as RequirementWakeProjection | null, supportsSuppression: false, emptyWakeEligible: false }
      : (() => {
          const read = readRequirementWakeProjection(controller.metadata, now);
          if (read.status !== "valid") {
            return { status: read.status, work: false, workKey: null as string | null, projection: null as RequirementWakeProjection | null, supportsSuppression: false, emptyWakeEligible: false };
          }
          const projection = read.projection;
          const work = read.workReady === true;
          const workKey = work ? (projection.fingerprint && projection.fingerprint.length > 0 ? projection.fingerprint : `empty:${projection.emptyIds.join(",")}`) : null;
          return {
            status: "valid" as RequirementProjectionStatus,
            work,
            workKey,
            projection,
            supportsSuppression: projectionSupportsEmptyWakeSuppression(projection),
            emptyWakeEligible: projection.emptyWakeEligible === true,
          };
        })();
    const common: Partial<WakeControllerEvaluation> = {
      work: fact.work,
      workKey: fact.workKey,
      projection: fact.projection,
      projectionStatus: fact.status,
      supportsSuppression: fact.supportsSuppression,
      emptyWakeEligible: fact.emptyWakeEligible,
    };
    if (controller.running === true) return blocked("running", common);
    if (controller.settled === false) return blocked("not_settled", common);
    if (controller.paused === true) return blocked("paused", common);
    if (controller.hasPendingUserMessage === true) return blocked("pending_user_message", common);
    if (controller.archived === true) return blocked("archived", common);
    if (controller.metadataUnavailable === true) return blocked("metadata_unavailable");
    if (fact.status !== "valid" || fact.projection === null) {
      const status = fact.status;
      const reason: WakeControllerBlockReason =
        status === "missing" ? "projection_missing" :
        status === "expired" ? "projection_expired" :
        status === "future" ? "projection_future" : "projection_invalid";
      return blocked(reason, common);
    }
    const projection = fact.projection;
    if (!fact.work) {
      const reason: WakeControllerBlockReason =
        projection.hasDispatchableWork === null ? "work_unknown" :
        projection.hasDispatchableWork === false ? "no_dispatchable_work" : "empty_ids_missing";
      return blocked(reason, common);
    }
    if (fact.emptyWakeEligible !== true) return blocked("sw_wake_not_eligible", common);
    if (fact.supportsSuppression !== true) return blocked("projection_invalid", common);
    if (controller.swLeaseActive !== undefined && controller.swLeaseActive !== true) return blocked("sw_lease_not_ready", common);
    return { ...blocked("eligible", common), eligible: true, wakeable: true, work: true };
  } catch {
    return blocked("projection_invalid");
  }
}

export function evaluateWakeControllers(controllers: readonly WakeControllerInput[] | null | undefined, now: number): WakeControllerEvaluation[] {
  try {
    return (Array.isArray(controllers) ? controllers : []).map((controller) => evaluateWakeController(controller, now));
  } catch {
    return [];
  }
}

export function halfOpenCycleKey(target: Pick<ElasticHostEvaluation, "backoffUntil"> & { backoffUntil?: unknown }): string | null {
  return isFiniteNumber(target.backoffUntil) ? String(target.backoffUntil) : null;
}

/**
 * r2 M-07 — bounded idle-spin history retention.
 *
 * The old rule dropped idle records whenever `evaluation.work` was false, which includes a busy
 * running controller (early `running` gate), so slow >TTL empty spins always restarted at count=1
 * and could retry forever. New rule:
 *  - controlled controller running (busy): PRESERVE the record; only clear when a valid projection
 *    proves the dispatchable-work fact key changed (new fingerprint/emptyIds);
 *  - not busy: clear on tracked/verified loss, on valid work fact key change, or on settled idle
 *    with CONFIRMED no dispatchable work (`hasDispatchableWork === false`, or contradictory true
 *    with an empty id list). Incomplete `null`, missing/invalid/expired/future projections are not
 *    "confirmed no work" and never erase bounded history;
 *  - otherwise same fact while wakeable/backing off/not eligible: PRESERVE.
 */
function normalizeIdleState(state: ElasticWakeState, controllers: readonly WakeControllerInput[], evaluations: readonly WakeControllerEvaluation[]): void {
  const byId = new Map<string, { controller: WakeControllerInput; evaluation: WakeControllerEvaluation }>();
  for (let index = 0; index < controllers.length; index++) {
    const controller = controllers[index];
    const evaluation = evaluations[index];
    if (controller && evaluation && typeof controller.agentId === "string") byId.set(controller.agentId, { controller, evaluation });
  }
  for (const [agentId, record] of Object.entries(state.idle)) {
    const pair = byId.get(agentId);
    if (!pair || !record) {
      delete state.idle[agentId];
      continue;
    }
    const { controller, evaluation } = pair;
    if (controller.tracked !== true || controller.verified !== true) {
      delete state.idle[agentId];
      continue;
    }
    const busy = controller.running === true;
    if (busy) {
      // Running controller: preserve bounded history; clear only when a valid projection shows a
      // genuinely different dispatchable-work fact. Transient invalid/missing/null while busy keeps it.
      if (evaluation.projectionStatus === "valid" && evaluation.work === true && evaluation.workKey !== null && evaluation.workKey !== record.factKey) {
        delete state.idle[agentId];
      }
      continue;
    }
    if (evaluation.projectionStatus === "valid") {
      if (evaluation.work === true) {
        if (evaluation.workKey !== null && evaluation.workKey !== record.factKey) delete state.idle[agentId];
        continue;
      }
      const projection = evaluation.projection;
      const confirmedNoWork = projection !== null && (projection.hasDispatchableWork === false || (projection.hasDispatchableWork === true && projection.emptyIds.length === 0));
      if (confirmedNoWork) delete state.idle[agentId];
      // null (incomplete observation) or other non-work reasons are not "confirmed no work": preserve.
      continue;
    }
    // Not busy but projection invalid/missing/expired/future: not confirmed no work; preserve.
  }
}

/** r2 M-06: probe gate is revoked ONLY by authoritative terminal facts, never by transient states. */
function isProbeGateAuthoritativelyRevoked(gate: ProbeWakeGate, targets: WakeTargetSummary): boolean {
  const previousCycle = gate.cycleKey !== null && gate.cycleKey !== "" ? Number(gate.cycleKey) : Number.NaN;
  for (const host of targets.hosts) {
    if (!host || host.serverId !== gate.serverId) continue;
    // 1) Target explicitly recovered to healthy/open admitted.
    if (host.elasticState === "open" && isAuthoritativeAdmittedTarget(host)) return true;
    // 2) Target entered a NEWER backoff cycle (backoffUntil advanced). The engine attaches this
    // optional field to backing_off / half_open, but any authoritative numeric advancement is a
    // terminal new-cycle signal; equal/stale or transient snapshots without it never clear.
    const nextBackoff = (host as ElasticHostEvaluation & { backoffUntil?: unknown }).backoffUntil;
    if (isFiniteNumber(nextBackoff)) {
      if (!Number.isFinite(previousCycle)) return true;
      if (nextBackoff > previousCycle) return true;
    }
  }
  return false;
}

/** Pure deterministic single-step wake planner. Total over hostile/degenerate inputs. */
export function planElasticWake(input: ElasticWakePlanInput): WakePlan {
  let state = createElasticWakeState();
  const fallbackTargets = emptyTargetSummary();
  try {
    const rawNow = input?.now;
    const nowFinite = isFiniteNumber(rawNow);
    const wallNow = nowFinite ? (rawNow as number) : Number.NaN;
    const rawMono = input?.monotonicNow;
    const monoFinite = nowFinite && (rawMono === undefined || isFiniteNumber(rawMono));
    const monoNow = monoFinite ? (rawMono === undefined ? wallNow : (rawMono as number)) : Number.NaN;
    state = cloneElasticWakeState(input?.state);
    if (state.lease && monoFinite && monoNow >= state.lease.expiresAt) state.lease = null;
    const controllers = Array.isArray(input?.controllers) ? input.controllers : [];
    const evaluations = controllers.map((controller) => evaluateWakeController(controller, wallNow));
    normalizeIdleState(state, controllers, evaluations);
    const targets = analyzeWakeTargets(input?.snapshot, wallNow);
    if (state.probeGate) {
      const gate = state.probeGate;
      const explicitRegistry = Array.isArray(input?.registeredServerIds)
        ? input.registeredServerIds
        : Array.isArray(input?.registeredTargetServerIds)
          ? input.registeredTargetServerIds
          : null;
      let targetStillRegistered = true;
      if (explicitRegistry !== null) {
        targetStillRegistered = explicitRegistry.some((serverId) => serverId === gate.serverId);
      } else {
        const rawSnapshot = input?.snapshot as { error?: unknown } | null | undefined;
        // Fallback only when the current snapshot is a healthy non-empty host observation: an
        // empty host list or error snapshot is transient and must preserve the gate (r2 M-06).
        if (rawSnapshot && typeof rawSnapshot === "object" && rawSnapshot.error === undefined && targets.hosts.length > 0) {
          targetStillRegistered = targets.hosts.some((host) => host && host.serverId === gate.serverId);
        }
      }
      if (!targetStillRegistered || isProbeGateAuthoritativelyRevoked(gate, targets)) state.probeGate = null;
    }
    const base = { state, controllers: evaluations, targets };
    if (!nowFinite || !monoFinite) {
      return { ...base, action: "silent", reason: "invalid_now", candidate: null, nextWakeAt: null, nextWakeAtMonotonic: null, nextTargetBackoffAt: null };
    }
    if (state.lease) {
      const expires = Number.isFinite(state.lease.expiresAt) ? state.lease.expiresAt : null;
      return { ...base, action: "wait", reason: "single_step_lease_active", candidate: null, nextWakeAt: expires, nextWakeAtMonotonic: expires, nextTargetBackoffAt: null };
    }
    if (targets.admitted.length === 0) {
      const snapshot = input?.snapshot;
      let reason: string;
      if (!snapshot || typeof snapshot !== "object") reason = "snapshot_unavailable";
      else if (snapshot.error !== undefined) reason = "snapshot_error";
      else if (targets.hosts.length === 0) reason = "no_registered_targets";
      else if (targets.allCandidatesBlockedByPauseOrBackoff) reason = targets.backingOff.length === 0 ? "all_targets_paused" : "all_targets_paused_or_backing_off";
      else reason = "no_admitted_target";
      const nextTargetBackoffAt = targets.nextBackoffAt !== null ? targets.nextBackoffAt : targets.backingOff.length > 0 ? wallNow + 1000 : null;
      return { ...base, action: nextTargetBackoffAt !== null ? "wait" : "silent", reason, candidate: null, nextWakeAt: nextTargetBackoffAt, nextWakeAtMonotonic: null, nextTargetBackoffAt };
    }
    let allowedTargets: ElasticHostEvaluation[];
    let kind: WakeTargetKind;
    if (targets.normal.length > 0) {
      allowedTargets = targets.normal;
      kind = "normal";
    } else {
      if (state.probeGate) {
        return { ...base, action: "silent", reason: "half_open_probe_already_woken", candidate: null, nextWakeAt: null, nextWakeAtMonotonic: null, nextTargetBackoffAt: null };
      }
      allowedTargets = targets.halfOpen;
      kind = "half_open_probe";
    }
    let nextMonoRetry: number | null = null;
    const considerMonoRetry = (at: number) => {
      if (isFiniteNumber(at) && at > monoNow && (nextMonoRetry === null || at < nextMonoRetry)) nextMonoRetry = at;
    };
    const selectable: Array<{ evaluation: WakeControllerEvaluation; input: WakeControllerInput; order: number }> = [];
    for (let index = 0; index < controllers.length; index++) {
      const evaluation = evaluations[index];
      const raw = controllers[index];
      if (!evaluation.eligible || evaluation.workKey === null) continue;
      if (isFiniteNumber(raw.blockedUntil) && monoNow < raw.blockedUntil) {
        considerMonoRetry(raw.blockedUntil);
        continue;
      }
      const idle = state.idle[evaluation.agentId];
      if (idle) {
        if (idle.suppressed === true) continue;
        if (monoNow < idle.backoffUntil) {
          considerMonoRetry(idle.backoffUntil);
          continue;
        }
      }
      selectable.push({ evaluation, input: raw, order: index });
    }
    if (selectable.length === 0) {
      const reason = nextMonoRetry !== null ? "controllers_backing_off" : "no_wakeable_controller";
      const wallEstimate = nextMonoRetry !== null ? wallNow + (nextMonoRetry - monoNow) : null;
      return { ...base, action: nextMonoRetry !== null ? "wait" : "silent", reason, candidate: null, nextWakeAt: wallEstimate, nextWakeAtMonotonic: nextMonoRetry, nextTargetBackoffAt: null };
    }
    const rotation = Array.isArray(input?.rotation) ? input.rotation.filter((id): id is string => typeof id === "string") : [];
    const rotationIndex = new Map<string, number>();
    for (const id of rotation) if (!rotationIndex.has(id)) rotationIndex.set(id, rotationIndex.size);
    for (const controller of controllers) if (!rotationIndex.has(controller.agentId)) rotationIndex.set(controller.agentId, rotationIndex.size);
    const lastSeq = (agentId: string): number => (Number.isFinite(state.lastGrantedSeq[agentId]) ? state.lastGrantedSeq[agentId] : 0);
    selectable.sort((left, right) => {
      const seqDelta = lastSeq(left.evaluation.agentId) - lastSeq(right.evaluation.agentId);
      if (seqDelta !== 0) return seqDelta;
      const orderDelta = (rotationIndex.get(left.evaluation.agentId) ?? left.order) - (rotationIndex.get(right.evaluation.agentId) ?? right.order);
      if (orderDelta !== 0) return orderDelta;
      return left.evaluation.agentId < right.evaluation.agentId ? -1 : left.evaluation.agentId > right.evaluation.agentId ? 1 : 0;
    });
    const chosen = selectable[0];
    const target = allowedTargets[0];
    const candidate: WakeCandidate = {
      agentId: chosen.evaluation.agentId,
      kind,
      target,
      targetServerIds: allowedTargets.map((host) => host.serverId),
      workKey: chosen.evaluation.workKey as string,
      probeCycleKey: kind === "half_open_probe" ? halfOpenCycleKey(target) : null,
    };
    return {
      ...base,
      action: "wake",
      reason: kind === "normal" ? "admitted_target_available" : "half_open_probe_opportunity",
      candidate,
      nextWakeAt: null,
      nextWakeAtMonotonic: null,
      nextTargetBackoffAt: null,
    };
  } catch {
    return { action: "silent", reason: "planner_error", state, candidate: null, nextWakeAt: null, nextWakeAtMonotonic: null, nextTargetBackoffAt: null, controllers: [], targets: fallbackTargets };
  }
}

export interface GrantWakeLeaseInput {
  agentId: string;
  now: number;
  /** r2 M-01: monotonic timestamp used for grantedAt/expiresAt/probeGate.grantedAt (fallback now). */
  monotonicNow?: number;
  ttlMs?: number;
  kind: WakeTargetKind;
  targetServerId: string;
  baselineOwnSignature: string;
  factKey: string;
  probeCycleKey?: string | null;
}

/** Pure grant transition: records the single-step lease, bumps grant seq and per-controller last grant. */
export function grantWakeLease(state: ElasticWakeState | null | undefined, input: GrantWakeLeaseInput): ElasticWakeState {
  const next = cloneElasticWakeState(state);
  const ttl = isFiniteNumber(input?.ttlMs) && input.ttlMs > 0 ? input.ttlMs : DEFAULT_SINGLE_STEP_WAKE_LEASE_MS;
  const now = isFiniteNumber(input.monotonicNow) ? input.monotonicNow : input.now;
  const seq = next.grantSeq + 1;
  next.grantSeq = seq;
  next.lastGrantedSeq[input.agentId] = seq;
  next.lease = {
    agentId: input.agentId,
    grantedAt: now,
    expiresAt: now + ttl,
    grantSeq: seq,
    kind: input.kind === "half_open_probe" ? "half_open_probe" : "normal",
    targetServerId: input.targetServerId,
    baselineOwnSignature: typeof input.baselineOwnSignature === "string" ? input.baselineOwnSignature : "",
    factKey: typeof input.factKey === "string" ? input.factKey : "",
    probeCycleKey: input.probeCycleKey ?? null,
  };
  if (next.lease.kind === "half_open_probe") {
    next.probeGate = { serverId: input.targetServerId, cycleKey: input.probeCycleKey ?? null, grantedAt: now };
  }
  return next;
}

export function releaseWakeLease(state: ElasticWakeState | null | undefined): ElasticWakeState {
  const next = cloneElasticWakeState(state);
  next.lease = null;
  return next;
}

export interface RecordIdleSpinInput {
  agentId: string;
  now: number;
  /** r2 M-01: monotonic timestamp used for backoffUntil (fallback now). */
  monotonicNow?: number;
  factKey: string;
  scheduleMs?: readonly number[];
  maxConsecutive?: number;
}

/** Pure bounded idle-spin counter: escalating capped backoff, then same-fact suppression. */
export function recordIdleSpin(state: ElasticWakeState | null | undefined, input: RecordIdleSpinInput): ElasticWakeState {
  const next = cloneElasticWakeState(state);
  const schedule = Array.isArray(input.scheduleMs) && input.scheduleMs.length > 0 ? input.scheduleMs.filter((ms) => isFiniteNumber(ms) && ms > 0) : WAKE_IDLE_BACKOFF_SCHEDULE_MS;
  const effectiveSchedule = schedule.length > 0 ? schedule : WAKE_IDLE_BACKOFF_SCHEDULE_MS;
  const maxConsecutive = isFiniteNumber(input.maxConsecutive) && input.maxConsecutive >= 1 ? Math.floor(input.maxConsecutive) : WAKE_IDLE_MAX_CONSECUTIVE_SPINS;
  const previous = next.idle[input.agentId];
  const count = previous && previous.factKey === input.factKey ? previous.count + 1 : 1;
  const backoffMs = effectiveSchedule[Math.min(count - 1, effectiveSchedule.length - 1)];
  const baseNow = isFiniteNumber(input.monotonicNow) ? input.monotonicNow : input.now;
  next.idle[input.agentId] = {
    count,
    backoffUntil: baseNow + backoffMs,
    factKey: input.factKey,
    suppressed: count >= maxConsecutive,
  };
  return next;
}

/** Clear bounded backoff/dedupe after real non-reminder progress or an own sub-session change. */
export function clearControllerWakeProgress(state: ElasticWakeState | null | undefined, agentId: string): ElasticWakeState {
  const next = cloneElasticWakeState(state);
  if (typeof agentId === "string") delete next.idle[agentId];
  return next;
}
