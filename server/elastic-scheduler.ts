import {
  buildHostTelemetrySignal,
  DEFAULT_HOST_ROLE,
  DEFAULT_TELEMETRY_TTL_MS,
  getHostRoleProfile,
  HOST_TELEMETRY_TIMING,
  hostTelemetrySignalSchema,
  type HostCapacityState,
  type HostRole,
  type HostTelemetrySignal,
} from "./host-telemetry.ts";
import { sanitizeErrorText } from "./sanitize.ts";

/**
 * R123 layer 2 — controller-side deterministic elastic scheduling engine (r2).
 *
 * 100% pure functions: zero I/O, zero timers, zero randomness, no input mutation.
 *
 * Feed-forward loop: each target publishes a discrete capacity signal; the controller trusts it
 * only while fresh and open. Missing/expired/future/rolled-back/fallback-memory signals degrade
 * conservatively.
 *
 * Feedback loop (r2 M-02): pacing locks and exponential backoff are DERIVED FROM THE TARGET'S
 * REAL OBSERVED SESSION SUMMARIES (public Paseo AgentSnapshot fields `createdAt`, `updatedAt`,
 * `status`, optional `lastError`). There is no caller-reporting authority and no in-memory table
 * as source of truth: a restarted plugin recomputes the same conclusion from one scan, and two
 * controllers observing the same target agree.
 *
 * Local reservations (r2 M-03): `tryClaimDispatch` on the singleton HostLoadService records a
 * short-lived (45s) pending reservation. Active reservations count as pending memory buffers and
 * pacing locks so concurrent calls in one plugin instance cannot steal the same half-open probe.
 * Cross-controller there is no shared global lock; residual race windows are covered by the
 * target's autonomous signal and the next observation-derived scan.
 */

export type TaskWeight = "light" | "heavy";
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
  | "truncated";

export const DEFAULT_TASK_WEIGHT: TaskWeight = "heavy";
export const TASK_MEMORY_BUFFER_MB: Readonly<Record<TaskWeight, number>> = Object.freeze({ light: 512, heavy: 2048 });
export const HOST_WARMUP_MS = 45_000;
export const HOST_BACKOFF_BASE_MS = 45_000;
export const HOST_BACKOFF_MAX_MS = 300_000;
export const HOST_BACKOFF_SCHEDULE_MS: readonly number[] = Object.freeze([45_000, 90_000, 180_000, 300_000]);
export const HOST_STARTUP_SLOW_THRESHOLD_MS = 15_000;
export const PREFERRED_LIGHT_LOAD_CPU_MAX = 0.45;
export const PREFERRED_LIGHT_LOAD_MAX_RUNNING = 1;
/** Reservation TTL/pacing equals the 45s observation window. */
export const HOST_RESERVATION_TTL_MS = HOST_WARMUP_MS;
/** Small skew allowance when matching an observed session to a local claim. */
export const OBSERVED_DISPATCH_CLOCK_SKEW_MS = 5_000;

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
}

export interface HostDispatchReservation {
  id?: string;
  serverId: string;
  taskWeight: TaskWeight | string;
  claimedAt: number;
  expiresAt: number;
  probe?: boolean;
  knownSessionIds?: readonly string[];
}

export interface ElasticScheduleInput {
  hosts: readonly ElasticHostInput[];
  now: number;
  preferredServerId?: string | null;
  preferredTargetHost?: string | null;
  taskWeight?: TaskWeight | string | null;
  requireLocal?: boolean;
  /** Local pending reservations from this plugin instance only (never cross-controller locks). */
  reservations?: readonly HostDispatchReservation[] | null;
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
  baseReserveMB?: number;
  memHeadroomMB?: number;
  runningBufferMB?: number;
  /** Local reservation buffers awaiting observation (not the pending task being evaluated). */
  pendingBufferMB?: number;
  /** Memory buffer reserved for the pending task hint of this evaluation. */
  pendingTaskBufferMB?: number;
  /** baseReserveMB + runningBufferMB + pendingBufferMB + pendingTaskBufferMB. */
  requiredMemMB?: number;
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
  return typeof value === "string" && value.trim().toLowerCase() === "light" ? "light" : "heavy";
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
    if (normalized === "light" || normalized === "heavy") return normalized;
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
    if (normalized === "light" || normalized === "heavy") return normalized;
  }
  return inferTaskWeightFromLabels(task.labels);
}

