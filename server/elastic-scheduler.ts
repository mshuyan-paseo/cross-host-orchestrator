import {
  buildHostTelemetrySignal,
  DEFAULT_HOST_ROLE,
  DEFAULT_TELEMETRY_TTL_MS,
  getHostRoleProfile,
  hostTelemetrySignalSchema,
  type HostCapacityState,
  type HostRole,
  type HostTelemetrySignal,
} from "./host-telemetry.ts";
import { sanitizeErrorText } from "./sanitize.ts";

/**
 * R123 layer 2 — controller-side double-loop elastic scheduling engine.
 *
 * 100% deterministic pure functions: zero I/O, zero timers, zero randomness, no input mutation.
 *
 * Feed-forward loop: each target publishes a discrete capacity signal; the controller trusts it
 * only while fresh (now - sampledAt <= ttlMs) and only when state === "open". Missing/expired
 * signals degrade conservatively to at most one task on a zero-running host.
 *
 * Feedback loop: local pacing locks (45s observation after a dispatch) and local self-calibrated
 * exponential backoff (45s → 90s → 180s → cap 300s) with a one-probe half-open recovery.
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

export interface ElasticRunningTask {
  id?: string;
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
  telemetry?: unknown;
}

export interface HostFeedbackState {
  consecutiveDegradations: number;
  consecutiveFailures: number;
  backoffMs: number;
  backoffUntil: number | null;
  halfOpen: boolean;
  probeInFlight: boolean;
  reason: string | null;
  lastStartupMs?: number | null;
  lastFeedbackAt?: number | null;
  lastOutcome?: "degraded" | "recovered" | "dispatched" | null;
}

export type HostBackoffTable = Record<string, HostFeedbackState | undefined>;
export type HostPacingLockTable = Record<string, number | { lastDispatchedAt?: number | null; lastDispatchAt?: number | null; at?: number | null } | undefined>;

export interface ElasticScheduleInput {
  hosts: readonly ElasticHostInput[];
  now: number;
  preferredServerId?: string | null;
  preferredTargetHost?: string | null;
  taskWeight?: TaskWeight | string | null;
  requireLocal?: boolean;
  pacingLocks?: HostPacingLockTable | null;
  pacingLockTable?: HostPacingLockTable | null;
  feedback?: HostBackoffTable | null;
  feedbackTable?: HostBackoffTable | null;
  backoffTable?: HostBackoffTable | null;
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
  cpuCores?: number;
  cpuAvg60s?: number;
  availMemMB?: number;
  baseReserveMB?: number;
  memHeadroomMB?: number;
  runningBufferMB?: number;
  netFreeCores?: number;
  netFreeMemGB?: number;
  score?: number;
  /** Final verdict after requireLocal gating. */
  admitted: boolean;
  eligible: boolean;
  /** True only when the host passed the local capacity/memory/pacing gates before requireLocal. */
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

export type HostFeedbackEvent = {
  kind?: string;
  type?: string;
  outcome?: string;
  durationMs?: number;
  startupMs?: number;
  elapsedMs?: number;
  startupDurationMs?: number;
  statusCode?: number;
  status?: number;
  code?: number | string;
  ok?: boolean;
  success?: boolean;
  error?: unknown;
  reason?: string;
};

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

/** Σ running-task memory buffers. Unlisted/unlabelled/short-list remainder counts as heavy. */
export function computeRunningBufferMB(host: Pick<ElasticHostInput, "runningCount" | "running">): number {
  const runningCount = typeof host.runningCount === "number" && Number.isFinite(host.runningCount) && host.runningCount > 0 ? Math.floor(host.runningCount) : 0;
  if (runningCount === 0) return 0;
  const tasks = Array.isArray(host.running) ? host.running : [];
  let buffer = 0;
  for (let index = 0; index < runningCount; index += 1) {
    const task = index < tasks.length ? tasks[index] : undefined;
    buffer += TASK_MEMORY_BUFFER_MB[getRunningTaskWeight(task)];
  }
  return buffer;
}

/* -------------------------------------------------------------------------------------------- */
/* Feedback reducers (pure, immutable)                                                           */
/* -------------------------------------------------------------------------------------------- */

