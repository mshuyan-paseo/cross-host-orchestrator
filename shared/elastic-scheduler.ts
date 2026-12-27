import {
  buildHostTelemetrySignal,
  DEFAULT_HOST_ROLE,
  DEFAULT_TELEMETRY_TTL_MS,
  getHostRoleProfile,
  HOST_ROLE_PROFILES,
  HOST_TELEMETRY_TIMING,
  hostTelemetrySignalSchema,
  type HostCapacityState,
  type HostRole,
  type HostTelemetrySignal,
} from "./capacity-signal.ts";
import { sanitizeErrorText } from "./sanitize.ts";
import { HOST_RESERVATION_TTL_MS, HOST_WARMUP_MS, TASK_CPU_CORES_BUFFER, TASK_MEMORY_BUFFER_MB } from "./scheduler-policy.ts";
import type { CapacityLimitSignals } from "./capacity-verdict.ts";
import {
  classifyCpuColor,
  classifyMemoryColor,
  judgeHostCapacity,
  type CapacityCoreVerdictCode,
  type CapacityMetricColor,
} from "./capacity-judge.ts";

export { HOST_RESERVATION_TTL_MS, HOST_WARMUP_MS, TASK_CPU_CORES_BUFFER, TASK_MEMORY_BUFFER_MB };

/**
 * R123 layer 2 — controller-side deterministic elastic scheduling engine (r3).
 *
 * 100% pure functions: zero I/O, zero timers, zero randomness, no input mutation.
 *
 * Feed-forward loop: each target publishes a discrete capacity signal; the controller trusts it
 * only while fresh and open. Missing/expired/future/rolled-back/fallback-memory signals degrade
 * conservatively.
 *
 * Feedback loop (r2 M-02 / r3 R2-01): pacing locks and exponential backoff are DERIVED FROM THE
 * TARGET'S REAL OBSERVED SESSION SUMMARIES (public Paseo AgentSnapshot fields `createdAt`,
 * `updatedAt`, `status`, optional `lastError`). There is no caller-reporting authority.
 *
 * Cross-host clock skew (r3 R2-01): target timestamps and controller `now` can disagree. All
 * timestamp comparisons go through `resolveObservedSessionClock`: timestamps beyond local
 * `now + tolerance` are clamped conservatively (error failureAt=local now; new active sessions
 * start pacing at local now/first observation anchor). The singleton HostLoadService keeps a
 * bounded, TTL-cleaned, per-host `agentId -> firstObservedAt/stableSince/slowStartAt` observation
 * memory. It is an optional explicit INPUT to the pure engine (never hidden mutation), so the
 * fold remains a deterministic pure function of `(sessions, now, memory)`. After a restart the
 * memory is empty and the engine safely falls back to clamped timestamps (documented degrade:
 * locks/backoff can only stay longer, never be dropped). Controller clock rollback never moves
 * `lastSeenAt`/`slowStartLastObservedAt` backwards (r4 O3-01): both are monotonic non-decreasing.
 *
 * Unified slow-start / error state machine (r4 R3-01): slow-start facts live in this local memory
 * so an observed `initializing >15s` penalty survives the transition to running. A recorded slow
 * fact is ALWAYS one failure event at its last local observation time — there is NO 45s
 * truncation. Single slow start (45s), double slow start (90s), old error + slow start (90s) and
 * further stacking (180s/300s) all serve the FULL aggregate schedule: while `now < backoffUntil`
 * the host is `backing_off` (no admission); at `now >= backoffUntil` it is `half_open` and admits
 * exactly one brand-new never-slow probe; only that new healthy probe stably running/idle for
 * `HOST_PROBE_STABLE_WINDOW_MS` (5s) triggers `reset()` back to `healthy/open`, after which new
 * failures restart at `failures=1` (45s). A formerly-slow session can never occupy the probe slot
 * nor reach the half-open recovery `reset()` branch.
 *
 * Symmetric recovery watermark (r5 R4-01): the fold's reset() only clears per-fold locals, so the
 * recovery result is ALSO persisted into `HostObservationMemory.hostRecoveries[serverId] =
 * { recoveredAt, clearedFailureFloorAt }` by advanceObservationMemory (pure, bounded/evicted with
 * the same maxHosts cap). The fold consumes a settled old slow/error event only when BOTH
 * `eventFailureAt <= clearedFailureFloorAt` AND `(entryFirstSeenLocalAt ?? eventFailureAt) <=
 * recoveredAt`, so a same-millisecond new failure or a brand-new session with a lagging target
 * clock is never wrongly consumed; ongoing `initializing >15s` (failure at now) is never affected.
 * After the recovery witness is archived away or itself errors, settled old debts never resurrect.
 *
 * Monotonic integer causal epochs (r6 R5-01/R5-02, r7 R6-01/W1): wall-clock causality is fully
 * replaced by a per-host integer counter (hostEpochs.nextEpoch, never decreasing, independent of
 * NTP rollback and target clock skew). Each entry carries seenEpoch (assigned at first local
 * observation, immutable), slowStartEpoch (allocated only on first slow-start detection >15s,
 * never overwritten by error), errorEpoch (allocated only on a new error observation/transition;
 * failureEpoch kept for backward compat) and errorObservedAt (fixed local observation anchor for
 * hot new errors, used directly as the sole failure start so repeated scans under rollback never
 * slide backoffUntil right; null for cold-start historical errors, which fall back to failureAt).
 * Memory-mode folds sort by status-appropriate eventEpoch (error => errorEpoch ?? seenEpoch;
 * non-error => unconsumed slowStartEpoch ?? seenEpoch), consume settled debts strictly by
 * slowStartEpoch/errorEpoch <= clearedFailureEpoch, and allow reset() only for a never-slow
 * witness whose seenEpoch is strictly greater than every active failure epoch. hostRecoveries
 * remains as a compat/read-only wall-clock watermark, refreshed only when clearedFailureEpoch
 * truly increases.
 *
 * Monotonic warmup pacing (r8 R7-01, r9 R8-01/W1): each memory entry tracks monotonic accumulated
 * `pacingServedMs` (0..HOST_WARMUP_MS), `lastWallClockAt` (unconditionally re-anchored on wall-clock
 * rollback so subsequent +1s ticks continue accumulating instead of rewinding negative), and
 * optional `lastMonotonicAt` (when `monotonicNow` is supplied, pacing and TTL age use monotonic
 * deltas immune to both forward wall-clock jumps and backward rollbacks). `historicalOnFirstSight`
 * applies strictly on cold start (`!hostInitialized`), so any newly appearing session on a hot
 * host always starts at `pacingServedMs = 0` and serves the full 20s warmup regardless of lagging
 * target timestamps or forward wall-clock jumps. Pending reservations carry optional monotonic
 * bounds (`claimedMonotonicAt` / `expiresMonotonicAt`) and cap wall-only remaining time at
 * `HOST_RESERVATION_TTL_MS` so rollback never inflates a 20s claim to hours. `evaluateHost`
 * consumes `latestObservedDispatchRemainingMs` so an older witness still listed after a rollback
 * can never trap an expired error backoff in `warming`.
 *
 * Local reservations (r2 M-03): `tryClaimDispatch` on the singleton HostLoadService records a
 * short-lived (20s) pending reservation. Active reservations count as pending memory buffers and
 * pacing locks so concurrent calls in one plugin instance cannot steal the same half-open probe.
 * Cross-controller there is no shared global lock; residual race windows are covered by the
 * target's autonomous signal and the next observation-derived scan.
 */

export type TaskWeight = "light" | "normal" | "heavy";
export type TelemetryStatus = "valid" | "stale" | "unavailable";

export type ElasticState =
  | "open"
  | "cruise"
  | "full"
  | "paused"
  | "warming"
  | "backing_off"
  | "half_open"
  | "degraded"
  | "offline"
  | "error"
  | "truncated"
  | "dsh_busy";

export const DEFAULT_TASK_WEIGHT: TaskWeight = "heavy";
export const HOST_BACKOFF_BASE_MS = 45_000;
export const HOST_BACKOFF_MAX_MS = 300_000;
export const HOST_BACKOFF_SCHEDULE_MS: readonly number[] = Object.freeze([45_000, 90_000, 180_000, 300_000]);
export const HOST_STARTUP_SLOW_THRESHOLD_MS = 15_000;
export const PREFERRED_LIGHT_LOAD_CPU_MAX = HOST_ROLE_PROFILES.interactive.admitThreshold;
export const PREFERRED_LIGHT_LOAD_MAX_RUNNING = 1;
/** Small skew allowance when matching an observed session to a local claim. */
export const OBSERVED_DISPATCH_CLOCK_SKEW_MS = 5_000;
/** Central definition of probe stability and bounded local observation memory. */
export const HOST_PROBE_STABLE_WINDOW_MS = 5_000;
export const HOST_OBSERVATION_MEMORY_LIMITS = Object.freeze({
  ttlMs: 600_000,
  maxEntriesPerHost: 512,
  maxHosts: 64,
  probeStableWindowMs: HOST_PROBE_STABLE_WINDOW_MS,
});

export interface ElasticRunningTask {
  id?: string;
  status?: string;
  weight?: TaskWeight | string | null;
  taskWeight?: TaskWeight | string | null;
  labels?: Readonly<Record<string, unknown>> | null;
  createdAt?: string | number | null;
  updatedAt?: string | number | null;
  lastError?: string | null;
}

/** Public Paseo AgentSnapshot fields used for observed feedback (no internal/occasional fields). */
export interface ObservedSessionSummary {
  id?: string;
  status?: string;
  createdAt?: string | number | null;
  updatedAt?: string | number | null;
  lastError?: string | null;
  weight?: TaskWeight | string | null;
  taskWeight?: TaskWeight | string | null;
  labels?: Readonly<Record<string, unknown>> | null;
}

/** One locally observed session fact. All times are on the controller's local clock. */
export interface ObservedSessionMemoryEntry {
  /** Local anchor used by pacing (reservation claimedAt when converted, otherwise first local observation). */
  firstObservedAt: number;
  /** Actual local time this id was first seen (not overridden by reservation anchors). */
  firstSeenLocalAt: number;
  lastSeenAt: number;
  status: string;
  statusSince: number;
  /** Local time this session entered running/idle (start of the stability window). */
  stableSince: number | null;
  /** Local time an initializing status was first observed beyond the 15s slow-start threshold. */
  slowStartAt: number | null;
  /** Most recent local observation of that ongoing slow initializing status (never moves backwards). */
  slowStartLastObservedAt: number | null;
  slowStartDurationMs: number | null;
  /** r6: monotonic per-host epoch assigned at first local observation; never changes afterwards. */
  seenEpoch: number;
  /** r6 compat: most recently allocated failure epoch (slow start or error); null if never failed. */
  failureEpoch: number | null;
  /** r7 W1: causal epoch allocated only on first slow-start detection (>15s); never overwritten by error. */
  slowStartEpoch: number | null;
  /** r7 W1: causal epoch allocated only on a new error observation/transition; decoupled from slowStartEpoch. */
  errorEpoch: number | null;
  /** r6/r7: fixed local observation anchor for hot new errors (sole failure start); null for cold-start historical errors. */
  errorObservedAt: number | null;
  /** r8 R7-01: monotonic accumulated warmup pacing served (0..HOST_WARMUP_MS); never rewinds on rollback. */
  pacingServedMs?: number;
  /** r8 R7-01: raw controller wall clock at last observation; re-anchored on rollback for forward deltas. */
  lastWallClockAt?: number;
  /** r8 R7-01: optional monotonic clock reading at last observation (only when monotonicNow is supplied). */
  lastMonotonicAt?: number | null;
  reservationId?: string;
}

/** r5 R4-01: per-host half-open recovery watermark persisted symmetrically with the fold reset(). */
export interface HostRecoveryWatermark {
  /** Local time the brand-new healthy probe completed the stable window and triggered reset(). */
  recoveredAt: number;
  /** Highest failure timestamp cleared by that reset(); old debts at/below it are settled. */
  clearedFailureFloorAt: number;
}

/** r6: per-host monotonic integer causal epoch state, maintained/evicted with the maxHosts cap. */
export interface HostEpochState {
  /** Last allocated epoch; the next allocation is ++nextEpoch. Never decreases. */
  nextEpoch: number;
  /** Highest failure epoch settled by a real half-open recovery; the ONLY consumption authority. */
  clearedFailureEpoch: number;
  /** False only during the host's very first scan (cold start); true afterwards. */
  initialized: boolean;
}

/** Bounded per-host local observation memory. Treated as immutable input/output by pure functions. */
export interface HostObservationMemory {
  hosts: Record<string, Record<string, ObservedSessionMemoryEntry>>;
  /** r5 compat/read-only wall-clock watermark; refreshed only when clearedFailureEpoch increases. */
  hostRecoveries?: Record<string, HostRecoveryWatermark>;
  /** r6: optional for backward compatibility; absent means no epoch state yet (cold start). */
  hostEpochs?: Record<string, HostEpochState>;
}

export interface ObservedFeedbackContext {
  observationMemory?: HostObservationMemory | null;
  serverId?: string;
  reservations?: readonly HostDispatchReservation[] | null;
  monotonicNow?: number | null;
}

export interface ElasticHostInput {
  serverId: string;
  label?: string;
  online?: boolean;
  reachable?: boolean;
  status?: string;
  runningCount?: number | null;
  truncated?: boolean;
  running?: readonly (ElasticRunningTask | TaskWeight | string | null | undefined)[] | null;
  sessions?: readonly ObservedSessionSummary[] | null;
  telemetry?: unknown;
  /** R151: number of running/initializing dsh-managed sessions from the pure facts layer. */
  dshRunningCount?: number | null;
  /** R151: production facts are authoritative; missing/stale facts must never degrade into admission. */
  requireAuthoritativeTelemetry?: boolean;
  /**
   * R3 F-03: explicit hard-gate explanation from the facts projection (for example a legacy target
   * that never reported the 60s CPU average or the R151 running counters). Never admits.
   */
  telemetryIssue?: string;
}