function runningTasksOf(host: Pick<ElasticHostInput, "running" | "sessions">): readonly (ElasticRunningTask | TaskWeight | string | null | undefined)[] {
  if (Array.isArray(host.running) && host.running.length > 0) return host.running;
  if (Array.isArray(host.sessions)) return host.sessions.filter((session) => session.status === "running" || session.status === "initializing");
  return [];
}

/** Σ running-task memory buffers. Unlisted/unlabelled/short-list remainder counts as heavy. */
export function computeRunningBufferMB(host: Pick<ElasticHostInput, "runningCount" | "running" | "sessions">): number {
  const runningCount = typeof host.runningCount === "number" && Number.isFinite(host.runningCount) && host.runningCount > 0 ? Math.floor(host.runningCount) : 0;
  if (runningCount === 0) return 0;
  const tasks = runningTasksOf(host);
  let buffer = 0;
  for (let index = 0; index < runningCount; index += 1) {
    const task = index < tasks.length ? tasks[index] : undefined;
    buffer += TASK_MEMORY_BUFFER_MB[getRunningTaskWeight(task)];
  }
  return buffer;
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

function observedBackoffDurationMs(failures: number): number {
  if (failures <= 1) return HOST_BACKOFF_BASE_MS;
  if (failures === 2) return 90_000;
  if (failures === 3) return 180_000;
  return HOST_BACKOFF_MAX_MS;
}

function healthyObservedFeedback(): ObservedHostFeedback {
  return { consecutiveDegradations: 0, backoffMs: 0, backoffUntil: null, reason: null, phase: "healthy", halfOpen: false, probeInFlight: false, lastFailureAt: null, lastOutcome: "healthy" };
}

/** Observed sessions in a deterministic chronological order; sessions with unusable time are ignored. */
export function orderedObservedSessions(sessions: readonly ObservedSessionSummary[] | null | undefined, now: number): Array<{ session: ObservedSessionSummary; id: string; status: string; createdAt: number; updatedAt: number | null }> {
  if (!Array.isArray(sessions) || !Number.isFinite(now)) return [];
  const skew = HOST_TELEMETRY_TIMING.maxFutureSkewMs;
  const out: Array<{ session: ObservedSessionSummary; id: string; status: string; createdAt: number; updatedAt: number | null }> = [];
  for (const session of sessions) {
    if (!session || typeof session !== "object") continue;
    const status = normalizeObservedStatus(session.status);
    if (status.length === 0) continue;
    const createdAt = parseObservedTimestamp(session.createdAt);
    if (createdAt === null) continue;
    if (createdAt > now + skew) continue; // anomalous future creation timestamp is not trusted as history
    const updatedAt = parseObservedTimestamp(session.updatedAt);
    out.push({
      session,
      id: typeof session.id === "string" && session.id.length > 0 ? session.id : `session-${createdAt}`,
      status,
      createdAt: Math.min(createdAt, now),
      updatedAt: updatedAt !== null && updatedAt <= now + skew ? Math.min(updatedAt, now) : null,
    });
  }
  out.sort((left, right) => left.createdAt - right.createdAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return out;
}

/**
 * Pure observation fold. Each valid observed session is a dispatch attempt:
 *  - `running`/`idle` after the active backoff expiry is a successful half-open probe and resets
 *    the penalty to full health; success launched inside an active backoff is ignored;
 *  - `error` increments consecutive degradations; lastError is classified centrally;
 *  - `initializing` older than 15s is a slow-start failure (degradation);
 *  - the first `initializing` session after backoff expiry and not yet stable marks the single
 *    half-open probe in flight (no additional slot).
 */
export function deriveObservedHostFeedback(sessions: readonly ObservedSessionSummary[] | null | undefined, now: number): ObservedHostFeedback {
  if (!Number.isFinite(now)) return healthyObservedFeedback();
  let failures = 0;
  let backoffMs = 0;
  let backoffUntil: number | null = null;
  let reason: string | null = null;
  let lastFailureAt: number | null = null;
  let probing = false;
  let probeSessionId: string | undefined;
  let lastOutcome: ObservedHostFeedback["lastOutcome"] = "healthy";

  for (const observed of orderedObservedSessions(sessions, now)) {
    const { session, id, status, createdAt, updatedAt } = observed;
    if (status === "running" || status === "idle") {
      if (failures === 0) {
        probing = false;
        probeSessionId = undefined;
        lastOutcome = "healthy";
        continue;
      }
      if (backoffUntil !== null && createdAt >= backoffUntil) {
        failures = 0;
        backoffMs = 0;
        backoffUntil = null;
        reason = null;
        lastFailureAt = null;
        probing = false;
        probeSessionId = undefined;
        lastOutcome = "recovered";
      }
      // Success of a task launched before the backoff expiry does not clear an active penalty.
      continue;
    }
    if (status === "error") {
      const failureAt = updatedAt !== null && updatedAt >= createdAt ? updatedAt : createdAt;
      failures += 1;
      backoffMs = observedBackoffDurationMs(failures);
      backoffUntil = failureAt + backoffMs;
      reason = classifyObservedErrorReason(session.lastError);
      lastFailureAt = failureAt;
      probing = false;
      probeSessionId = undefined;
      lastOutcome = "degraded";
      continue;
    }
    if (status === "initializing") {
      const age = now - createdAt;
      if (age > HOST_STARTUP_SLOW_THRESHOLD_MS) {
        // Ongoing slow start is observed failure at evaluation time: keep backing off until the
        // session resolves into running/idle (success) or error (failure).
        failures += 1;
        backoffMs = observedBackoffDurationMs(failures);
        backoffUntil = now + backoffMs;
        reason = `上次启动${Math.round(age / 1000)}s`;
        lastFailureAt = now;
        probing = false;
        probeSessionId = undefined;
        lastOutcome = "degraded";
        continue;
      }
      if (failures > 0 && backoffUntil !== null && createdAt >= backoffUntil) {
        probing = true;
        probeSessionId = id;
        lastOutcome = "probe_pending";
      }
      continue;
    }
    // `closed` or unknown states are neither success nor failure evidence.
  }

  if (failures === 0) return healthyObservedFeedback();
  if (backoffUntil !== null && now < backoffUntil) {
    return {
      consecutiveDegradations: failures,
      backoffMs,
      backoffUntil,
      reason,
      phase: "backing_off",
      halfOpen: false,
      probeInFlight: false,
      lastFailureAt,
      lastOutcome,
    };
  }
  return {
    consecutiveDegradations: failures,
    backoffMs,
    backoffUntil,
    reason,
    phase: "half_open",
    halfOpen: true,
    probeInFlight: probing,
    ...(probeSessionId !== undefined ? { probeSessionId } : {}),
    lastFailureAt,
    lastOutcome,
  };
}

export const deriveHostFeedbackFromSessions = deriveObservedHostFeedback;
export const observeHostFeedback = deriveObservedHostFeedback;

/** Most recent observed dispatch time from real sessions (clamped for small future skew). */
export function latestObservedDispatchAt(sessions: readonly ObservedSessionSummary[] | null | undefined, now: number): number | null {
  if (!Number.isFinite(now)) return null;
  let latest: number | null = null;
  for (const observed of orderedObservedSessions(sessions, now)) {
    if (latest === null || observed.createdAt > latest) latest = observed.createdAt;
  }
  return latest;
}

/* -------------------------------------------------------------------------------------------- */
/* Local reservations (pending buffer + pacing; no cross-controller lock)                         */
/* -------------------------------------------------------------------------------------------- */

export function isReservationObservedByHost(reservation: HostDispatchReservation, host: Pick<ElasticHostInput, "serverId" | "sessions">, now: number): boolean {
  if (!Array.isArray(host.sessions) || host.sessions.length === 0) return false;
  const skew = OBSERVED_DISPATCH_CLOCK_SKEW_MS;
  const known = Array.isArray(reservation.knownSessionIds) ? new Set(reservation.knownSessionIds) : null;
  for (const session of host.sessions) {
    if (!session || typeof session !== "object") continue;
    const id = typeof session.id === "string" && session.id.length > 0 ? session.id : null;
    const created = parseObservedTimestamp(session.createdAt);
    if (known) {
      if (id !== null && known.has(id)) continue;
      if (created !== null) {
        const effective = Number.isFinite(now) ? Math.min(created, now) : created;
        if (effective >= reservation.claimedAt - skew) return true;
        continue;
      }
      if (id !== null) return true; // a new id appeared; createdAt is absent but it is still new
      continue;
    }
    if (created !== null) {
      const effective = Number.isFinite(now) ? Math.min(created, now) : created;
      if (effective >= reservation.claimedAt - skew) return true;
    }
  }
  return false;
}

/** Active local reservations for one host: not expired and not yet converted to an observed session. */
export function getActiveHostReservations(reservations: readonly HostDispatchReservation[] | null | undefined, host: Pick<ElasticHostInput, "serverId" | "sessions">, now: number): HostDispatchReservation[] {
  if (!Array.isArray(reservations) || !Number.isFinite(now)) return [];
  const active: HostDispatchReservation[] = [];
  for (const reservation of reservations) {
    if (!reservation || reservation.serverId !== host.serverId) continue;
    if (typeof reservation.claimedAt !== "number" || !Number.isFinite(reservation.claimedAt)) continue;
    if (typeof reservation.expiresAt !== "number" || !Number.isFinite(reservation.expiresAt)) continue;
    if (now >= reservation.expiresAt) continue; // TTL expired -> auto release
    if (isReservationObservedByHost(reservation, host, now)) continue; // converted to observed state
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
  context: { now: number; taskWeight: TaskWeight; reservations?: readonly HostDispatchReservation[] | null },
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
  if (runningCount === null) return notAdmitted(evaluation, "error", "计数不可用");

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

  const runningBufferMB = computeRunningBufferMB(host);
  if (signal) {
    evaluation.cpuCores = signal.cpuCores;
    evaluation.cpuAvg60s = signal.cpuAvg60s;
    evaluation.availMemMB = signal.availMemMB;
    evaluation.baseReserveMB = signal.baseReserveMB;
    evaluation.memHeadroomMB = signal.availMemMB - signal.baseReserveMB;
    evaluation.runningBufferMB = runningBufferMB;
    evaluation.netFreeCores = signal.netFreeCores;
  }

  // Gate: paused is always a do-not-disturb state.
  if (signal && signal.state === "paused") return notAdmitted(evaluation, "paused", "勿扰中");

  const sessions = Array.isArray(host.sessions) ? host.sessions : [];
  const feedback = deriveObservedHostFeedback(sessions, now);

  // Feedback backoff lock derived from real observed sessions is a hard gate.
  if (feedback.phase === "backing_off" && feedback.backoffUntil !== null) {
    const remainingSec = Math.max(1, Math.ceil((feedback.backoffUntil - now) / 1000));
    return notAdmitted(evaluation, "backing_off", `退避中(${feedback.reason ?? "上次异常"},剩${remainingSec}s)`);
  }

  // Local reservations: pending memory buffers and a local 45s pacing timestamp.
  const activeReservations = getActiveHostReservations(context.reservations, host, now);
  const pendingReservationBufferMB = activeReservations.reduce((sum, reservation) => sum + TASK_MEMORY_BUFFER_MB[normalizeTaskWeight(reservation.taskWeight)], 0);
  const pendingTaskBufferMB = TASK_MEMORY_BUFFER_MB[context.taskWeight];
  evaluation.pendingBufferMB = pendingReservationBufferMB;
  evaluation.pendingTaskBufferMB = pendingTaskBufferMB;
  const observedDispatchAt = latestObservedDispatchAt(sessions, now);
  let lastDispatchAt: number | null = observedDispatchAt;
  for (const reservation of activeReservations) {
    if (lastDispatchAt === null || reservation.claimedAt > lastDispatchAt) lastDispatchAt = reservation.claimedAt;
  }
  const pacingRemainingMs = lastDispatchAt === null ? 0 : HOST_WARMUP_MS - (now - lastDispatchAt);

  const memoryFallback = signal !== null && signal.memoryBasis === "fallback-os-freemem";
  const cpuLabel = signal ? Math.round(signal.cpuAvg60s * 100) : 0;

  // Fresh native signals in cruise/full are rejected by the target's own autonomous verdict.
  if (signal && status === "valid" && !memoryFallback) {
    if (signal.state === "cruise") return notAdmitted(evaluation, "cruise", `巡航中(CPU ${cpuLabel}%)`);
    if (signal.state === "full") return notAdmitted(evaluation, "full", `饱和中(CPU ${cpuLabel}%)`);
  }

  // Feed-forward conservative degradation: missing, stale (including future/rollback/non-finite
  // clock) or os.freemem fallback memory may admit at most one task on a zero-running host.
  if (status !== "valid" || !signal || memoryFallback) {
    if (signal && memoryFallback && signal.state === "cruise") return notAdmitted(evaluation, "cruise", `巡航中(CPU ${cpuLabel}%)`);
    if (signal && memoryFallback && signal.state === "full") return notAdmitted(evaluation, "full", `饱和中(CPU ${cpuLabel}%)`);
    const prefix = memoryFallback ? "内存回退降级" : status === "stale" ? "指标过时降级" : "未装采集降级";
    if (runningCount !== 0) return notAdmitted(evaluation, "degraded", `${prefix}(${runningCount}在跑暂缓)`);
    if (pacingRemainingMs > 0) return notAdmitted(evaluation, "warming", `观察中(剩${Math.max(1, Math.ceil(pacingRemainingMs / 1000))}s)`);
    evaluation.elasticState = "degraded";
    evaluation.admitted = true;
    evaluation.eligible = true;
    evaluation.capacityAdmitted = true;
    evaluation.rankClass = 2;
    evaluation.reason = `${prefix}(0在跑可接1路)`;
    return evaluation;
  }

  // signal.state === "open" and fresh native signal from here on.
  const baseReserveMB = signal.baseReserveMB;
  const requiredMemMB = baseReserveMB + runningBufferMB + pendingReservationBufferMB + pendingTaskBufferMB;
  evaluation.requiredMemMB = requiredMemMB;
  if (!(signal.availMemMB > requiredMemMB)) {
    return notAdmitted(
      evaluation,
      "full",
      `内存留底线(可用${formatOneDecimal(signal.availMemMB / 1024)}GB/需要${formatOneDecimal(requiredMemMB / 1024)}GB，含基础保留${formatOneDecimal(baseReserveMB / 1024)}GB)`,
    );
  }
  const netFreeMemGB = Math.max(0, (signal.availMemMB - requiredMemMB) / 1024);
  const score = roundScore(signal.netFreeCores + netFreeMemGB);
  evaluation.netFreeMemGB = netFreeMemGB;
  evaluation.score = score;

  // An observed half-open probe session that is not yet running/idle occupies the single probe
  // slot: report half_open (not generic warming) until it stabilizes or fails.
  if (feedback.phase === "half_open" && feedback.probeInFlight) {
    return notAdmitted(evaluation, "half_open", "半开试探中(等待反馈)", 1);
  }
  if (pacingRemainingMs > 0) return notAdmitted(evaluation, "warming", `观察中(剩${Math.max(1, Math.ceil(pacingRemainingMs / 1000))}s)`);

  if (feedback.phase === "half_open") {
    evaluation.elasticState = "half_open";
    evaluation.admitted = true;
    evaluation.eligible = true;
    evaluation.capacityAdmitted = true;
    evaluation.rankClass = 1;
    evaluation.halfOpenProbe = true;
    evaluation.reason = `半开试探(净余${formatOneDecimal(signal.netFreeCores)}核/${formatOneDecimal(netFreeMemGB)}GB)`;
    return evaluation;
  }

  evaluation.elasticState = "open";
  evaluation.admitted = true;
  evaluation.eligible = true;
  evaluation.capacityAdmitted = true;
  evaluation.rankClass = 0;
  evaluation.reason = `可承接(净余${formatOneDecimal(signal.netFreeCores)}核/${formatOneDecimal(netFreeMemGB)}GB)`;
  return evaluation;
}

function compareGeneral(left: MutableEvaluation, right: MutableEvaluation): number {
  if (left.rankClass !== right.rankClass) return left.rankClass - right.rankClass;
  if (left.rankClass <= 1) {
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
  const taskWeight = normalizeTaskWeight(input?.taskWeight);
  const requireLocal = input?.requireLocal === true;
  const preferredRaw = input?.preferredServerId ?? input?.preferredTargetHost ?? "";
  const preferredServerId = typeof preferredRaw === "string" && preferredRaw.trim().length > 0 ? preferredRaw.trim() : undefined;
  const reservations = input?.reservations ?? null;
  const hostsInput = Array.isArray(input?.hosts) ? input.hosts : [];

  const evaluations = hostsInput.map((host) => evaluateHost(host, { now, taskWeight, reservations }));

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
export { buildHostTelemetrySignal, DEFAULT_HOST_ROLE, DEFAULT_TELEMETRY_TTL_MS, getHostRoleProfile };
export type { HostCapacityState, HostRole, HostTelemetrySignal };