export function createHostFeedbackState(overrides: Partial<HostFeedbackState> = {}): HostFeedbackState {
  return {
    consecutiveDegradations: 0,
    consecutiveFailures: 0,
    backoffMs: 0,
    backoffUntil: null,
    halfOpen: false,
    probeInFlight: false,
    reason: null,
    lastStartupMs: null,
    lastFeedbackAt: null,
    lastOutcome: null,
    ...overrides,
  };
}

function backoffDurationFor(failures: number): number {
  if (failures <= 1) return HOST_BACKOFF_BASE_MS;
  if (failures === 2) return 90_000;
  if (failures === 3) return 180_000;
  return HOST_BACKOFF_MAX_MS;
}

function shortFeedbackReason(raw: string): string {
  let safe = "";
  try {
    safe = sanitizeErrorText(raw);
  } catch {
    safe = "";
  }
  safe = safe.replace(/[\r\n\t]+/g, " ").trim();
  if (safe.length === 0) return "派单失败";
  return Array.from(safe).slice(0, 24).join("");
}

type FeedbackClassification =
  | { action: "degrade"; reason: string; startupMs?: number }
  | { action: "recover"; startupMs?: number }
  | { action: "none" };

function classifyFeedback(event: HostFeedbackEvent | null | undefined): FeedbackClassification {
  if (!event || typeof event !== "object") return { action: "none" };
  const kindRaw = event.kind ?? event.type ?? event.outcome ?? "";
  const kind = typeof kindRaw === "string" ? kindRaw.trim().toLowerCase() : "";
  const durationCandidate = event.durationMs ?? event.startupMs ?? event.elapsedMs ?? event.startupDurationMs;
  const durationMs = typeof durationCandidate === "number" && Number.isFinite(durationCandidate) && durationCandidate >= 0 ? durationCandidate : null;
  const codeCandidate = event.statusCode ?? event.status ?? (typeof event.code === "number" ? event.code : typeof event.code === "string" ? Number(event.code) : undefined);
  const statusCode = typeof codeCandidate === "number" && Number.isFinite(codeCandidate) ? codeCandidate : undefined;
  const successKind = ["completed", "complete", "success", "normal", "recovered", "startup_ok", "ok"].includes(kind);
  const failureKind = ["dispatch_failed", "dispatch_error", "rate_limited", "error", "failed", "startup_slow", "degraded", "degenerated", "failure", "timeout"].includes(kind);
  const explicitSuccess = event.ok === true || event.success === true || successKind;
  const errorFlag =
    event.error === true ||
    (typeof event.error === "string" && event.error.length > 0) ||
    (event.error !== undefined && event.error !== null && event.error !== false);
  const explicitFailure = event.ok === false || event.success === false || errorFlag || failureKind || statusCode === 429 || (statusCode !== undefined && statusCode >= 400);

  if (durationMs !== null && durationMs > HOST_STARTUP_SLOW_THRESHOLD_MS) {
    return { action: "degrade", reason: `上次启动${Math.round(durationMs / 1000)}s`, startupMs: durationMs };
  }
  if (statusCode === 429 || kind === "rate_limited") {
    return { action: "degrade", reason: "429", ...(durationMs !== null ? { startupMs: durationMs } : {}) };
  }
  if (explicitFailure) {
    const reason = typeof event.reason === "string" && event.reason.trim().length > 0 ? shortFeedbackReason(event.reason) : statusCode !== undefined ? `启动失败(${statusCode})` : "派单失败";
    return { action: "degrade", reason, ...(durationMs !== null ? { startupMs: durationMs } : {}) };
  }
  if (explicitSuccess || durationMs !== null) {
    return { action: "recover", ...(durationMs !== null ? { startupMs: durationMs } : {}) };
  }
  return { action: "none" };
}