export interface HostDispatchReservation {
  id?: string;
  serverId: string;
  taskWeight: TaskWeight | string;
  claimedAt: number;
  expiresAt: number;
  /** r9 W1: optional monotonic timestamps when the host service has a monotonic clock. */
  claimedMonotonicAt?: number | null;
  expiresMonotonicAt?: number | null;
  probe?: boolean;
  knownSessionIds?: readonly string[];
}

export interface ElasticScheduleInput {
  hosts: readonly ElasticHostInput[];
  now: number;
  /** Optional monotonic clock (ms, e.g. performance.now()) for wall-clock-proof warmup pacing and TTL aging. */
  monotonicNow?: number | null;
  preferredServerId?: string | null;
  preferredTargetHost?: string | null;
  taskWeight?: TaskWeight | string | null;
  requireLocal?: boolean;
  /** Local pending reservations from this plugin instance only (never cross-controller locks). */
  reservations?: readonly HostDispatchReservation[] | null;
  /** Explicit optional local observation memory. Omitted => stateless clamped-timestamp fallback. */
  observationMemory?: HostObservationMemory | null;
  /** R151: when true only hosts with dshRunningCount === 0 are admissible. */
  requireZeroDsh?: boolean;
}

export interface ElasticHostEvaluation {
  serverId: string;
  label: string;
  online: boolean;
  reachable: boolean;
  runningCount: number | null;
  truncated: boolean;
  elasticState: ElasticState;
  telemetryStatus: TelemetryStatus;
  taskWeight: TaskWeight;
  cpuCores?: number;
  cpuAvg60s?: number;
  availMemMB?: number;
  /** R196: physical total memory MB (propagated from telemetry signal when present). */
  totalMemMB?: number;
  baseReserveMB?: number;
  memHeadroomMB?: number;
  runningBufferMB?: number;
  /** Local reservation buffers awaiting observation (not the pending task being evaluated). */
  pendingBufferMB?: number;
  /** R188 read-only: CPU cores reserved by those same unretired local reservations. */
  pendingReservationCores?: number;
  /** R196 B-02 single-source active warmup reserved memory MB (unretired claims + observed 0~20s linear warmup). */
  activeReservedMemMB?: number;
  /** R196 B-02 single-source active warmup reserved CPU cores (unretired claims + observed 0~20s linear warmup). */
  activeReservedCores?: number;
  /** Memory buffer reserved for the pending task hint of this evaluation. */
  pendingTaskBufferMB?: number;
  /** baseReserveMB + virtualMemMB (weighted running + active reservations + pending task). */
  requiredMemMB?: number;
  /** R178 Part 3: 5s realtime short-window ratio used only for projectedCpuPeak (falls back to cpuAvg60s). */
  cpuShortRatio?: number;
  /** R178 Part 3: weighted observed startup memory (linear decay 100%→0% across HOST_WARMUP_MS). */
  virtualMemMB?: number;
  /** R178 Part 3: weighted virtual CPU cores from observed sessions + active reservations + pending task. */
  virtualCores?: number;
  /** R178 Part 3: availMemMB - virtualMemMB. */
  projectedMemAvailMB?: number;
  /** R178 Part 3: clamp01(cpuAvg60s + virtualCores/cpuCores) — hard admission uses this projection. */
  projectedCpu60s?: number;
  /** R178 Part 3: max(cpuAvg60s, cpuShortRatio) + virtualCores/cpuCores — alert slowdown ONLY, never hard stop. */
  projectedCpuPeak?: number;
  /** R178 Part 3: projected CPU peak at/above alertCpuThreshold OR projected memory at/below base+alert buffer. */
  inAlertZone?: boolean;
  /** R188 read-only: role lens used for this host (mirrors the validated signal role). */
  hostRole?: HostRole;
  /** R196 single-source independent CPU remaining colour. */
  cpuColor?: CapacityMetricColor;
  /** R196 single-source independent physical memory remaining colour. */
  memoryColor?: CapacityMetricColor;
  /** R196 single-source core verdict code (ok / small_only / wait / red). */
  verdictCode?: CapacityCoreVerdictCode;
  /** R196 real remaining ms of active 20s dispatch insufficiency cooldown (0 when expired/retired). */
  recentDispatchRemainingMs?: number;
  /** R188 read-only: which resource(s) actually limited this evaluation. Never affects verdicts. */
  capacityLimit?: CapacityLimitSignals;
  /** R178 Part 3: inAlertZone || feedback half_open (degraded keeps its own pacing guard). */
  needCooldown?: boolean;
  netFreeCores?: number;
  netFreeMemGB?: number;
  score?: number;
  /** Final verdict after requireLocal gating. */
  admitted: boolean;
  eligible: boolean;
  /** True only when the host passed the local capacity/memory/pacing/observation gates before requireLocal. */
  capacityAdmitted: boolean;
  rank: number | null;
  reason: string;
  localBlocked?: boolean;
  /**
   * R124: exact local deadline of the current feedback backoff (ms). Present only while the host is
   * `backing_off` or in the immediately following `half_open` probe epoch; the wake planner uses it
   * to sleep silently until the 429/quota backoff expires and to identify a half-open cycle.
   */
  backoffUntil?: number;
}

export interface ElasticScheduleResult {
  now: number;
  taskWeight: TaskWeight;
  requireLocal: boolean;
  preferredServerId?: string;
  hosts: ElasticHostEvaluation[];
  recommendedOrder: ElasticHostEvaluation[];
  recommended: ElasticHostEvaluation[];
  order: ElasticHostEvaluation[];
  recommendedServerIds: string[];
  reasonCodes: Record<string, string>;
  summary: string;
}

export interface ObservedHostFeedback {
  consecutiveDegradations: number;
  backoffMs: number;
  backoffUntil: number | null;
  reason: string | null;
  phase: "healthy" | "backing_off" | "half_open";
  halfOpen: boolean;
  probeInFlight: boolean;
  probeSessionId?: string;
  lastFailureAt?: number | null;
  lastOutcome?: "healthy" | "degraded" | "probe_pending" | "recovered";
}

export interface HostDispatchClaimResult {
  granted: boolean;
  serverId?: string;
  hostLabel?: string;
  taskWeight: TaskWeight;
  reason: string;
  elasticState?: ElasticState;
  claim?: Required<Pick<HostDispatchReservation, "id" | "serverId" | "taskWeight" | "claimedAt" | "expiresAt" | "probe">> & {
    hostLabel: string;
    taskWeight: TaskWeight;
  };
}

function normalizeTaskWeight(value: unknown): TaskWeight {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (normalized === "light" || normalized === "normal" || normalized === "heavy") return normalized;
  return "heavy";
}

/** Infer a running task's weight from known labels; anything unknown/unlabelled is heavy. */
export function inferTaskWeightFromLabels(labels: Readonly<Record<string, unknown>> | null | undefined): TaskWeight {
  if (!labels || typeof labels !== "object") return "heavy";
  const keys = [
    "cross-host-orchestrator.task-weight",
    "cross-host-orchestrator.taskWeight",
    "cho.task-weight",
    "cho.taskWeight",
    "taskWeight",
    "task-weight",
    "task_weight",
    "weight",
  ];
  for (const key of keys) {
    const raw = labels[key];
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().toLowerCase();
    if (normalized === "light" || normalized === "normal" || normalized === "heavy") return normalized;
  }
  return "heavy";
}

export function getRunningTaskWeight(task: ElasticRunningTask | TaskWeight | string | null | undefined): TaskWeight {
  if (task === null || task === undefined) return "heavy";
  if (typeof task === "string") return normalizeTaskWeight(task);
  if (typeof task !== "object") return "heavy";
  const explicit = task.taskWeight ?? task.weight;
  if (typeof explicit === "string") {
    const normalized = explicit.trim().toLowerCase();
    if (normalized === "light" || normalized === "normal" || normalized === "heavy") return normalized;
  }
  return inferTaskWeightFromLabels(task.labels);
}

function runningTasksOf(host: Pick<ElasticHostInput, "running" | "sessions">): readonly (ElasticRunningTask | TaskWeight | string | null | undefined)[] {
  if (Array.isArray(host.running) && host.running.length > 0) return host.running;
  if (Array.isArray(host.sessions)) return host.sessions.filter((session) => session.status === "running" || session.status === "initializing");
  return [];
}

export interface RunningBufferContext {
  /** Controller-local observation time. Omitted/non-finite means "cannot prove maturity" => conservative. */
  now?: number;
  /** Host key inside observationMemory; defaults to host.serverId or the single-host bucket. */
  serverId?: string;
  /** Full bounded observation memory (direct pure callers) or already-advanced per-host entries. */
  observationMemory?: HostObservationMemory | null;
  memoryEntries?: Record<string, ObservedSessionMemoryEntry> | null;
  monotonicNow?: number | null;
}

type RunningBufferHostInput = Pick<ElasticHostInput, "runningCount" | "running" | "sessions"> & {
  serverId?: string;
  now?: number;
  monotonicNow?: number | null;
  observationMemory?: HostObservationMemory | null;
  memoryEntries?: Record<string, ObservedSessionMemoryEntry> | null;
};

function isActiveSessionStatus(value: unknown): boolean {
  const status = typeof value === "string" ? value.trim().toLowerCase() : "";
  return status === "running" || status === "initializing";
}

/** R178 Part 3 — one measured weight for both memory (MB) and CPU cores. */
export interface RunningVirtualBuffers {
  memMB: number;
  cpuCores: number;
}

/**
 * R178 Part 3 — continuous linear warmup ledger for observed active sessions.
 *
 * weight = clamp01(1 - servedMs / HOST_WARMUP_MS): freshly landed 0s=1.0, 10s=0.5, >=20s=0.0.
 * The SAME weight charges both TASK_MEMORY_BUFFER_MB and TASK_CPU_CORES_BUFFER. Mature steady
 * sessions cost zero; active local reservations and the pending task are charged at w=1.0 by the
 * caller. Maturity/served progress is proven in order by observation-memory pacingServedMs +
 * monotonic/wall delta, legacy firstObservedAt anchor, or clamped target createdAt/updatedAt.
 * Static legacy inputs without any temporal proof remain conservatively at full weight 1.0.
 */
function remainingEntryWarmupMs(
  entry: ObservedSessionMemoryEntry,
  now: number,
  hasMonotonic: boolean,
  monotonicNow: number | undefined,
): number | null {
  if (
    typeof entry.pacingServedMs !== "number" ||
    !Number.isFinite(entry.pacingServedMs) ||
    typeof entry.lastWallClockAt !== "number" ||
    !Number.isFinite(entry.lastWallClockAt)
  ) {
    return null;
  }
  let extra = 0;
  if (hasMonotonic && typeof entry.lastMonotonicAt === "number" && Number.isFinite(entry.lastMonotonicAt)) {
    extra = Math.max(0, (monotonicNow as number) - entry.lastMonotonicAt);
  } else if (Number.isFinite(now) && now > entry.lastWallClockAt) {
    extra = now - entry.lastWallClockAt;
  }
  const servedMs = Math.min(HOST_WARMUP_MS, Math.max(0, entry.pacingServedMs) + extra);
  return Math.max(0, HOST_WARMUP_MS - servedMs);
}

function remainingTimestampWarmupMs(
  descriptor: Pick<ObservedSessionSummary, "createdAt" | "updatedAt" | "status"> | null | undefined,
  now: number,
  entry?: ObservedSessionMemoryEntry,
): number {
  if (!Number.isFinite(now) || !descriptor) return HOST_WARMUP_MS;
  const clock = resolveObservedSessionClock(descriptor, now, entry?.firstObservedAt ?? null);
  if (clock.rawCreatedAt === null || clock.effectiveCreatedAt === null) return HOST_WARMUP_MS;
  let startedAt = clock.effectiveCreatedAt;
  const anchor = entry?.firstObservedAt;
  if (typeof anchor === "number" && Number.isFinite(anchor)) {
    const rawAge = now - startedAt;
    const anchorApplies = entry?.reservationId !== undefined || rawAge < HOST_WARMUP_MS;
    if (anchorApplies) startedAt = Math.max(startedAt, anchor);
  }
  return Math.max(0, HOST_WARMUP_MS - (now - startedAt));
}

/**
 * Σ startup buffers of active running/initializing sessions still inside HOST_WARMUP_MS.
 * Mature steady sessions contribute 0. Unlisted/unlabelled/short-list remainders count as heavy;
 * static inputs without observation timestamps remain conservative (compatibility contract).
 */