/** Single-host feedback reducer. Success while a backoff window is still active is ignored. */
export function reduceHostFeedback(previous: HostFeedbackState | undefined, event: HostFeedbackEvent | null | undefined, now: number): HostFeedbackState {
  const prev = previous ?? createHostFeedbackState();
  const classified = classifyFeedback(event);
  if (classified.action === "none") return prev;
  if (classified.action === "recover") {
    if (prev.backoffUntil !== null && now < prev.backoffUntil) return prev;
    return createHostFeedbackState({
      lastFeedbackAt: now,
      lastOutcome: "recovered",
      lastStartupMs: classified.startupMs ?? null,
    });
  }
  const failures = Math.max(0, prev.consecutiveDegradations) + 1;
  const backoffMs = backoffDurationFor(failures);
  return createHostFeedbackState({
    consecutiveDegradations: failures,
    consecutiveFailures: failures,
    backoffMs,
    backoffUntil: now + backoffMs,
    halfOpen: false,
    probeInFlight: false,
    reason: classified.reason,
    lastStartupMs: classified.startupMs ?? prev.lastStartupMs ?? null,
    lastFeedbackAt: now,
    lastOutcome: "degraded",
  });
}

/** Table-level feedback reducer: returns a new table and never mutates the input table. */
export function applyHostFeedback(table: HostBackoffTable | null | undefined, serverId: string, event: HostFeedbackEvent | null | undefined, now: number): HostBackoffTable {
  const source = table ?? {};
  const next = reduceHostFeedback(source[serverId], event, now);
  if (next === source[serverId]) return { ...source };
  return { ...source, [serverId]: next };
}

export const recordHostFeedback = applyHostFeedback;

/** Record one explicit dispatch in the local pacing table; returns a new table. */
export function recordHostDispatch(pacingLocks: HostPacingLockTable | null | undefined, serverId: string, now: number): HostPacingLockTable {
  return { ...(pacingLocks ?? {}), [serverId]: now };
}

/**
 * Record one explicit dispatch in both local tables. A half-open host gets exactly one probe
 * marked in flight; a healthy host only refreshes its 45s pacing timestamp.
 */
export function recordElasticDispatch(
  state: { pacingLocks?: HostPacingLockTable | null; feedback?: HostBackoffTable | null } | null | undefined,
  serverId: string,
  now: number,
): { pacingLocks: HostPacingLockTable; feedback: HostBackoffTable } {
  const pacingLocks = recordHostDispatch(state?.pacingLocks, serverId, now);
  const feedback: HostBackoffTable = { ...(state?.feedback ?? {}) };
  const current = feedback[serverId];
  if (current) {
    const expiredHalfOpen = current.backoffUntil !== null && now >= current.backoffUntil;
    if ((current.halfOpen || expiredHalfOpen) && !current.probeInFlight) {
      feedback[serverId] = { ...current, halfOpen: true, probeInFlight: true, lastOutcome: "dispatched", lastFeedbackAt: now };
    }
  }
  return { pacingLocks, feedback };
}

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