export function computeRunningVirtualBuffers(
  host: RunningBufferHostInput,
  context?: RunningBufferContext | number | null,
): RunningVirtualBuffers {
  const runningCount =
    typeof host.runningCount === "number" && Number.isFinite(host.runningCount) && host.runningCount > 0
      ? Math.floor(host.runningCount)
      : 0;
  if (runningCount === 0) return { memMB: 0, cpuCores: 0 };
  const ctx: RunningBufferContext = typeof context === "number" ? { now: context } : (context ?? {});
  const now =
    typeof ctx.now === "number"
      ? ctx.now
      : typeof host.now === "number"
        ? host.now
        : Number.NaN;
  const monotonicRaw =
    typeof ctx.monotonicNow === "number"
      ? ctx.monotonicNow
      : typeof host.monotonicNow === "number"
        ? host.monotonicNow
        : undefined;
  const monotonicNow = typeof monotonicRaw === "number" && Number.isFinite(monotonicRaw) ? monotonicRaw : undefined;
  const hasMonotonic = monotonicNow !== undefined;
  const tasks = runningTasksOf(host);
  const activeSessions = Array.isArray(host.sessions)
    ? host.sessions.filter((candidate) => candidate && typeof candidate === "object" && isActiveSessionStatus(candidate.status))
    : [];
  const serverId =
    typeof ctx.serverId === "string" && ctx.serverId.length > 0
      ? ctx.serverId
      : typeof host.serverId === "string" && host.serverId.length > 0
        ? host.serverId
        : "__single_host__";
  const memoryEntries =
    ctx.memoryEntries ?? host.memoryEntries ?? undefined;
  const fullMemory = ctx.observationMemory ?? host.observationMemory ?? null;

  const contributions: Array<{ id: string; weight: TaskWeight; servedMs: number; memMB: number; cpuCores: number }> = [];
  for (let index = 0; index < runningCount; index += 1) {
    const rawTask = index < tasks.length ? tasks[index] : undefined;
    const taskId =
      rawTask && typeof rawTask === "object" && typeof rawTask.id === "string" && rawTask.id.length > 0
        ? rawTask.id
        : null;
    const matchedSession =
      taskId !== null
        ? activeSessions.find((candidate) => typeof candidate.id === "string" && candidate.id === taskId)
        : activeSessions[index];
    const rawAsSession = rawTask && typeof rawTask === "object" ? (rawTask as unknown as ObservedSessionSummary) : undefined;
    const descriptor: Pick<ObservedSessionSummary, "createdAt" | "updatedAt" | "status"> | null =
      matchedSession ?? rawAsSession ?? null;

    let weight: TaskWeight;
    if (typeof rawTask === "string") {
      weight = getRunningTaskWeight(rawTask);
    } else if (rawTask && typeof rawTask === "object") {
      const objectTask = rawTask as ElasticRunningTask;
      const explicit =
        (objectTask.weight !== undefined && objectTask.weight !== null) ||
        (objectTask.taskWeight !== undefined && objectTask.taskWeight !== null) ||
        (objectTask.labels !== undefined && objectTask.labels !== null);
      if (!explicit && matchedSession && (matchedSession.weight !== undefined || matchedSession.taskWeight !== undefined || matchedSession.labels !== undefined)) {
        weight = getRunningTaskWeight(matchedSession as ElasticRunningTask);
      } else {
        weight = getRunningTaskWeight(objectTask);
      }
    } else if (matchedSession) {
      weight = getRunningTaskWeight(matchedSession as ElasticRunningTask);
    } else {
      weight = "heavy";
    }

    const sessionId =
      taskId ??
      (matchedSession && typeof matchedSession.id === "string" && matchedSession.id.length > 0 ? matchedSession.id : null);
    const status = descriptor && typeof descriptor.status === "string" ? descriptor.status.trim().toLowerCase() : "";
    let progressWeight = 1;
    let servedMs = 0;
    if (status.length > 0 && status !== "running" && status !== "initializing" && status !== "idle") {
      // Unknown/non-active status cannot prove steady state: keep the conservative startup buffer.
      progressWeight = 1;
      servedMs = 0;
    } else {
      let entry: ObservedSessionMemoryEntry | undefined;
      if (sessionId !== null) {
        if (memoryEntries !== undefined) {
          entry = memoryEntries[sessionId];
        } else if (fullMemory) {
          entry = fullMemory.hosts?.[serverId]?.[sessionId] ?? fullMemory.hosts?.["__single_host__"]?.[sessionId];
        }
      }
      let remainingMs: number;
      if (entry) {
        const fromMemory = remainingEntryWarmupMs(entry, now, hasMonotonic, monotonicNow);
        remainingMs = fromMemory !== null ? fromMemory : remainingTimestampWarmupMs(descriptor, now, entry);
      } else {
        remainingMs = remainingTimestampWarmupMs(descriptor, now, undefined);
      }
      progressWeight = clamp01(remainingMs / HOST_WARMUP_MS);
      servedMs = HOST_WARMUP_MS - remainingMs;
    }
    if (progressWeight > 0) {
      contributions.push({
        id: sessionId ?? "",
        weight,
        servedMs,
        memMB: TASK_MEMORY_BUFFER_MB[weight] * progressWeight,
        cpuCores: TASK_CPU_CORES_BUFFER[weight] * progressWeight,
      });
    }
  }
  // R178 r5 REV178-01-BIT: IEEE-754 addition is not associative, so normalize accumulation order
  // by the canonical key (id, weight, servedMs) before the single sequential sum. The returned
  // bit pattern is then invariant under every permutation of host.running / host.sessions.
  contributions.sort((left, right) =>
    compareOrdinalText(left.id, right.id) ||
    compareOrdinalText(left.weight, right.weight) ||
    left.servedMs - right.servedMs,
  );
  let memMB = 0;
  let cpuCores = 0;
  for (const contribution of contributions) {
    memMB += contribution.memMB;
    cpuCores += contribution.cpuCores;
  }
  return { memMB, cpuCores };
}

/** Weighted virtual memory (MB) of active observed sessions inside the linear warmup window. */
export function computeRunningBufferMB(
  host: RunningBufferHostInput,
  context?: RunningBufferContext | number | null,
): number {
  return computeRunningVirtualBuffers(host, context).memMB;
}

/** Weighted virtual CPU cores of active observed sessions inside the linear warmup window. */
export function computeRunningBufferCores(
  host: RunningBufferHostInput,
  context?: RunningBufferContext | number | null,
): number {
  return computeRunningVirtualBuffers(host, context).cpuCores;
}

/* -------------------------------------------------------------------------------------------- */
/* Observation-derived feedback and pacing (the only truth for backoff/pacing)                    */
/* -------------------------------------------------------------------------------------------- */