function pacingTimestamp(table: HostPacingLockTable | null | undefined, serverId: string): number | null {
  const raw = table?.[serverId];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (raw && typeof raw === "object") {
    for (const key of ["lastDispatchedAt", "lastDispatchAt", "at"] as const) {
      const value = raw[key];
      if (typeof value === "number" && Number.isFinite(value)) return value;
    }
  }
  return null;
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

function evaluateHost(host: ElasticHostInput, context: { now: number; pacingLocks?: HostPacingLockTable | null; feedback?: HostBackoffTable | null }): MutableEvaluation {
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

  // Strict validation on every evaluation: forged extra fields / wrong host are never trusted.
  const parsedSignal = host.telemetry === undefined || host.telemetry === null ? null : hostTelemetrySignalSchema.safeParse(host.telemetry);
  const signal: HostTelemetrySignal | null = parsedSignal && parsedSignal.success && parsedSignal.data.serverId === serverId ? parsedSignal.data : null;
  const age = signal ? context.now - signal.sampledAt : Number.POSITIVE_INFINITY;
  const fresh = signal !== null && age <= signal.ttlMs;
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

  // Feedback backoff lock is a hard gate before capacity trust.
  const feedback = context.feedback?.[serverId];
  const backoffRemaining = feedback && feedback.backoffUntil !== null ? feedback.backoffUntil - context.now : 0;
  if (feedback && feedback.backoffUntil !== null && context.now < feedback.backoffUntil) {
    const remainingSec = Math.max(1, Math.ceil(backoffRemaining / 1000));
    return notAdmitted(evaluation, "backing_off", `退避中(${feedback.reason ?? "上次异常"},剩${remainingSec}s)`);
  }

  const cpuLabel = signal ? Math.round(signal.cpuAvg60s * 100) : 0;

  // Feed-forward loop: missing / expired telemetry degrades conservatively to one zero-running task.
  if (status !== "valid" || !signal) {
    const prefix = status === "stale" ? "指标过时降级" : "未装采集降级";
    if (runningCount !== 0) return notAdmitted(evaluation, "degraded", `${prefix}(${runningCount}在跑暂缓)`);
    const lastDispatch = pacingTimestamp(context.pacingLocks, serverId);
    if (lastDispatch !== null) {
      const remaining = HOST_WARMUP_MS - (context.now - lastDispatch);
      if (remaining > 0) return notAdmitted(evaluation, "warming", `观察中(剩${Math.max(1, Math.ceil(remaining / 1000))}s)`);
    }
    evaluation.elasticState = "degraded";
    evaluation.admitted = true;
    evaluation.eligible = true;
    evaluation.capacityAdmitted = true;
    evaluation.rankClass = 2;
    evaluation.reason = `${prefix}(0在跑可接1路)`;
    return evaluation;
  }

  if (signal.state === "cruise") return notAdmitted(evaluation, "cruise", `巡航中(CPU ${cpuLabel}%)`);
  if (signal.state === "full") return notAdmitted(evaluation, "full", `饱和中(CPU ${cpuLabel}%)`);

  // signal.state === "open" and fresh from here on.
  const headroomMB = signal.availMemMB - signal.baseReserveMB;
  if (!(signal.availMemMB > signal.baseReserveMB + runningBufferMB)) {
    return notAdmitted(evaluation, "full", `内存留底线(余${formatOneDecimal(headroomMB / 1024)}GB<${formatOneDecimal(runningBufferMB / 1024)}GB)`);
  }
  const netFreeMemGB = Math.max(0, (signal.availMemMB - signal.baseReserveMB - runningBufferMB) / 1024);
  const score = roundScore(signal.netFreeCores + netFreeMemGB);
  evaluation.netFreeMemGB = netFreeMemGB;
  evaluation.score = score;

  const lastDispatch = pacingTimestamp(context.pacingLocks, serverId);
  if (lastDispatch !== null) {
    const remaining = HOST_WARMUP_MS - (context.now - lastDispatch);
    if (remaining > 0) return notAdmitted(evaluation, "warming", `观察中(剩${Math.max(1, Math.ceil(remaining / 1000))}s)`);
  }

  const halfOpen = feedback ? feedback.halfOpen === true || (feedback.backoffUntil !== null && context.now >= feedback.backoffUntil) : false;
  if (halfOpen) {
    if (feedback?.probeInFlight === true) {
      return notAdmitted(evaluation, "half_open", "半开试探中(等待反馈)", 1);
    }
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
  const now = typeof input?.now === "number" && Number.isFinite(input.now) ? input.now : 0;
  const taskWeight = normalizeTaskWeight(input?.taskWeight);
  const requireLocal = input?.requireLocal === true;
  const preferredRaw = input?.preferredServerId ?? input?.preferredTargetHost ?? "";
  const preferredServerId = typeof preferredRaw === "string" && preferredRaw.trim().length > 0 ? preferredRaw.trim() : undefined;
  const pacingLocks = input?.pacingLocks ?? input?.pacingLockTable ?? null;
  const feedback = input?.feedback ?? input?.feedbackTable ?? input?.backoffTable ?? null;
  const hostsInput = Array.isArray(input?.hosts) ? input.hosts : [];

  const evaluations = hostsInput.map((host) => evaluateHost(host, { now, pacingLocks, feedback }));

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
    now,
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
export { DEFAULT_HOST_ROLE, getHostRoleProfile };
export { buildHostTelemetrySignal, DEFAULT_TELEMETRY_TTL_MS };
export type { HostCapacityState, HostRole, HostTelemetrySignal };