export function parseObservedTimestamp(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function normalizeObservedStatus(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Central rule for classifying an observed session error message into a stable, secret-free
 * rate-limit reason. Messages mentioning 429/quota/rate-limit/too-many-requests are grouped as
 * "429"; any other non-empty error is sanitized and length-capped.
 */
export function classifyObservedErrorReason(lastError: unknown): string {
  if (typeof lastError !== "string" || lastError.trim().length === 0) return "启动失败";
  const lower = lastError.toLowerCase();
  if (/429|quota|rate[\s_-]*limit|too[\s_-]*many[\s_-]*requests|resource[_ ]exhausted/.test(lower)) return "429";
  let safe = "";
  try {
    safe = sanitizeErrorText(lastError);
  } catch {
    safe = "";
  }
  safe = safe.replace(/[\r\n\t]+/g, " ").trim();
  if (safe.length === 0) return "启动失败";
  return Array.from(safe).slice(0, 24).join("");
}

function healthyObservedFeedback(): ObservedHostFeedback {
  return { consecutiveDegradations: 0, backoffMs: 0, backoffUntil: null, reason: null, phase: "healthy", halfOpen: false, probeInFlight: false, lastFailureAt: null, lastOutcome: "healthy" };
}

/* -------------------------------------------------------------------------------------------- */
/* Central cross-host clock comparison (r3 R2-01): every call site goes through here             */
/* -------------------------------------------------------------------------------------------- */

export interface ResolvedObservedSessionClock {
  rawCreatedAt: number | null;
  rawUpdatedAt: number | null;
  /** Clamped effective creation time on the controller's local clock. */
  effectiveCreatedAt: number | null;
  effectiveUpdatedAt: number | null;
  /** Error failure time: effective updatedAt when >= creation, otherwise effective createdAt. */
  failureAt: number | null;
  createdFutureClamped: boolean;
  updatedFutureClamped: boolean;
  firstObservedAt: number | null;
}

/**
 * The ONE timestamp comparison/clamping utility for observed sessions.
 *
 * - rawCreated > now+tolerance: treated as "just created". If a local first-observation anchor
 *   exists (reservation claimedAt or first local sighting) the effective creation is that anchor;
 *   otherwise it is local now. Never dropped, never trusted as future history.
 * - rawCreated slightly in the future (<= tolerance): clamped to local now.
 * - rawCreated in the past: kept as-is; pacing later applies max(effectiveCreated, firstObserved).
 * - updatedAt future beyond local now: clamped to local now; error failureAt=local now.
 */
export function resolveObservedSessionClock(session: Pick<ObservedSessionSummary, "createdAt" | "updatedAt"> | null | undefined, now: number, firstObservedAt?: number | null): ResolvedObservedSessionClock {
  if (!session || !Number.isFinite(now)) {
    return { rawCreatedAt: null, rawUpdatedAt: null, effectiveCreatedAt: null, effectiveUpdatedAt: null, failureAt: null, createdFutureClamped: false, updatedFutureClamped: false, firstObservedAt: null };
  }
  const tolerance = HOST_TELEMETRY_TIMING.maxFutureSkewMs;
  const rawCreatedAt = parseObservedTimestamp(session.createdAt);
  const rawUpdatedAt = parseObservedTimestamp(session.updatedAt);
  const anchor = typeof firstObservedAt === "number" && Number.isFinite(firstObservedAt) && firstObservedAt >= 0 ? firstObservedAt : null;
  let effectiveCreatedAt: number | null = null;
  let createdFutureClamped = false;
  if (rawCreatedAt !== null) {
    if (rawCreatedAt > now + tolerance) {
      effectiveCreatedAt = anchor !== null ? anchor : now;
      createdFutureClamped = true;
    } else if (rawCreatedAt > now) {
      effectiveCreatedAt = now;
      createdFutureClamped = true;
    } else {
      effectiveCreatedAt = rawCreatedAt;
    }
  }
  let effectiveUpdatedAt: number | null = null;
  let updatedFutureClamped = false;
  if (rawUpdatedAt !== null) {
    if (rawUpdatedAt > now) {
      effectiveUpdatedAt = now;
      updatedFutureClamped = true;
    } else {
      effectiveUpdatedAt = rawUpdatedAt;
    }
  }
  let failureAt: number | null = null;
  if (effectiveCreatedAt !== null) {
    failureAt = effectiveUpdatedAt !== null && effectiveUpdatedAt >= effectiveCreatedAt ? effectiveUpdatedAt : effectiveCreatedAt;
  }
  return { rawCreatedAt, rawUpdatedAt, effectiveCreatedAt, effectiveUpdatedAt, failureAt, createdFutureClamped, updatedFutureClamped, firstObservedAt: anchor };
}

/* -------------------------------------------------------------------------------------------- */
/* Bounded local observation memory (explicit pure input to the fold)                            */
/* -------------------------------------------------------------------------------------------- */

export function createHostObservationMemory(): HostObservationMemory {
  return { hosts: {} };
}

export function cloneHostObservationMemory(memory: HostObservationMemory | null | undefined): HostObservationMemory {
  const hosts: Record<string, Record<string, ObservedSessionMemoryEntry>> = {};
  if (!memory || typeof memory !== "object" || !memory.hosts || typeof memory.hosts !== "object") return { hosts };
  for (const [serverId, entries] of Object.entries(memory.hosts)) {
    if (!entries || typeof entries !== "object") continue;
    const copy: Record<string, ObservedSessionMemoryEntry> = {};
    for (const [id, entry] of Object.entries(entries)) {
      if (!entry || typeof entry !== "object") continue;
      if (!Number.isFinite(entry.firstObservedAt) || !Number.isFinite(entry.lastSeenAt)) continue;
      copy[id] = { ...entry };
    }
    if (Object.keys(copy).length > 0) hosts[serverId] = copy;
  }
  const cloned: HostObservationMemory = { hosts };
  if (memory.hostRecoveries && typeof memory.hostRecoveries === "object") {
    const recoveries: Record<string, HostRecoveryWatermark> = {};
    for (const [serverId, watermark] of Object.entries(memory.hostRecoveries)) {
      if (!watermark || typeof watermark !== "object") continue;
      if (!Number.isFinite(watermark.recoveredAt) || !Number.isFinite(watermark.clearedFailureFloorAt)) continue;
      recoveries[serverId] = { recoveredAt: watermark.recoveredAt, clearedFailureFloorAt: watermark.clearedFailureFloorAt };
    }
    if (Object.keys(recoveries).length > 0) cloned.hostRecoveries = recoveries;
  }
  if (memory.hostEpochs && typeof memory.hostEpochs === "object") {
    const epochs: Record<string, HostEpochState> = {};
    for (const [serverId, state] of Object.entries(memory.hostEpochs)) {
      if (!state || typeof state !== "object") continue;
      if (!Number.isFinite(state.nextEpoch) || !Number.isFinite(state.clearedFailureEpoch)) continue;
      epochs[serverId] = { nextEpoch: state.nextEpoch, clearedFailureEpoch: state.clearedFailureEpoch, initialized: state.initialized === true };
    }
    if (Object.keys(epochs).length > 0) cloned.hostEpochs = epochs;
  }
  return cloned;
}

function memoryEntryFor(memory: HostObservationMemory | null | undefined, serverId: string, id: string): ObservedSessionMemoryEntry | undefined {
  return memory?.hosts?.[serverId]?.[id];
}

function isActivePacingStatus(status: string): boolean {
  return status === "running" || status === "initializing" || status === "idle";
}

function compareOrdinalText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * R178 r5 REV178-01-R4 — raw target timestamp tie-break. Positive clock skew can clamp two
 * genuinely ordered sessions onto the same effectiveCreatedAt; the original parsed target time
 * still preserves their within-host landing order. Invalid timestamps sort after valid ones.
 */
function compareRawCreatedAt(left: number | null | undefined, right: number | null | undefined): number {
  const leftValid = typeof left === "number" && Number.isFinite(left);
  const rightValid = typeof right === "number" && Number.isFinite(right);
  if (leftValid && rightValid) return left === right ? 0 : (left as number) - (right as number);
  if (leftValid !== rightValid) return leftValid ? -1 : 1;
  return 0;
}

/**
 * R178 r4/r5 REV178-01/R4 — deterministic chronological candidate order for 1-to-1 reconciliation.
 * `agents.list` commonly returns newest-updated first, so scanning the raw array let an earlier
 * reservation steal the newest session and even leave a later reservation unretired. We reuse
 * orderedObservedSessions for effective-clock clamping and then impose the pure chronological
 * order: effective createdAt ascending (clock-safe aging boundary), then raw target createdAt
 * ascending for equal clamped instants (positive skew preserves real landing order), then id
 * ascending. Observation-memory eventEpoch reflects first-seen scan order and is ignored.
 * Sessions omitted by that feedback helper (temporal-less legacy mocks) are appended in
 * deterministic effective-time/raw-time/id order so old knownSessionIds behavior stays intact.
 */
function orderedSessionsForReservationMatching(
  sessions: readonly ObservedSessionSummary[],
  now: number,
  memoryEntries?: Record<string, ObservedSessionMemoryEntry> | null,
): ObservedSessionSummary[] {
  const chrono = orderedObservedSessions(sessions, now, memoryEntries ?? undefined);
  chrono.sort((left, right) =>
    left.createdAt - right.createdAt ||
    compareRawCreatedAt(left.clock.rawCreatedAt, right.clock.rawCreatedAt) ||
    compareOrdinalText(left.id, right.id),
  );
  const ordered: ObservedSessionSummary[] = chrono.map((entry) => entry.session);
  const seen = new Set<string>();
  for (const entry of chrono) seen.add(entry.id);
  const fallback: Array<{ session: ObservedSessionSummary; id: string; key: number; rawCreatedAt: number | null }> = [];
  for (const session of sessions) {
    if (!session || typeof session !== "object") continue;
    const id = typeof session.id === "string" && session.id.length > 0 ? session.id : null;
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    const clock = resolveObservedSessionClock(session, now, memoryEntries?.[id]?.firstObservedAt ?? null);
    fallback.push({ session, id, key: clock.effectiveCreatedAt ?? Number.POSITIVE_INFINITY, rawCreatedAt: clock.rawCreatedAt });
  }
  fallback.sort((left, right) =>
    (left.key === right.key ? 0 : left.key < right.key ? -1 : 1) ||
    compareRawCreatedAt(left.rawCreatedAt, right.rawCreatedAt) ||
    compareOrdinalText(left.id, right.id),
  );
  for (const entry of fallback) ordered.push(entry.session);
  return ordered;
}

/**
 * R178 Part 3/r4 — strict 1-to-1 matching core: the earliest claimed reservation gets the first
 * eligible observed session id in deterministic chronological order that is not already consumed
 * by another reservation. One session can therefore retire at most one reservation; the remaining
 * reservations stay fully charged. Result is invariant under any permutation of host.sessions.
 */
function matchedUnconsumedSessionId(
  reservation: HostDispatchReservation,
  sessions: readonly ObservedSessionSummary[],
  now: number,
  consumed: ReadonlySet<string>,
  memoryEntries?: Record<string, ObservedSessionMemoryEntry> | null,
): string | null {
  const known = Array.isArray(reservation.knownSessionIds) ? new Set(reservation.knownSessionIds) : null;
  const skew = OBSERVED_DISPATCH_CLOCK_SKEW_MS;
  for (const session of orderedSessionsForReservationMatching(sessions, now, memoryEntries)) {
    if (!session || typeof session !== "object") continue;
    const id = typeof session.id === "string" && session.id.length > 0 ? session.id : null;
    if (id === null) continue;
    if (consumed.has(id)) continue; // already matched to another claim or an earlier reservation
    if (known) {
      if (known.has(id)) continue;
      return id; // a previously unseen id appeared after the claim: observed regardless of target clock
    }
    const clock = resolveObservedSessionClock(session, now, reservation.claimedAt);
    if (clock.effectiveCreatedAt !== null && clock.effectiveCreatedAt >= reservation.claimedAt - skew) return id;
  }
  return null;
}

/**
 * Pure transition of the bounded local observation memory. The service persists the returned
 * value; inputs are never mutated. Records first local observation anchors, running/idle stable
 * entry time, and slow-start facts; anchors converted reservations at claimedAt; TTL-expires and
 * caps entries per host and total hosts using HOST_OBSERVATION_MEMORY_LIMITS. r5 R4-01: also
 * advances the per-host half-open recovery watermark (hostRecoveries) purely from a fold-core
 * check over the updated entries; watermarks are retained while their host is retained and are
 * evicted together with the maxHosts cap, so settled debts never resurrect after the witness goes.
 * r6 R5-01/R5-02: allocates the monotonic per-host causal epochs (seenEpoch/failureEpoch), anchors
 * hot new errors at their local observation time (errorObservedAt), and advances
 * hostEpochs.clearedFailureEpoch ONLY when a fold truly triggers failures>0 -> reset(); the compat
 * hostRecoveries record is refreshed only when the cleared epoch actually increases.
 */
export function advanceObservationMemory(
  memory: HostObservationMemory | null | undefined,
  hosts: readonly Pick<ElasticHostInput, "serverId" | "sessions">[],
  now: number,
  reservations?: readonly HostDispatchReservation[] | null,
  monotonicNow?: number | null,
): HostObservationMemory {
  if (!Number.isFinite(now)) return cloneHostObservationMemory(memory);
  const hasMono = typeof monotonicNow === "number" && Number.isFinite(monotonicNow);
  const limits = HOST_OBSERVATION_MEMORY_LIMITS;
  const next = cloneHostObservationMemory(memory);
  for (const [serverId, entries] of Object.entries(next.hosts)) {
    for (const [id, entry] of Object.entries(entries)) {
      const entryAgeMs =
        hasMono && typeof entry.lastMonotonicAt === "number" && Number.isFinite(entry.lastMonotonicAt)
          ? monotonicNow - entry.lastMonotonicAt
          : now - entry.lastSeenAt;
      if (entryAgeMs > limits.ttlMs) delete entries[id];
    }
    if (Object.keys(entries).length === 0) delete next.hosts[serverId];
  }
  const hostInputs = Array.isArray(hosts) ? hosts : [];
  const newlyCreatedIdsByHost = new Map<string, Set<string>>();
  for (const host of hostInputs) {
    if (!host || typeof host.serverId !== "string" || host.serverId.length === 0) continue;
    const sessions = Array.isArray(host.sessions) ? host.sessions : [];
    const entries = next.hosts[host.serverId] ?? {};
    let newlyCreated = newlyCreatedIdsByHost.get(host.serverId);
    if (!newlyCreated) {
      newlyCreated = new Set<string>();
      newlyCreatedIdsByHost.set(host.serverId, newlyCreated);
    }
    // r6: per-host monotonic integer causal state (independent of wall clock / target clocks).
    const prevEpochState = next.hostEpochs?.[host.serverId];
    let hostNextEpoch = prevEpochState?.nextEpoch ?? 0;
    const hostInitialized = prevEpochState?.initialized === true;
    const hostClearedEpoch = prevEpochState?.clearedFailureEpoch ?? 0;
    for (const session of sessions) {
      if (!session || typeof session !== "object") continue;
      const id = typeof session.id === "string" && session.id.length > 0 ? session.id : null;
      if (id === null) continue;
      const status = normalizeObservedStatus(session.status);
      const prev = entries[id];
      const clock = resolveObservedSessionClock(session, now, prev?.firstObservedAt ?? null);
      if (clock.rawCreatedAt === null) continue; // temporal-less legacy mocks never create fake anchors
      let entry: ObservedSessionMemoryEntry;
      if (prev) {
        // O3-01 (r4): controller clock rollback must never move lastSeenAt backwards.
        entry = { ...prev, lastSeenAt: Math.max(prev.lastSeenAt, now), status: status || prev.status };
        // r8 R7-01: monotonic warmup pacing progress; rollback freezes progress and re-anchors wall clock.
        const prevWallClock = typeof prev.lastWallClockAt === "number" && Number.isFinite(prev.lastWallClockAt) ? prev.lastWallClockAt : prev.lastSeenAt;
        const prevPacingServed =
          typeof prev.pacingServedMs === "number" && Number.isFinite(prev.pacingServedMs)
            ? Math.min(HOST_WARMUP_MS, Math.max(0, prev.pacingServedMs))
            : Math.min(HOST_WARMUP_MS, Math.max(0, prevWallClock - prev.firstObservedAt));
        const pacingDelta =
          hasMono && typeof prev.lastMonotonicAt === "number" && Number.isFinite(prev.lastMonotonicAt)
            ? Math.max(0, monotonicNow - prev.lastMonotonicAt)
            : now > prevWallClock
              ? now - prevWallClock
              : 0;
        entry.pacingServedMs = Math.min(HOST_WARMUP_MS, prevPacingServed + pacingDelta);
        entry.lastWallClockAt = now;
        entry.lastMonotonicAt = hasMono ? monotonicNow : (prev.lastMonotonicAt ?? null);
        // Normalize legacy entries that predate the r6/r7 epoch fields.
        if (typeof entry.seenEpoch !== "number" || !Number.isFinite(entry.seenEpoch)) entry.seenEpoch = ++hostNextEpoch;
        if (entry.failureEpoch === undefined) entry.failureEpoch = null;
        if (entry.slowStartEpoch === undefined) entry.slowStartEpoch = entry.slowStartAt !== null ? entry.failureEpoch : null;
        if (entry.errorEpoch === undefined) entry.errorEpoch = prev.status === "error" ? entry.failureEpoch : null;
        if (entry.errorObservedAt === undefined) entry.errorObservedAt = null;
        if (status && status !== prev.status) {
          entry.statusSince = now;
          entry.stableSince = status === "running" || status === "idle" ? now : null;
        } else if (status === "running" || status === "idle") {
          entry.stableSince = prev.stableSince ?? now;
        } else {
          entry.stableSince = null;
        }
        // r6/r7 W1: a new error transition allocates an independent errorEpoch (never overwriting
        // slowStartEpoch) and fixes/refreshes errorObservedAt = now on hot hosts.
        if (status === "error" && prev.status !== "error") {
          const epoch = ++hostNextEpoch;
          entry.errorEpoch = epoch;
          entry.failureEpoch = epoch;
          if (hostInitialized) entry.errorObservedAt = now;
        } else if (status === "error" && entry.errorEpoch === null) {
          const epoch = ++hostNextEpoch;
          entry.errorEpoch = epoch;
          entry.failureEpoch = epoch;
        }
      } else {
        newlyCreated.add(id);
        const seenEpoch = ++hostNextEpoch;
        // r9 R8-01: only on cold start (!hostInitialized) do pre-existing historical sessions
        // (>= 20s old, not future-clamped) start at HOST_WARMUP_MS to avoid false restart locks;
        // on any hot host a newly appearing session always starts at 0 and serves the full 20s.
        const historicalOnFirstSight =
          !hostInitialized &&
          clock.effectiveCreatedAt !== null &&
          !clock.createdFutureClamped &&
          now - clock.effectiveCreatedAt >= HOST_WARMUP_MS;
        entry = {
          firstObservedAt: now,
          firstSeenLocalAt: now,
          lastSeenAt: now,
          status,
          statusSince: now,
          stableSince: status === "running" || status === "idle" ? now : null,
          slowStartAt: null,
          slowStartLastObservedAt: null,
          slowStartDurationMs: null,
          seenEpoch,
          failureEpoch: null,
          slowStartEpoch: null,
          errorEpoch: null,
          errorObservedAt: null,
          pacingServedMs: historicalOnFirstSight ? HOST_WARMUP_MS : 0,
          lastWallClockAt: now,
          lastMonotonicAt: hasMono ? monotonicNow : null,
        };
        if (status === "error") {
          const epoch = ++hostNextEpoch;
          entry.errorEpoch = epoch;
          entry.failureEpoch = epoch;
          // Cold-start historical errors already lying in the list keep the clamped target
          // timestamp (errorObservedAt=null); never freshly punish a 3h-old error from now.
          if (hostInitialized) entry.errorObservedAt = now;
        }
      }
      if (status === "initializing" && clock.effectiveCreatedAt !== null) {
        const ageMs = now - clock.effectiveCreatedAt;
        if (ageMs > HOST_STARTUP_SLOW_THRESHOLD_MS) {
          const firstSlowDetection = prev?.slowStartAt === null || prev?.slowStartAt === undefined;
          entry.slowStartAt = prev?.slowStartAt ?? now;
          // O3-01 (r4): even under controller clock rollback the last slow observation stays
          // monotonic non-decreasing, so the derived backoff deadline can never shrink.
          entry.slowStartLastObservedAt =
            prev?.slowStartLastObservedAt !== null && prev?.slowStartLastObservedAt !== undefined
              ? Math.max(prev.slowStartLastObservedAt, now)
              : now;
          entry.slowStartDurationMs = Math.max(prev?.slowStartDurationMs ?? 0, ageMs);
          // r6/r7 W1: first slow detection allocates an independent slowStartEpoch; ongoing slow
          // start, slow->running, and later errors never overwrite it.
          if (firstSlowDetection) {
            const epoch = ++hostNextEpoch;
            entry.slowStartEpoch = epoch;
            entry.failureEpoch = epoch;
          }
        }
      }
      entries[id] = entry;
    }
    next.hosts[host.serverId] = entries;
    const epochMap = next.hostEpochs ?? {};
    epochMap[host.serverId] = { nextEpoch: hostNextEpoch, clearedFailureEpoch: hostClearedEpoch, initialized: true };
    next.hostEpochs = epochMap;
  }
  // Reservation -> observed conversion: strict 1-to-1 in claimedAt order, keeping claimedAt as anchor.
  const reservationList = Array.isArray(reservations) ? reservations : [];
  const orderedReservations = reservationList
    .map((reservation, index) => ({ reservation, index }))
    .filter(({ reservation }) =>
      Boolean(reservation) &&
      typeof reservation === "object" &&
      typeof reservation.serverId === "string" &&
      typeof reservation.claimedAt === "number" &&
      Number.isFinite(reservation.claimedAt) &&
      typeof reservation.expiresAt === "number" &&
      Number.isFinite(reservation.expiresAt) &&
      !isReservationExpired(reservation, now, monotonicNow),
    )
    .sort((left, right) => left.reservation.claimedAt - right.reservation.claimedAt || left.index - right.index);
  const consumedByHost = new Map<string, Set<string>>();
  for (const [serverId, entries] of Object.entries(next.hosts)) {
    const consumed = new Set<string>();
    for (const [sessionId, existingEntry] of Object.entries(entries)) {
      if (existingEntry?.reservationId !== undefined) consumed.add(sessionId);
    }
    consumedByHost.set(serverId, consumed);
  }
  for (const { reservation } of orderedReservations) {
    const host = hostInputs.find((candidate) => candidate?.serverId === reservation.serverId);
    if (!host || !Array.isArray(host.sessions)) continue;
    const entries = next.hosts[reservation.serverId];
    if (!entries) continue;
    let consumed = consumedByHost.get(reservation.serverId);
    if (!consumed) {
      consumed = new Set<string>();
      consumedByHost.set(reservation.serverId, consumed);
    }
    if (reservation.id !== undefined && Object.values(entries).some((existingEntry) => existingEntry?.reservationId === reservation.id)) {
      continue; // this reservation already retired against its one observed session
    }
    const id = matchedUnconsumedSessionId(reservation, host.sessions, now, consumed, entries);
    if (id === null) continue;
    const entry = entries[id];
    if (!entry) continue;
    consumed.add(id);
    // The reservation's local claimedAt is authoritative for this newly observed session.
    entry.firstObservedAt = reservation.claimedAt;
    if (reservation.id !== undefined) entry.reservationId = reservation.id;
    const wasNewlyCreated = newlyCreatedIdsByHost.get(reservation.serverId)?.has(id) === true;
    if (hasMono && typeof reservation.claimedMonotonicAt === "number" && Number.isFinite(reservation.claimedMonotonicAt)) {
      const baseServed = wasNewlyCreated ? 0 : (entry.pacingServedMs ?? 0);
      entry.pacingServedMs = Math.min(HOST_WARMUP_MS, Math.max(baseServed, Math.max(0, monotonicNow - reservation.claimedMonotonicAt)));
    } else if (now >= reservation.claimedAt) {
      const baseServed = wasNewlyCreated ? 0 : (entry.pacingServedMs ?? 0);
      entry.pacingServedMs = Math.min(HOST_WARMUP_MS, Math.max(baseServed, now - reservation.claimedAt));
    } else if (wasNewlyCreated) {
      // Rollback between claim and first observation: keep non-negative progress (0) and re-anchor.
      entry.pacingServedMs = 0;
    }
    entry.lastWallClockAt = now;
    if (hasMono) entry.lastMonotonicAt = monotonicNow;
  }
  // r6 R5-01/R5-02: causal recovery watermark. For every serverId in this call's inputs, re-run
  // the fold core against the UPDATED entries (incl. reservation anchors) with the host's
  // persisted clearedFailureEpoch. ONLY a real failures>0 -> reset() advances the epoch watermark;
  // the compat wall-clock hostRecoveries record is refreshed only when the cleared epoch truly
  // increases (an old witness on ordinary failures===0 scans never pushes recoveredAt again).
  const inputServerIds = Array.from(new Set(hostInputs.filter((host) => host && typeof host.serverId === "string" && host.serverId.length > 0).map((host) => host.serverId)));
  if (inputServerIds.length > 0) {
    const recoveries = next.hostRecoveries ?? {};
    const epochMap = next.hostEpochs ?? {};
    for (const serverId of inputServerIds) {
      const host = hostInputs.find((candidate) => candidate?.serverId === serverId);
      const sessions = host && Array.isArray(host.sessions) ? host.sessions : [];
      const prevRecovery = recoveries[serverId];
      const epochState = epochMap[serverId] ?? { nextEpoch: 0, clearedFailureEpoch: 0, initialized: true };
      const prevCleared = epochState.clearedFailureEpoch;
      const { clearedFailureFloorAt, clearedFailureEpoch } = deriveObservedHostFeedbackCore(sessions, now, next.hosts[serverId] ?? {}, prevCleared);
      if (clearedFailureEpoch !== null && clearedFailureEpoch > prevCleared) {
        epochMap[serverId] = { ...epochState, clearedFailureEpoch: clearedFailureEpoch };
        recoveries[serverId] = {
          recoveredAt: now,
          clearedFailureFloorAt: Math.max(prevRecovery?.clearedFailureFloorAt ?? Number.NEGATIVE_INFINITY, clearedFailureFloorAt ?? Number.NEGATIVE_INFINITY),
        };
      } else if (prevRecovery) {
        recoveries[serverId] = { ...prevRecovery };
      }
    }
    if (Object.keys(recoveries).length > 0) next.hostRecoveries = recoveries;
    if (Object.keys(epochMap).length > 0) next.hostEpochs = epochMap;
  }
  // Bounds: per-host entry caps, then global host cap over hosts, recovery watermarks and epochs.
  for (const [serverId, entries] of Object.entries(next.hosts)) {
    const ids = Object.keys(entries);
    if (ids.length > limits.maxEntriesPerHost) {
      ids.sort((left, right) => entries[right].lastSeenAt - entries[left].lastSeenAt || entries[right].firstSeenLocalAt - entries[left].firstSeenLocalAt);
      for (const id of ids.slice(limits.maxEntriesPerHost)) delete entries[id];
    }
    if (Object.keys(entries).length === 0) delete next.hosts[serverId];
  }
  const recoveryMap = next.hostRecoveries ?? {};
  const epochMap = next.hostEpochs ?? {};
  const hostIds = Array.from(new Set([...Object.keys(next.hosts), ...Object.keys(recoveryMap), ...Object.keys(epochMap)]));
  if (hostIds.length > limits.maxHosts) {
    const lastSeen = (serverId: string): number => {
      const entries = next.hosts[serverId];
      const fromEntries = entries && Object.keys(entries).length > 0 ? Math.max(...Object.values(entries).map((entry) => entry.lastSeenAt)) : Number.NEGATIVE_INFINITY;
      const watermark = recoveryMap[serverId];
      return Math.max(fromEntries, watermark ? watermark.recoveredAt : Number.NEGATIVE_INFINITY);
    };
    hostIds.sort((left, right) => lastSeen(right) - lastSeen(left));
    for (const serverId of hostIds.slice(limits.maxHosts)) {
      delete next.hosts[serverId];
      delete recoveryMap[serverId];
      delete epochMap[serverId];
    }
  }
  if (next.hostRecoveries && Object.keys(next.hostRecoveries).length === 0) delete next.hostRecoveries;
  if (next.hostEpochs && Object.keys(next.hostEpochs).length === 0) delete next.hostEpochs;
  return next;
}

/**
 * Observed sessions in deterministic chronological order. Every timestamp comparison is done by
 * resolveObservedSessionClock; far-future target clocks are clamped to anchor/local now and are
 * never silently dropped. r6/r7 W1: in memory mode the causal eventEpoch uses the status-specific
 * epoch (error => errorEpoch ?? seenEpoch; non-error => unconsumed slowStartEpoch ?? seenEpoch,
 * falling back to seenEpoch when slowStartEpoch <= clearedFailureEpoch), so a lagging target
 * createdAt can never place a brand-new failure before an older recovery witness; equal/absent
 * epochs fall back to the original createdAt + id tie-break (stateless calls are 100% unchanged).
 */
export function orderedObservedSessions(
  sessions: readonly ObservedSessionSummary[] | null | undefined,
  now: number,
  memoryEntries?: Record<string, ObservedSessionMemoryEntry> | null,
  clearedFailureEpoch = 0,
): Array<{
  session: ObservedSessionSummary;
  id: string;
  status: string;
  createdAt: number;
  updatedAt: number | null;
  failureAt: number;
  firstSeenAt: number;
  stableSince: number;
  eventEpoch: number | null;
  clock: ResolvedObservedSessionClock;
}> {
  if (!Array.isArray(sessions) || !Number.isFinite(now)) return [];
  const out: Array<{
    session: ObservedSessionSummary;
    id: string;
    status: string;
    createdAt: number;
    updatedAt: number | null;
    failureAt: number;
    firstSeenAt: number;
    stableSince: number;
    eventEpoch: number | null;
    clock: ResolvedObservedSessionClock;
  }> = [];
  for (const session of sessions) {
    if (!session || typeof session !== "object") continue;
    const status = normalizeObservedStatus(session.status);
    if (status.length === 0) continue;
    const id = typeof session.id === "string" && session.id.length > 0 ? session.id : null;
    const entry = id !== null ? memoryEntries?.[id] : undefined;
    const clock = resolveObservedSessionClock(session, now, entry?.firstObservedAt ?? null);
    if (clock.effectiveCreatedAt === null) continue;
    const createdAt = clock.effectiveCreatedAt;
    const effectiveId = id ?? `session-${createdAt}`;
    const firstSeenAt = entry?.firstSeenLocalAt ?? createdAt;
    const stableSince = entry?.stableSince ?? createdAt;
    let eventEpoch: number | null = null;
    if (entry) {
      if (status === "error") {
        const errEpoch = entry.errorEpoch !== undefined ? entry.errorEpoch : entry.failureEpoch;
        eventEpoch = errEpoch ?? entry.seenEpoch ?? null;
      } else {
        const slowEpoch = entry.slowStartEpoch !== undefined ? entry.slowStartEpoch : (entry.slowStartAt !== null ? entry.failureEpoch : null);
        const slowConsumed = slowEpoch !== null && clearedFailureEpoch > 0 && slowEpoch <= clearedFailureEpoch;
        eventEpoch = slowConsumed ? (entry.seenEpoch ?? null) : (slowEpoch ?? entry.seenEpoch ?? null);
      }
    }
    out.push({
      session,
      id: effectiveId,
      status,
      createdAt,
      updatedAt: clock.effectiveUpdatedAt,
      failureAt: clock.failureAt ?? createdAt,
      firstSeenAt,
      stableSince,
      eventEpoch,
      clock,
    });
  }
  out.sort((left, right) => {
    if (left.eventEpoch !== null && right.eventEpoch !== null && left.eventEpoch !== right.eventEpoch) {
      return left.eventEpoch - right.eventEpoch;
    }
    return left.createdAt - right.createdAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  });
  return out;
}

/**
 * Pure observation fold with r3 semantics:
 *  - failures only accumulate count/latestFailureAt=max/latestReason; the deadline is computed
 *    ONCE at the end from the total count schedule, so an out-of-order updatedAt can never move
 *    the deadline backwards;
 *  - recorded slow-start facts from the explicit local memory ALWAYS contribute one degradation
 *    at their last observation time (r4 R3-01: no 45s truncation), even after running/idle and no
 *    matter how much time passed; the full aggregate 45/90/180/300s schedule is served, then
 *    half_open admits one brand-new probe and only a new healthy probe stable for the central
 *    window resets to healthy; a formerly-slow session never reaches the probe/recovery branch;
 *  - half-open occupancy is based on a previously unseen id (actual local firstSeenAt >=
 *    backoffUntil) being unstable: not yet running/idle, or stable for < central stable window;
 *  - errors with future target timestamps are clamped by resolveObservedSessionClock to failure
 *    at local now; they are never ignored;
 *  - r6/r7 R5-01/R5-02/R6-01/W1: settled old slow/error events are consumed ONLY by pure integer
 *    epoch tests (slowStartEpoch <= clearedFailureEpoch / errorEpoch <= clearedFailureEpoch);
 *    memory-mode folds order by status-specific eventEpoch; reset() requires a never-slow witness
 *    whose seenEpoch is strictly greater than every active failure epoch, and reports the cleared
 *    epoch so advanceObservationMemory can persist it symmetrically; hot new errors use their
 *    fixed errorObservedAt directly as the sole failure start (falling back to failureAt only for
 *    cold-start/stateless errors where errorObservedAt is null), preventing rollback sliding.
 */
interface ObservedFoldResult {
  feedback: ObservedHostFeedback;
  /** Highest failure timestamp cleared by a half-open recovery reset() in this fold (null if none). */
  clearedFailureFloorAt: number | null;
  /** Causal epoch watermark actually cleared by a real failures>0 -> reset() (null if none). */
  clearedFailureEpoch: number | null;
}

function deriveObservedHostFeedbackCore(
  sessions: readonly ObservedSessionSummary[] | null | undefined,
  now: number,
  entries?: Record<string, ObservedSessionMemoryEntry> | null,
  clearedFailureEpoch = 0,
): ObservedFoldResult {
  if (!Number.isFinite(now)) return { feedback: healthyObservedFeedback(), clearedFailureFloorAt: null, clearedFailureEpoch: null };
  const memoryMode = entries !== null && entries !== undefined;
  let failures = 0;
  let latestFailureAt: number | null = null;
  let latestReason: string | null = null;
  let probing = false;
  let probeSessionId: string | undefined;
  let lastOutcome: ObservedHostFeedback["lastOutcome"] = "healthy";
  let clearedFailureFloorAt: number | null = null;
  let latestActiveFailureEpoch = 0;
  let nextClearedFailureEpoch: number | null = null;
  const durationFor = (count: number): number => HOST_BACKOFF_SCHEDULE_MS[Math.min(Math.max(1, count), HOST_BACKOFF_SCHEDULE_MS.length) - 1];
  const provisionalUntil = (): number | null => (failures > 0 && latestFailureAt !== null ? latestFailureAt + durationFor(failures) : null);
  const recordFailure = (at: number, reasonText: string, failureEpoch?: number | null): void => {
    if (!Number.isFinite(at)) return;
    failures += 1;
    if (latestFailureAt === null || at > latestFailureAt || (at === latestFailureAt && latestReason === null)) {
      latestFailureAt = at;
      latestReason = reasonText;
    }
    if (typeof failureEpoch === "number" && failureEpoch > latestActiveFailureEpoch) {
      latestActiveFailureEpoch = failureEpoch;
    }
  };
  // r6: the ONLY consumption authority — a pure integer epoch comparison, fully decoupled from
  // wall clocks and target clocks. Rollback/lagging clocks can never mis-consume a new failure.
  const isConsumedByRecovery = (failureEpoch: number | null | undefined): boolean =>
    typeof failureEpoch === "number" && clearedFailureEpoch > 0 && failureEpoch <= clearedFailureEpoch;
  const reset = (): void => {
    if (latestFailureAt !== null) {
      clearedFailureFloorAt = Math.max(clearedFailureFloorAt ?? Number.NEGATIVE_INFINITY, latestFailureAt);
    }
    nextClearedFailureEpoch = Math.max(nextClearedFailureEpoch ?? 0, latestActiveFailureEpoch);
    failures = 0;
    latestFailureAt = null;
    latestReason = null;
    probing = false;
    probeSessionId = undefined;
    latestActiveFailureEpoch = 0;
  };

  for (const observed of orderedObservedSessions(sessions, now, entries, clearedFailureEpoch)) {
    const { session, id, status, createdAt, failureAt, firstSeenAt, stableSince } = observed;
    const entry = entries?.[id];
    if (status === "running" || status === "idle") {
      const slowStartAt = entry?.slowStartAt ?? null;
      const slowObservedAt = entry?.slowStartLastObservedAt ?? slowStartAt;
      if (slowObservedAt !== null && Number.isFinite(slowObservedAt)) {
        const slowEpoch = entry?.slowStartEpoch !== undefined ? entry.slowStartEpoch : (entry?.failureEpoch ?? null);
        // r6/r7 W1: a settled slow debt stays consumed strictly by slowStartEpoch even if the same
        // session later errors and returns to running. Can NEVER serve as a new probe/reset().
        if (isConsumedByRecovery(slowEpoch)) {
          continue;
        }
        // R3-01 (r4): unified state machine — a recorded slow-start fact is unconditionally one
        // failure event at its last local observation time, whether the session is running or
        // idle and no matter how much time has passed. The old 45s truncation let stacked
        // penalties (90s/180s/300s) escape the failure count early and fall into the half-open
        // recovery reset() below, wiping the whole backoff 45s ahead of schedule. A formerly-slow
        // session must NEVER reach that probe/recovery branch.
        const observedSlowMs = entry?.slowStartDurationMs ?? Math.max(0, now - createdAt);
        recordFailure(slowObservedAt, `上次启动${Math.round(observedSlowMs / 1000)}s`, slowEpoch);
        probing = false;
        probeSessionId = undefined;
        lastOutcome = "degraded";
        continue;
      }
      if (failures === 0) {
        probing = false;
        probeSessionId = undefined;
        lastOutcome = "healthy";
        continue;
      }
      const until = provisionalUntil();
      if (until !== null && firstSeenAt >= until) {
        const stableFor = now - stableSince;
        if (stableFor < HOST_OBSERVATION_MEMORY_LIMITS.probeStableWindowMs) {
          // A new id that first appeared after the backoff expiry but has not been stably
          // running/idle for the whole stability window still occupies the single probe slot.
          probing = true;
          probeSessionId = id;
          lastOutcome = "probe_pending";
          continue;
        }
        // r6 R5-01: in memory mode the witness must be causally strictly newer than EVERY active
        // failure; an old witness can never wipe a newer failure (even if its target clock lagged).
        if (!memoryMode || (entry?.seenEpoch ?? 0) > latestActiveFailureEpoch) {
          reset();
          lastOutcome = "recovered";
          continue;
        }
        continue;
      }
      // Success of a task launched before the backoff expiry does not clear an active penalty.
      continue;
    }
    if (status === "error") {
      const errEpoch = entry?.errorEpoch !== undefined ? entry.errorEpoch : (entry?.failureEpoch ?? null);
      // r6/r7 W1: settled old errors stay consumed strictly by errorEpoch.
      if (isConsumedByRecovery(errEpoch)) {
        continue;
      }
      // r7 R6-01: a hot error's fixed local observation anchor errorObservedAt is the sole
      // authoritative failure start so repeated scans after controller clock rollback never slide
      // backoffUntil right; cold-start/stateless calls (errorObservedAt === null) fall back to failureAt.
      const effectiveFailureAt =
        entry?.errorObservedAt !== null && entry?.errorObservedAt !== undefined && Number.isFinite(entry.errorObservedAt)
          ? entry.errorObservedAt
          : failureAt;
      recordFailure(effectiveFailureAt, classifyObservedErrorReason(session.lastError), errEpoch);
      probing = false;
      probeSessionId = undefined;
      lastOutcome = "degraded";
      continue;
    }
    if (status === "initializing") {
      const age = now - createdAt;
      if (age > HOST_STARTUP_SLOW_THRESHOLD_MS) {
        const slowEpoch = entry?.slowStartEpoch !== undefined ? entry.slowStartEpoch : (entry?.failureEpoch ?? null);
        // Ongoing slow start is observed failure at local now; the memory entry records the
        // first detection time and max observed duration for persistence after running.
        recordFailure(now, `上次启动${Math.round(age / 1000)}s`, slowEpoch);
        probing = false;
        probeSessionId = undefined;
        lastOutcome = "degraded";
        continue;
      }
      const until = provisionalUntil();
      if (failures > 0 && until !== null && firstSeenAt >= until) {
        probing = true;
        probeSessionId = id;
        lastOutcome = "probe_pending";
      }
      continue;
    }
    // `closed` or unknown states are neither success nor failure evidence.
  }

  if (failures === 0 || latestFailureAt === null) return { feedback: healthyObservedFeedback(), clearedFailureFloorAt, clearedFailureEpoch: nextClearedFailureEpoch };
  // R2-02: one final computation from total failures and the latest failure timestamp.
  const backoffMs = HOST_BACKOFF_SCHEDULE_MS[Math.min(failures, HOST_BACKOFF_SCHEDULE_MS.length) - 1];
  const backoffUntil = latestFailureAt + backoffMs;
  if (now < backoffUntil) {
    return {
      feedback: {
        consecutiveDegradations: failures,
        backoffMs,
        backoffUntil,
        reason: latestReason,
        phase: "backing_off",
        halfOpen: false,
        probeInFlight: false,
        lastFailureAt: latestFailureAt,
        lastOutcome,
      },
      clearedFailureFloorAt,
      clearedFailureEpoch: nextClearedFailureEpoch,
    };
  }
  return {
    feedback: {
      consecutiveDegradations: failures,
      backoffMs,
      backoffUntil,
      reason: latestReason,
      phase: "half_open",
      halfOpen: true,
      probeInFlight: probing,
      ...(probeSessionId !== undefined ? { probeSessionId } : {}),
      lastFailureAt: latestFailureAt,
      lastOutcome,
    },
    clearedFailureFloorAt,
    clearedFailureEpoch: nextClearedFailureEpoch,
  };
}

/**
 * Public pure derivation. With no context it is stateless and uses clamped target timestamps
 * only (safe restart degrade). Passing `observationMemory` (or a memory object directly) applies
 * the bounded local first-seen/stable/slow facts as explicit data without mutating the input.
 */
export function deriveObservedHostFeedback(
  sessions: readonly ObservedSessionSummary[] | null | undefined,
  now: number,
  context?: ObservedFeedbackContext | HostObservationMemory | null,
): ObservedHostFeedback {
  let entries: Record<string, ObservedSessionMemoryEntry> | undefined;
  let clearedFailureEpoch = 0;
  if (context && typeof context === "object") {
    const directMemory = "hosts" in context && !("observationMemory" in context);
    const memory = directMemory ? (context as HostObservationMemory) : (context as ObservedFeedbackContext).observationMemory;
    if (memory) {
      const serverId = directMemory ? "__single_host__" : ((context as ObservedFeedbackContext).serverId ?? "__single_host__");
      const reservations = directMemory ? null : ((context as ObservedFeedbackContext).reservations ?? null);
      const monotonicNow = directMemory ? undefined : (context as ObservedFeedbackContext).monotonicNow;
      const advanced = advanceObservationMemory(memory, [{ serverId, sessions }], now, reservations, monotonicNow);
      entries = advanced.hosts[serverId] ?? {};
      clearedFailureEpoch = advanced.hostEpochs?.[serverId]?.clearedFailureEpoch ?? 0;
    }
  }
  return deriveObservedHostFeedbackCore(sessions, now, entries, clearedFailureEpoch).feedback;
}

export const deriveHostFeedbackFromSessions = deriveObservedHostFeedback;
export const observeHostFeedback = deriveObservedHostFeedback;

/**
 * Most recent observed dispatch/pacing start from real active sessions. Start is
 * max(clamped createdAt, local first-observed anchor) for fresh sessions and for sessions whose
 * reservation was converted to observed (anchor=claimedAt). Already-historical sessions whose
 * raw/clamped createdAt is outside the 20s window are not re-locked merely because a restarted
 * controller sees them for the first time.
 */
/**
 * Remaining 20s startup warmup pacing lock (ms) across all active observed sessions.
 *
 * r8 R7-01: when memory entries carry monotonic `pacingServedMs` + `lastWallClockAt`, remaining
 * time is derived from `HOST_WARMUP_MS - min(HOST_WARMUP_MS, pacingServedMs + extra)` (using
 * `monotonicNow - lastMonotonicAt` when available, else non-negative wall-clock forward delta).
 * Wall-clock rollback can never rewind progress into a negative age or trap half_open in warming.
 * Stateless / legacy calls without `pacingServedMs` fall back to clamped `startedAt`.
 */
export function latestObservedDispatchRemainingMs(
  sessions: readonly ObservedSessionSummary[] | null | undefined,
  now: number,
  memoryEntries?: Record<string, ObservedSessionMemoryEntry> | null,
  monotonicNow?: number | null,
): number {
  if (!Number.isFinite(now)) return 0;
  const hasMono = typeof monotonicNow === "number" && Number.isFinite(monotonicNow);
  let maxRemainingMs = 0;
  for (const observed of orderedObservedSessions(sessions, now, memoryEntries)) {
    if (!isActivePacingStatus(observed.status)) continue;
    const entry = memoryEntries?.[observed.id];
    if (
      entry &&
      typeof entry.pacingServedMs === "number" &&
      Number.isFinite(entry.pacingServedMs) &&
      typeof entry.lastWallClockAt === "number" &&
      Number.isFinite(entry.lastWallClockAt)
    ) {
      const extra =
        hasMono && typeof entry.lastMonotonicAt === "number" && Number.isFinite(entry.lastMonotonicAt)
          ? Math.max(0, monotonicNow - entry.lastMonotonicAt)
          : now > entry.lastWallClockAt
            ? now - entry.lastWallClockAt
            : 0;
      const servedMs = Math.min(HOST_WARMUP_MS, Math.max(0, entry.pacingServedMs) + extra);
      const remainingMs = Math.max(0, HOST_WARMUP_MS - servedMs);
      if (remainingMs > maxRemainingMs) maxRemainingMs = remainingMs;
      continue;
    }
    let startedAt = observed.createdAt;
    const anchor = entry?.firstObservedAt;
    const rawAge = now - startedAt;
    const anchorApplies = entry?.reservationId !== undefined || rawAge < HOST_WARMUP_MS;
    if (anchor !== undefined && Number.isFinite(anchor) && anchorApplies) {
      startedAt = Math.max(startedAt, anchor);
    }
    const remainingMs = Math.max(0, HOST_WARMUP_MS - (now - startedAt));
    if (remainingMs > maxRemainingMs) maxRemainingMs = remainingMs;
  }
  return maxRemainingMs;
}

export function latestObservedDispatchAt(
  sessions: readonly ObservedSessionSummary[] | null | undefined,
  now: number,
  memoryEntries?: Record<string, ObservedSessionMemoryEntry> | null,
): number | null {
  if (!Number.isFinite(now)) return null;
  let latest: number | null = null;
  for (const observed of orderedObservedSessions(sessions, now, memoryEntries)) {
    if (!isActivePacingStatus(observed.status)) continue;
    let startedAt = observed.createdAt;
    const entry = memoryEntries?.[observed.id];
    const anchor = entry?.firstObservedAt;
    const rawAge = now - startedAt;
    const anchorApplies = entry?.reservationId !== undefined || rawAge < HOST_WARMUP_MS;
    if (anchor !== undefined && Number.isFinite(anchor) && anchorApplies) {
      startedAt = Math.max(startedAt, anchor);
    }
    if (latest === null || startedAt > latest) latest = startedAt;
  }
  return latest;
}

/* -------------------------------------------------------------------------------------------- */
/* Local reservations (pending buffer + pacing; no cross-controller lock)                         */
/* -------------------------------------------------------------------------------------------- */

export function isReservationObservedByHost(reservation: HostDispatchReservation, host: Pick<ElasticHostInput, "serverId" | "sessions">, now: number): boolean {
  if (!Array.isArray(host.sessions) || host.sessions.length === 0) return false;
  return matchedUnconsumedSessionId(reservation, host.sessions, now, new Set<string>()) !== null;
}

function isReservationExpired(reservation: HostDispatchReservation, now: number, monotonicNow?: number | null): boolean {
  if (
    typeof monotonicNow === "number" &&
    Number.isFinite(monotonicNow) &&
    typeof reservation.expiresMonotonicAt === "number" &&
    Number.isFinite(reservation.expiresMonotonicAt)
  ) {
    return monotonicNow >= reservation.expiresMonotonicAt;
  }
  return now >= reservation.expiresAt;
}

function reservationRemainingMsFor(reservation: HostDispatchReservation, now: number, monotonicNow?: number | null): number {
  if (
    typeof monotonicNow === "number" &&
    Number.isFinite(monotonicNow) &&
    typeof reservation.expiresMonotonicAt === "number" &&
    Number.isFinite(reservation.expiresMonotonicAt)
  ) {
    return Math.max(0, reservation.expiresMonotonicAt - monotonicNow);
  }
  return Math.min(HOST_RESERVATION_TTL_MS, Math.max(0, reservation.expiresAt - now));
}

/**
 * R178 Part 3 — active local reservations for one host: not expired and not retired by strict
 * 1-to-1 claimedAt-ordered reconciliation. Every real newly observed session consumes at most one
 * reservation; all remaining reservations stay active with full weight w=1.0.
 */
export function getActiveHostReservations(
  reservations: readonly HostDispatchReservation[] | null | undefined,
  host: Pick<ElasticHostInput, "serverId" | "sessions">,
  now: number,
  monotonicNow?: number | null,
  memoryEntries?: Record<string, ObservedSessionMemoryEntry> | null,
): HostDispatchReservation[] {
  if (!Array.isArray(reservations) || !Number.isFinite(now)) return [];
  const candidates = (Array.isArray(reservations) ? reservations : [])
    .map((reservation, index) => ({ reservation, index }))
    .filter(({ reservation }) =>
      Boolean(reservation) &&
      reservation.serverId === host.serverId &&
      typeof reservation.claimedAt === "number" &&
      Number.isFinite(reservation.claimedAt) &&
      typeof reservation.expiresAt === "number" &&
      Number.isFinite(reservation.expiresAt) &&
      !isReservationExpired(reservation, now, monotonicNow),
    )
    .sort((left, right) => left.reservation.claimedAt - right.reservation.claimedAt || left.index - right.index);
  const consumed = new Set<string>();
  const assignedOwners = new Set<string>();
  if (memoryEntries && typeof memoryEntries === "object") {
    for (const [sessionId, entry] of Object.entries(memoryEntries)) {
      if (typeof entry?.reservationId !== "string") continue;
      consumed.add(sessionId);
      assignedOwners.add(entry.reservationId);
    }
  }
  const active: HostDispatchReservation[] = [];
  const sessions = Array.isArray(host.sessions) ? host.sessions : [];
  for (const { reservation } of candidates) {
    if (reservation.id !== undefined && assignedOwners.has(reservation.id)) continue; // already retired 1-to-1
    const matchedId = matchedUnconsumedSessionId(reservation, sessions, now, consumed, memoryEntries ?? null);
    if (matchedId !== null) {
      consumed.add(matchedId);
      continue;
    }
    active.push(reservation);
  }
  return active;
}

export const activeHostReservations = getActiveHostReservations;

/* -------------------------------------------------------------------------------------------- */
/* Evaluation                                                                                    */
/* -------------------------------------------------------------------------------------------- */

function formatOneDecimal(value: number): string {
  return Number.isFinite(value) ? value.toFixed(1) : "0.0";
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function roundScore(value: number): number {
  const factor = 1000;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

interface MutableEvaluation extends ElasticHostEvaluation {
  rankClass: number;
  halfOpenProbe: boolean;
}

function notAdmitted(evaluation: MutableEvaluation, state: ElasticState, reason: string, rankClass = 3): MutableEvaluation {
  evaluation.elasticState = state;
  evaluation.admitted = false;
  evaluation.eligible = false;
  evaluation.capacityAdmitted = false;
  evaluation.reason = reason;
  evaluation.rank = null;
  evaluation.rankClass = rankClass;
  return evaluation;
}

function evaluateHost(
  host: ElasticHostInput,
  context: {
    now: number;
    monotonicNow?: number | null;
    taskWeight: TaskWeight;
    reservations?: readonly HostDispatchReservation[] | null;
    memoryEntries?: Record<string, ObservedSessionMemoryEntry> | null;
    clearedFailureEpoch?: number;
    requireZeroDsh?: boolean;
  },
): MutableEvaluation {
  const serverId = typeof host.serverId === "string" ? host.serverId : "";
  const label = typeof host.label === "string" && host.label.trim().length > 0 ? host.label : serverId;
  const runningCountValid = typeof host.runningCount === "number" && Number.isFinite(host.runningCount) && Number.isInteger(host.runningCount) && host.runningCount >= 0;
  const runningCount = runningCountValid ? (host.runningCount as number) : null;
  const online = host.online !== false && host.status !== "offline";
  const reachable = online && host.reachable !== false && host.status !== "error" && host.status !== "offline";
  const evaluation: MutableEvaluation = {
    serverId,
    label,
    online,
    reachable,
    runningCount,
    truncated: host.truncated === true,
    elasticState: "open",
    telemetryStatus: "unavailable",
    taskWeight: context.taskWeight,
    admitted: false,
    eligible: false,
    capacityAdmitted: false,
    rank: null,
    reason: "",
    rankClass: 3,
    halfOpenProbe: false,
  };

  if (!online || host.status === "offline") return notAdmitted(evaluation, "offline", "离线");
  if (!reachable || host.status === "error") return notAdmitted(evaluation, "error", "不可用(查询失败)");
  if (host.truncated === true) return notAdmitted(evaluation, "truncated", "计数截断");
  if (typeof host.telemetryIssue === "string" && host.telemetryIssue.length > 0 && host.requireAuthoritativeTelemetry === true) {
    // Hydrate obviously-reported physical fields for honest display (for example a snapshot that
    // carries a finite 60s average but omits R151 counters); the hard-gate verdict stays rejected.
    const issueParsed = host.telemetry === undefined || host.telemetry === null ? null : hostTelemetrySignalSchema.safeParse(host.telemetry);
    if (issueParsed && issueParsed.success && issueParsed.data.serverId === serverId) {
      const issueSignal = issueParsed.data;
      evaluation.cpuCores = issueSignal.cpuCores;
      evaluation.cpuAvg60s = issueSignal.cpuAvg60s;
      evaluation.hostRole = issueSignal.role;
      evaluation.availMemMB = issueSignal.availMemMB;
      if (issueSignal.totalMemMB !== undefined) evaluation.totalMemMB = issueSignal.totalMemMB;
      evaluation.baseReserveMB = issueSignal.baseReserveMB;
      evaluation.memHeadroomMB = issueSignal.availMemMB - issueSignal.baseReserveMB;
      evaluation.netFreeCores = issueSignal.netFreeCores;
    }
    return notAdmitted(evaluation, "degraded", host.telemetryIssue);
  }
  if (runningCount === null) return notAdmitted(evaluation, "error", "计数不可用");
  if (context.requireZeroDsh === true) {
    const dsh = host.dshRunningCount;
    if (typeof dsh !== "number" || !Number.isFinite(dsh) || dsh < 0) return notAdmitted(evaluation, "dsh_busy", "DSH 计数不可用");
    if (dsh !== 0) return notAdmitted(evaluation, "dsh_busy", `有 DSH 在跑(${dsh})`);
  }

  const now = context.now;
  const nowFinite = Number.isFinite(now);
  const parsedSignal = host.telemetry === undefined || host.telemetry === null ? null : hostTelemetrySignalSchema.safeParse(host.telemetry);
  const signal: HostTelemetrySignal | null = parsedSignal && parsedSignal.success && parsedSignal.data.serverId === serverId ? parsedSignal.data : null;
  const tolerance = HOST_TELEMETRY_TIMING.maxFutureSkewMs;
  const age = signal && nowFinite ? now - signal.sampledAt : Number.NaN;
  // M-04: only finite now + finite sampledAt with age in [-skewTolerance, ttlMs] is fresh.
  // Future samples beyond the small tolerance (clock rollback / anomaly) and non-finite now are
  // conservatively degraded, never trusted and never coerced to a zero clock.
  const fresh = signal !== null && nowFinite && Number.isFinite(age) && age >= -tolerance && age <= signal.ttlMs;
  const status: TelemetryStatus = signal === null ? "unavailable" : fresh ? "valid" : "stale";
  evaluation.telemetryStatus = status;

  const runningVirtual = computeRunningVirtualBuffers(host, {
    now,
    serverId,
    memoryEntries: context.memoryEntries,
    ...(context.monotonicNow !== undefined ? { monotonicNow: context.monotonicNow } : {}),
  });
  const runningBufferMB = runningVirtual.memMB;
  const sessions = Array.isArray(host.sessions) ? host.sessions : [];

  // R178 Part 3 + R196 B-02/S-02 — compute the ONE virtual reservation ledger before paused /
  // backing_off early returns so raw evaluations always expose consistent true-remaining colours
  // and active warmup reservations (unretired local claims + observed 0~20s linear warmup only;
  // stateless mocks without timestamps have observedRemainingMs === 0 so they never draw gray bars).
  const activeReservations = getActiveHostReservations(context.reservations, host, now, context.monotonicNow, context.memoryEntries);
  // R178 r5 REV178-01-BIT: deterministic canonical accumulation order for pending reservations too.
  const pendingContributions = activeReservations
    .map((reservation) => {
      const weight = normalizeTaskWeight(reservation.taskWeight);
      return {
        id: reservation.id ?? "",
        weight,
        claimedAt: reservation.claimedAt,
        expiresAt: reservation.expiresAt,
        memMB: TASK_MEMORY_BUFFER_MB[weight],
        cpuCores: TASK_CPU_CORES_BUFFER[weight],
      };
    })
    .sort((left, right) =>
      compareOrdinalText(left.id, right.id) ||
      compareOrdinalText(left.weight, right.weight) ||
      left.claimedAt - right.claimedAt ||
      left.expiresAt - right.expiresAt,
    );
  let pendingReservationBufferMB = 0;
  let pendingReservationCores = 0;
  for (const contribution of pendingContributions) {
    pendingReservationBufferMB += contribution.memMB;
    pendingReservationCores += contribution.cpuCores;
  }
  const pendingTaskBufferMB = TASK_MEMORY_BUFFER_MB[context.taskWeight];
  const pendingTaskCores = TASK_CPU_CORES_BUFFER[context.taskWeight];
  const observedRemainingMs = latestObservedDispatchRemainingMs(sessions, now, context.memoryEntries, context.monotonicNow);
  let reservationRemainingMs = 0;
  for (const reservation of activeReservations) {
    const rem = reservationRemainingMsFor(reservation, now, context.monotonicNow);
    if (rem > reservationRemainingMs) reservationRemainingMs = rem;
  }
  const pacingRemainingMs = Math.max(observedRemainingMs, reservationRemainingMs);
  const activeRunningReservedMemMB = observedRemainingMs > 0 ? runningVirtual.memMB : 0;
  const activeRunningReservedCores = observedRemainingMs > 0 ? runningVirtual.cpuCores : 0;
  const activeReservedMemMB = activeRunningReservedMemMB + pendingReservationBufferMB;
  const activeReservedCores = activeRunningReservedCores + pendingReservationCores;

  evaluation.pendingBufferMB = pendingReservationBufferMB;
  evaluation.pendingReservationCores = pendingReservationCores;
  evaluation.pendingTaskBufferMB = pendingTaskBufferMB;
  evaluation.activeReservedMemMB = activeReservedMemMB;
  evaluation.activeReservedCores = activeReservedCores;

  if (signal) {
    evaluation.cpuCores = signal.cpuCores;
    evaluation.cpuAvg60s = signal.cpuAvg60s;
    evaluation.hostRole = signal.role;
    evaluation.availMemMB = signal.availMemMB;
    if (signal.totalMemMB !== undefined) evaluation.totalMemMB = signal.totalMemMB;
    evaluation.baseReserveMB = signal.baseReserveMB;
    evaluation.memHeadroomMB = signal.availMemMB - signal.baseReserveMB;
    evaluation.runningBufferMB = runningBufferMB;
    evaluation.netFreeCores = signal.netFreeCores;
    // R196 S-02: populate true-remaining colours before paused/backing_off early returns.
    evaluation.cpuColor = classifyCpuColor((1 - signal.cpuAvg60s) * 100);
    evaluation.memoryColor = classifyMemoryColor(signal.availMemMB, signal.totalMemMB ?? null);
  }

  // Gate: paused is always a do-not-disturb state.
  if (signal && signal.state === "paused") return notAdmitted(evaluation, "paused", "勿扰中");

  const feedback = deriveObservedHostFeedbackCore(sessions, now, context.memoryEntries, context.clearedFailureEpoch ?? 0).feedback;

  // Feedback backoff lock derived from real observed sessions is a hard gate.
  if (feedback.phase === "backing_off" && feedback.backoffUntil !== null) {
    const remainingSec = Math.max(1, Math.ceil((feedback.backoffUntil - now) / 1000));
    evaluation.backoffUntil = feedback.backoffUntil;
    return notAdmitted(evaluation, "backing_off", `退避中(${feedback.reason ?? "上次异常"},剩${remainingSec}s)`);
  }

  const warmupCooldownReason = (remainingMs: number) => `警惕区冷却中(剩${Math.max(1, Math.ceil(remainingMs / 1000))}s)`;

  const memoryFallback = signal !== null && signal.memoryBasis === "fallback-os-freemem";
  const degradedCpuLabel = signal ? Math.round(signal.cpuAvg60s * 100) : 0;

  // Feed-forward conservative degradation: missing, stale (including future/rollback/non-finite
  // clock) or os.freemem fallback memory may admit at most one task on a zero-running host.
  if (status !== "valid" || !signal || memoryFallback) {
    if (host.requireAuthoritativeTelemetry === true) {
      const reason = memoryFallback ? "内存口径降级(不可承接)" : status === "stale" ? "指标过时(不可承接)" : "指标未就绪(不可承接)";
      return notAdmitted(evaluation, "degraded", reason);
    }
    if (signal && memoryFallback && signal.state === "cruise") return notAdmitted(evaluation, "cruise", `巡航中(CPU ${degradedCpuLabel}%)`);
    if (signal && memoryFallback && signal.state === "full") return notAdmitted(evaluation, "full", `饱和中(CPU ${degradedCpuLabel}%)`);
    const prefix = memoryFallback ? "内存回退降级" : status === "stale" ? "指标过时降级" : "未装采集降级";
    if (runningCount !== 0) return notAdmitted(evaluation, "degraded", `${prefix}(${runningCount}在跑暂缓)`);
    // R178 r4 Z1: the half-open single-probe guard also applies to the legacy non-authoritative
    // degraded path. Without this, a degraded host whose probe is already in flight (or whose
    // local probe reservation is still unretired) could fall through the pacing check when no
    // residual pacing remains and admit a second probe route.
    if (feedback.phase === "half_open" && (feedback.probeInFlight || activeReservations.some((reservation) => reservation.probe === true))) {
      return notAdmitted(evaluation, "half_open", "半开试探中(等待反馈)", 1);
    }
    if (pacingRemainingMs > 0) return notAdmitted(evaluation, "warming", warmupCooldownReason(pacingRemainingMs));
    evaluation.elasticState = "degraded";
    evaluation.admitted = true;
    evaluation.eligible = true;
    evaluation.capacityAdmitted = true;
    evaluation.rankClass = 2;
    evaluation.reason = `${prefix}(0在跑可接1路)`;
    return evaluation;
  }

  // R196 — single authority (shared/capacity-judge.ts) drives colours, status, reasons,
  // admission and doorbell/claim eligibility. 5s instantaneous spikes stay read-only diagnostics
  // (accessibility only) and never colour metrics or block dispatch.
  const baseReserveMB = signal.baseReserveMB;
  const cpuAvg60s = signal.cpuAvg60s;
  const cpuShortRatio = typeof signal.cpuShortRatio === "number" && Number.isFinite(signal.cpuShortRatio) ? signal.cpuShortRatio : cpuAvg60s;
  const virtualMemMB = runningVirtual.memMB + pendingReservationBufferMB + pendingTaskBufferMB;
  const virtualCores = runningVirtual.cpuCores + pendingReservationCores + pendingTaskCores;
  const projectedMemAvailMB = signal.availMemMB - virtualMemMB;
  const projectedCpu60s = clamp01(cpuAvg60s + virtualCores / signal.cpuCores);
  const projectedCpuPeak = Math.max(cpuAvg60s, cpuShortRatio) + virtualCores / signal.cpuCores;
  const requiredMemMB = baseReserveMB + virtualMemMB;
  const netFreeCores = Math.max(0, signal.cpuCores * (1 - projectedCpu60s));
  const netFreeMemGB = Math.max(0, (projectedMemAvailMB - baseReserveMB) / 1024);
  const score = roundScore(netFreeCores + netFreeMemGB);

  const judgment = judgeHostCapacity({
    cpuAvg60s,
    cpuCores: signal.cpuCores,
    availMemMB: signal.availMemMB,
    totalMemMB: signal.totalMemMB ?? null,
    reservedCores: activeReservedCores,
    reservedMemMB: activeReservedMemMB,
    // R196: strictly real remaining ms from dispatch/warmup window; never self-renewed to HOST_WARMUP_MS.
    recentDispatchRemainingMs: pacingRemainingMs,
    legacySignalState: signal.state,
  });

  const inAlertZone = judgment.recentDispatchActive;
  const needCooldown = judgment.recentDispatchActive || feedback.phase === "half_open";
  evaluation.cpuShortRatio = cpuShortRatio;
  evaluation.virtualMemMB = virtualMemMB;
  evaluation.virtualCores = virtualCores;
  evaluation.projectedMemAvailMB = projectedMemAvailMB;
  evaluation.projectedCpu60s = projectedCpu60s;
  evaluation.projectedCpuPeak = projectedCpuPeak;
  evaluation.inAlertZone = inAlertZone;
  evaluation.needCooldown = needCooldown;
  evaluation.requiredMemMB = requiredMemMB;
  evaluation.netFreeCores = netFreeCores;
  evaluation.netFreeMemGB = netFreeMemGB;
  evaluation.score = score;
  evaluation.cpuColor = judgment.cpuColor;
  evaluation.memoryColor = judgment.memoryColor;
  evaluation.verdictCode = judgment.verdictCode;
  evaluation.recentDispatchRemainingMs = judgment.recentDispatchRemainingMs;
  evaluation.capacityLimit = {
    cpu: judgment.cpuColor !== "normal",
    memory: judgment.memoryColor !== "normal",
    cpuSustained: judgment.cpuColor !== "normal",
    cpuBurst: false,
    memoryBottomLine: judgment.memoryColor === "red",
    memoryAlert: judgment.memoryColor === "yellow",
  };

  // Hard red: any red resource (or legacy external "full") blocks all weights immediately.
  if (judgment.verdictCode === "red") {
    return notAdmitted(evaluation, "full", judgment.reasonText ?? "不可承接", 4);
  }

  // Half-open probing is strictly single-flight: an observed in-flight probe or any unretired local
  // probe reservation owns the one slot; zero-second admission can never bypass it.
  if (feedback.phase === "half_open" && (feedback.probeInFlight || activeReservations.some((reservation) => reservation.probe === true))) {
    return notAdmitted(evaluation, "half_open", "半开试探中(等待反馈)", 2);
  }

  // Wait: CPU [20%, 30%) OR active 20s temporary insufficiency after recent dispatch.
  if (judgment.verdictCode === "wait") {
    const state: ElasticState = judgment.recentDispatchActive ? "warming" : "cruise";
    return notAdmitted(evaluation, state, judgment.reasonText ?? "稍后再派", 4);
  }

  // Small-only: CPU [30%, 40%) OR yellow memory => ONLY light weight is admissible.
  if (judgment.verdictCode === "small_only") {
    if (context.taskWeight !== "light") {
      return notAdmitted(evaluation, "cruise", judgment.reasonText ?? "仅小任务", 4);
    }
    if (feedback.phase === "half_open") {
      evaluation.elasticState = "half_open";
      if (feedback.backoffUntil !== null) evaluation.backoffUntil = feedback.backoffUntil;
      evaluation.admitted = true;
      evaluation.eligible = true;
      evaluation.capacityAdmitted = true;
      evaluation.rankClass = 2;
      evaluation.halfOpenProbe = true;
      evaluation.reason = `半开试探(净余${formatOneDecimal(netFreeCores)}核/${formatOneDecimal(netFreeMemGB)}GB)`;
      return evaluation;
    }
    evaluation.elasticState = "open";
    evaluation.admitted = true;
    evaluation.eligible = true;
    evaluation.capacityAdmitted = true;
    evaluation.rankClass = 1;
    evaluation.reason = `仅小任务(净余${formatOneDecimal(netFreeCores)}核/${formatOneDecimal(netFreeMemGB)}GB)`;
    return evaluation;
  }

  // Healthy (ok): CPU normal AND memory normal AND no temporary dispatch insufficiency.
  if (feedback.phase === "half_open") {
    evaluation.elasticState = "half_open";
    if (feedback.backoffUntil !== null) evaluation.backoffUntil = feedback.backoffUntil;
    evaluation.admitted = true;
    evaluation.eligible = true;
    evaluation.capacityAdmitted = true;
    evaluation.rankClass = 2;
    evaluation.halfOpenProbe = true;
    evaluation.reason = `半开试探(净余${formatOneDecimal(netFreeCores)}核/${formatOneDecimal(netFreeMemGB)}GB)`;
    return evaluation;
  }

  evaluation.elasticState = "open";
  evaluation.admitted = true;
  evaluation.eligible = true;
  evaluation.capacityAdmitted = true;
  evaluation.rankClass = 0;
  evaluation.reason = `可承接(净余${formatOneDecimal(netFreeCores)}核/${formatOneDecimal(netFreeMemGB)}GB)`;
  return evaluation;
}

function compareGeneral(left: MutableEvaluation, right: MutableEvaluation): number {
  if (left.rankClass !== right.rankClass) return left.rankClass - right.rankClass;
  if (left.rankClass <= 2) {
    const scoreDelta = (right.score ?? Number.NEGATIVE_INFINITY) - (left.score ?? Number.NEGATIVE_INFINITY);
    if (scoreDelta !== 0 && Number.isFinite(scoreDelta)) return scoreDelta > 0 ? 1 : -1;
  }
  const runningDelta = (left.runningCount ?? Number.MAX_SAFE_INTEGER) - (right.runningCount ?? Number.MAX_SAFE_INTEGER);
  if (runningDelta !== 0) return runningDelta;
  return left.serverId < right.serverId ? -1 : left.serverId > right.serverId ? 1 : 0;
}

/** Human-readable single-line summary for a schedule result. */
export function formatElasticScheduleLine(result: Pick<ElasticScheduleResult, "taskWeight" | "requireLocal" | "recommendedOrder" | "hosts">): string {
  const recommendation =
    result.recommendedOrder.length > 0
      ? result.recommendedOrder.map((host, index) => `${index + 1}.${host.label}(${host.reason})`).join(" → ")
      : "无";
  const perHost = result.hosts.length > 0 ? result.hosts.map((host) => `${host.label}:${host.reason}`).join("；") : "无";
  return `[弹性调度] 任务重量:${result.taskWeight}${result.requireLocal ? " 仅限首选机" : ""}；推荐:${recommendation}；各机:${perHost}`;
}

/** Pure deterministic double-loop scheduler. */
export function evaluateElasticSchedule(input: ElasticScheduleInput): ElasticScheduleResult {
  const now = typeof input?.now === "number" && Number.isFinite(input.now) ? input.now : Number.NaN;
  const monotonicNow = typeof input?.monotonicNow === "number" && Number.isFinite(input.monotonicNow) ? input.monotonicNow : undefined;
  const taskWeight = normalizeTaskWeight(input?.taskWeight);
  const requireLocal = input?.requireLocal === true;
  const preferredRaw = input?.preferredServerId ?? input?.preferredTargetHost ?? "";
  const preferredServerId = typeof preferredRaw === "string" && preferredRaw.trim().length > 0 ? preferredRaw.trim() : undefined;
  const reservations = input?.reservations ?? null;
  const hostsInput = Array.isArray(input?.hosts) ? input.hosts : [];
  // Local observation memory is an explicit optional input. When supplied (the singleton service
  // always supplies it), advance it purely for this now; without it the fold uses safe clamped
  // target timestamps only (restart degrade).
  const rawMemory = input?.observationMemory ?? null;
  const workingMemory = rawMemory ? advanceObservationMemory(rawMemory, hostsInput, now, reservations, monotonicNow) : null;

  const evaluations = hostsInput.map((host) =>
    evaluateHost(host, {
      now,
      monotonicNow,
      taskWeight,
      reservations,
      memoryEntries: workingMemory ? workingMemory.hosts[host.serverId] ?? {} : undefined,
      clearedFailureEpoch: workingMemory ? workingMemory.hostEpochs?.[host.serverId]?.clearedFailureEpoch ?? 0 : 0,
      requireZeroDsh: input?.requireZeroDsh === true,
    }),
  );

  // requireLocal: only the preferred host may be dispatched; never silently spill to another host.
  if (requireLocal) {
    for (const evaluation of evaluations) {
      if (evaluation.admitted && evaluation.serverId !== preferredServerId) {
        evaluation.admitted = false;
        evaluation.eligible = false;
        evaluation.localBlocked = true;
        evaluation.reason = preferredServerId ? "本地限制(非首选机)" : "本地限制(未配置首选机)";
      }
    }
  }

  const admitted = evaluations.filter((evaluation) => evaluation.admitted);
  let ranked: MutableEvaluation[];
  if (requireLocal) {
    ranked = [...admitted].sort((left, right) => {
      if (left.serverId === preferredServerId && right.serverId !== preferredServerId) return -1;
      if (right.serverId === preferredServerId && left.serverId !== preferredServerId) return 1;
      return compareGeneral(left, right);
    });
  } else {
    const preferredEvaluation = preferredServerId ? admitted.find((evaluation) => evaluation.serverId === preferredServerId) : undefined;
    const preferredLightLoad =
      preferredEvaluation !== undefined &&
      preferredEvaluation.elasticState === "open" &&
      preferredEvaluation.telemetryStatus === "valid" &&
      preferredEvaluation.verdictCode === "ok" &&
      preferredEvaluation.rankClass === 0 &&
      !preferredEvaluation.halfOpenProbe &&
      typeof preferredEvaluation.cpuAvg60s === "number" &&
      preferredEvaluation.cpuAvg60s < PREFERRED_LIGHT_LOAD_CPU_MAX &&
      typeof preferredEvaluation.runningCount === "number" &&
      preferredEvaluation.runningCount <= PREFERRED_LIGHT_LOAD_MAX_RUNNING;
    if (preferredLightLoad && preferredEvaluation) {
      const rest = admitted.filter((evaluation) => evaluation !== preferredEvaluation).sort(compareGeneral);
      ranked = [preferredEvaluation, ...rest];
    } else {
      ranked = [...admitted].sort(compareGeneral);
    }
  }
  for (const evaluation of evaluations) evaluation.rank = null;
  ranked.forEach((evaluation, index) => {
    evaluation.rank = index + 1;
  });

  const reasonCodes: Record<string, string> = {};
  for (const evaluation of evaluations) reasonCodes[evaluation.serverId] = evaluation.reason;

  const publicOrder = ranked.map((evaluation) => evaluation as ElasticHostEvaluation);
  const result: ElasticScheduleResult = {
    now: now as number,
    taskWeight,
    requireLocal,
    ...(preferredServerId !== undefined ? { preferredServerId } : {}),
    hosts: evaluations as ElasticHostEvaluation[],
    recommendedOrder: publicOrder,
    recommended: publicOrder,
    order: publicOrder,
    recommendedServerIds: publicOrder.map((evaluation) => evaluation.serverId),
    reasonCodes,
    summary: "",
  };
  result.summary = formatElasticScheduleLine(result);
  return result;
}

export const scheduleElasticHosts = evaluateElasticSchedule;
export const computeElasticSchedule = evaluateElasticSchedule;
export const evaluateHostElasticSchedule = evaluateElasticSchedule;
export const planElasticSchedule = evaluateElasticSchedule;

/** Re-exported so pure scheduler consumers can recognize role defaults without another import. */
export { buildHostTelemetrySignal, DEFAULT_HOST_ROLE, DEFAULT_TELEMETRY_TTL_MS, getHostRoleProfile, HOST_ROLE_PROFILES };
export type { HostCapacityState, HostRole, HostTelemetrySignal };
