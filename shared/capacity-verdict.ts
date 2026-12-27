import { getHostRoleProfile, type HostRole } from "./scheduler-policy.ts";
import {
  classifyCpuColor,
  classifyMemoryColor,
  computeCapacityBars,
  floorOneDecimal,
  floorPercent,
  formatFloorOneDecimal,
  judgeHostCapacity,
  R196_CAPACITY_THRESHOLDS,
  type CapacityCoreVerdictCode,
  type CapacityJudgment,
  type CapacityMetricColor,
} from "./capacity-judge.ts";

export {
  classifyCpuColor,
  classifyMemoryColor,
  computeCapacityBars,
  floorOneDecimal,
  floorPercent,
  formatFloorOneDecimal,
  judgeHostCapacity,
  R196_CAPACITY_THRESHOLDS,
};
export type { CapacityCoreVerdictCode, CapacityJudgment, CapacityMetricColor };

/**
 * R188/R196 — browser-safe single authority for the host capacity verdict shown in the UI.
 *
 * Pure data + deterministic rules only (zero I/O, zero timers, zero React).
 * Both evaluateHost (shared/elastic-scheduler.ts) and this module call the exact same
 * shared/capacity-judge.ts authority so display colours, reasons, bars, list_host_load,
 * claim:true, doorbell waitKey and recommendedOrder can never diverge.
 */

export type CapacityTaskWeight = "heavy" | "normal" | "light";
export type CapacityVerdictCode =
  | "ok"
  | "small_only"
  | "wait"
  | "red"
  | "backing_off"
  | "probing"
  | "paused"
  | "controller"
  | "offline"
  | "unknown";
export type CapacityVerdictTone = "ok" | "warning" | "danger" | "muted";

export const CAPACITY_TASK_WEIGHTS: readonly CapacityTaskWeight[] = Object.freeze(["heavy", "normal", "light"]);

export const CAPACITY_VERDICT_LABELS: Readonly<Record<CapacityVerdictCode, string>> = Object.freeze({
  ok: "可承接",
  small_only: "仅小任务",
  wait: "稍后再派",
  red: "不可承接",
  backing_off: "退避中",
  probing: "试探中",
  paused: "已暂停接单",
  controller: "主控机",
  offline: "离线",
  unknown: "未知",
});

/** Structured, read-only trigger record attached by evaluateHost to every valid-signal verdict. */
export interface CapacityLimitSignals {
  /** CPU is (one of) the resources limiting this evaluation. */
  readonly cpu: boolean;
  /** Memory is (one of) the resources limiting this evaluation. */
  readonly memory: boolean;
  /** Restriction comes from sustained 60s CPU remaining below normal. */
  readonly cpuSustained: boolean;
  /** Deprecated burst trigger (always false in R196; 5s instantaneous spikes never trigger UI colour/cooling). */
  readonly cpuBurst: boolean;
  /** Red memory condition (<40% and (<10% or <3GB)). */
  readonly memoryBottomLine: boolean;
  /** Yellow memory condition (<40%, not red, and not (>=20% && >=5GB)). */
  readonly memoryAlert: boolean;
}

export const EMPTY_CAPACITY_LIMIT: CapacityLimitSignals = Object.freeze({
  cpu: false,
  memory: false,
  cpuSustained: false,
  cpuBurst: false,
  memoryBottomLine: false,
  memoryAlert: false,
});

/** Structural view of one evaluateHost output; every numeric field mirrors the engine verbatim. */
export interface CapacityRawEvaluation {
  readonly taskWeight?: CapacityTaskWeight;
  readonly admitted: boolean;
  readonly elasticState: string;
  readonly telemetryStatus?: string;
  readonly reason: string;
  readonly cpuCores?: number;
  readonly cpuAvg60s?: number;
  readonly cpuShortRatio?: number;
  readonly availMemMB?: number;
  readonly totalMemMB?: number;
  readonly baseReserveMB?: number;
  readonly runningBufferMB?: number;
  readonly pendingBufferMB?: number;
  readonly pendingTaskBufferMB?: number;
  readonly pendingReservationCores?: number;
  readonly activeReservedMemMB?: number;
  readonly activeReservedCores?: number;
  readonly requiredMemMB?: number;
  readonly virtualMemMB?: number;
  readonly virtualCores?: number;
  readonly projectedMemAvailMB?: number;
  readonly projectedCpu60s?: number;
  readonly projectedCpuPeak?: number;
  readonly inAlertZone?: boolean;
  readonly needCooldown?: boolean;
  readonly netFreeCores?: number;
  readonly netFreeMemGB?: number;
  readonly score?: number;
  readonly hostRole?: HostRole;
  readonly cpuColor?: CapacityMetricColor;
  readonly memoryColor?: CapacityMetricColor;
  readonly verdictCode?: CapacityCoreVerdictCode;
  readonly recentDispatchRemainingMs?: number;
  readonly capacityLimit?: CapacityLimitSignals;
  readonly localBlocked?: boolean;
}

export interface CapacityEvaluationBundle {
  readonly heavy: CapacityRawEvaluation;
  readonly normal: CapacityRawEvaluation;
  readonly light: CapacityRawEvaluation;
}

export interface CapacityVerdictInput {
  readonly evaluations?: Partial<Record<CapacityTaskWeight, CapacityRawEvaluation | null>> | null;
  readonly isController?: boolean;
  readonly offline?: boolean;
  readonly paused?: boolean;
  readonly unknown?: boolean;
  readonly facts?: CapacityMetricFacts | null;
}

export interface CapacityVerdict {
  readonly code: CapacityVerdictCode;
  readonly label: string;
  readonly tone: CapacityVerdictTone;
  readonly primaryWeight: CapacityTaskWeight | null;
  readonly reasonText: string | null;
  /** Independent CPU remaining colour (only from true 60s average remaining). */
  readonly cpuColor: CapacityMetricColor;
  /** Independent physical memory remaining colour (never bleeds from CPU/status). */
  readonly memoryColor: CapacityMetricColor;
  /** Single-source dispatch eligibility: true only for ok / small_only. */
  readonly canDispatch: boolean;
  /** Real remaining ms of active 20s dispatch insufficiency cooldown (0 when not cooling). */
  readonly recentDispatchRemainingMs: number;
  readonly cpuTriggered: boolean;
  readonly memoryTriggered: boolean;
  readonly burst: boolean;
  readonly reservedCores: number;
  readonly reservedMemMB: number;
}

/** The only mapping from verdict code to tone. Green only for ok; red only for hard red. */
export const CAPACITY_VERDICT_TONES: Readonly<Record<CapacityVerdictCode, CapacityVerdictTone>> = Object.freeze({
  ok: "ok",
  small_only: "warning",
  wait: "warning",
  red: "danger",
  backing_off: "warning",
  probing: "warning",
  paused: "warning",
  controller: "muted",
  offline: "muted",
  unknown: "muted",
});

function verdictOf(
  code: CapacityVerdictCode,
  primaryWeight: CapacityTaskWeight | null,
  reasonText: string | null,
  extra: Partial<
    Pick<
      CapacityVerdict,
      "cpuColor" | "memoryColor" | "canDispatch" | "recentDispatchRemainingMs" | "cpuTriggered" | "memoryTriggered" | "burst" | "reservedCores" | "reservedMemMB"
    >
  > = {},
): CapacityVerdict {
  const cpuColor: CapacityMetricColor = extra.cpuColor ?? "normal";
  const memoryColor: CapacityMetricColor = extra.memoryColor ?? "normal";
  const canDispatch = extra.canDispatch ?? (code === "ok" || code === "small_only");
  const cpuTriggered = extra.cpuTriggered ?? (cpuColor !== "normal");
  const memoryTriggered = extra.memoryTriggered ?? (memoryColor !== "normal");
  return Object.freeze({
    code,
    label: CAPACITY_VERDICT_LABELS[code],
    tone: CAPACITY_VERDICT_TONES[code],
    primaryWeight,
    reasonText,
    cpuColor,
    memoryColor,
    canDispatch,
    recentDispatchRemainingMs: finiteNonNegative(extra.recentDispatchRemainingMs),
    cpuTriggered,
    memoryTriggered,
    burst: false,
    reservedCores: finiteNonNegative(extra.reservedCores),
    reservedMemMB: finiteNonNegative(extra.reservedMemMB),
  });
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function capacityPercentText(ratio: number | null | undefined): string {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return "0%";
  return `${floorPercent((1 - Math.max(0, Math.min(1, ratio))) * 100)}%`;
}

function formatR196ReasonFromFields(input: {
  verdictCode: CapacityCoreVerdictCode;
  cpuColor: CapacityMetricColor;
  memoryColor: CapacityMetricColor;
  cpuAvg60s?: number | null;
  availMemMB?: number | null;
  recentDispatchRemainingMs?: number;
}): string | null {
  if (input.verdictCode === "ok") return null;
  const parts: string[] = [];
  if (input.cpuColor !== "normal" && typeof input.cpuAvg60s === "number" && Number.isFinite(input.cpuAvg60s)) {
    const cpuPct = floorPercent((1 - Math.max(0, Math.min(1, input.cpuAvg60s))) * 100);
    parts.push(`CPU 仅剩 ${cpuPct}%`);
  }
  if (input.memoryColor !== "normal" && typeof input.availMemMB === "number" && Number.isFinite(input.availMemMB)) {
    parts.push(`内存仅剩 ${formatFloorOneDecimal(input.availMemMB / 1024)}GB`);
  }
  const remMs = finiteNonNegative(input.recentDispatchRemainingMs);
  if (input.verdictCode !== "red" && remMs > 0) {
    parts.push(`刚派出任务，约 ${Math.max(1, Math.ceil(remMs / 1000))} 秒后再看`);
  }
  return parts.length > 0 ? parts.join("；") : null;
}

/**
 * User-facing reason generated from the single R196 authority. Never outputs old misleading
 * copy like "CPU 剩余持续偏低" or "可用内存接近保留线".
 */
export function deriveCapacityReasonText(
  evaluation: CapacityRawEvaluation | null | undefined,
  facts?: CapacityMetricFacts | null,
): string | null {
  if (!evaluation) return null;
  if (evaluation.elasticState === "paused") return "已暂停接单，暂不派发新任务";
  if (evaluation.elasticState === "backing_off") return "上次任务异常，正在退避";
  if (evaluation.elasticState === "offline") return "主机离线，无法读取资源";
  if (evaluation.elasticState === "half_open") return "半开试探中，仅放行一路探针";
  if (evaluation.elasticState === "dsh_busy") return "有 DSH 任务在运行";
  if (evaluation.elasticState === "degraded") return "指标未就绪或已过期";
  if (evaluation.elasticState === "error") return "运行计数不可用";
  if (evaluation.elasticState === "truncated") return "会话计数不完整";

  const cpuAvg = finiteNumber(evaluation.cpuAvg60s) ?? finiteNumber(facts?.cpuAvg60s);
  const availMB = finiteNumber(evaluation.availMemMB) ?? finiteNumber(facts?.availMemMB);
  const totalMB = finiteNumber(evaluation.totalMemMB) ?? finiteNumber(facts?.totalMemMB);
  const cpuColor: CapacityMetricColor =
    evaluation.cpuColor ??
    (cpuAvg !== null ? classifyCpuColor((1 - Math.max(0, Math.min(1, cpuAvg))) * 100) : evaluation.capacityLimit?.cpu ? (evaluation.elasticState === "full" ? "red" : "yellow") : "normal");
  const memoryColor: CapacityMetricColor =
    evaluation.memoryColor ??
    (availMB !== null ? classifyMemoryColor(availMB, totalMB) : evaluation.capacityLimit?.memory ? (evaluation.capacityLimit.memoryBottomLine ? "red" : "yellow") : "normal");
  const verdictCode: CapacityCoreVerdictCode =
    evaluation.verdictCode ??
    (cpuColor === "red" || memoryColor === "red" || evaluation.elasticState === "full"
      ? "red"
      : evaluation.elasticState === "warming" || (cpuAvg !== null && (1 - cpuAvg) * 100 + 1e-9 < 30)
        ? "wait"
        : cpuColor === "yellow" || memoryColor === "yellow" || evaluation.elasticState === "cruise"
          ? "small_only"
          : "ok");

  const structured = formatR196ReasonFromFields({
    verdictCode,
    cpuColor,
    memoryColor,
    cpuAvg60s: cpuAvg,
    availMemMB: availMB,
    recentDispatchRemainingMs: evaluation.recentDispatchRemainingMs,
  });
  if (structured) return structured;
  if (verdictCode === "ok") return null;
  if (evaluation.capacityLimit?.cpu && evaluation.capacityLimit?.memory) return "CPU 与内存剩余不足";
  if (evaluation.capacityLimit?.cpu) return "CPU 剩余不足";
  if (evaluation.capacityLimit?.memory) return "内存剩余不足";
  return evaluation.reason.trim().length > 0 ? evaluation.reason : null;
}

function realColorsFor(
  evals: Partial<Record<CapacityTaskWeight, CapacityRawEvaluation | null>> | null | undefined,
  facts: CapacityMetricFacts | null | undefined,
): { cpuColor: CapacityMetricColor; memoryColor: CapacityMetricColor } {
  const source = evals?.heavy ?? evals?.normal ?? evals?.light ?? null;
  const cpuAvg = finiteNumber(source?.cpuAvg60s) ?? finiteNumber(facts?.cpuAvg60s);
  const availMB = finiteNumber(source?.availMemMB) ?? finiteNumber(facts?.availMemMB);
  const totalMB = finiteNumber(source?.totalMemMB) ?? finiteNumber(facts?.totalMemMB);
  const cpuColor: CapacityMetricColor =
    source?.cpuColor ?? (cpuAvg !== null ? classifyCpuColor((1 - Math.max(0, Math.min(1, cpuAvg))) * 100) : "normal");
  const memoryColor: CapacityMetricColor =
    source?.memoryColor ?? (availMB !== null ? classifyMemoryColor(availMB, totalMB) : "normal");
  return { cpuColor, memoryColor };
}

function evaluationReservations(
  evals: Partial<Record<CapacityTaskWeight, CapacityRawEvaluation | null>> | null | undefined,
): { reservedCores: number; reservedMemMB: number } {
  const source = evals?.heavy ?? evals?.normal ?? evals?.light ?? null;
  const reservedCores =
    source?.activeReservedCores !== undefined
      ? finiteNonNegative(source.activeReservedCores)
      : finiteNonNegative(source?.pendingReservationCores);
  const reservedMemMB =
    source?.activeReservedMemMB !== undefined
      ? finiteNonNegative(source.activeReservedMemMB)
      : finiteNonNegative(source?.pendingBufferMB);
  return { reservedCores, reservedMemMB };
}

/**
 * R196 verdict selection:
 *  1. Special states (offline, unknown/degraded/error/truncated, controller, paused, backing_off,
 *     probing) keep their dedicated status and canDispatch=false; paused/backing_off/probing still
 *     colour CPU and memory strictly from their true remaining values (never from the status itself).
 *  2. Normal hosts consume the single R196 verdict produced by evaluateHost (red > wait > small_only > ok).
 */
export function selectCapacityVerdict(input: CapacityVerdictInput): CapacityVerdict {
  const evals = input?.evaluations ?? null;
  const heavy = evals?.heavy ?? null;
  const normal = evals?.normal ?? null;
  const light = evals?.light ?? null;
  const facts = input?.facts ?? null;
  const reservations = evaluationReservations(evals);

  const quietSpecial = (code: CapacityVerdictCode, reason: string | null) =>
    verdictOf(code, null, reason, {
      ...reservations,
      cpuColor: "normal",
      memoryColor: "normal",
      canDispatch: false,
      cpuTriggered: false,
      memoryTriggered: false,
    });

  if (input?.offline === true) return quietSpecial("offline", "主机离线，无法读取资源");
  if (input?.unknown === true || !heavy || !normal || !light) return quietSpecial("unknown", "指标未就绪或已过期");
  if (heavy.elasticState === "offline") return quietSpecial("offline", "主机离线，无法读取资源");
  if (heavy.elasticState === "degraded" || heavy.elasticState === "error" || heavy.elasticState === "truncated") {
    const reason = deriveCapacityReasonText(heavy, facts);
    return quietSpecial("unknown", reason ?? "指标未就绪或已过期");
  }

  const realColors = realColorsFor(evals, facts);

  if (input?.isController === true) {
    return verdictOf("controller", null, "本机为主控，不参与派单", {
      ...reservations,
      cpuColor: realColors.cpuColor,
      memoryColor: realColors.memoryColor,
      canDispatch: false,
    });
  }
  if (heavy.elasticState === "paused" || input?.paused === true) {
    return verdictOf("paused", null, "已暂停接单，暂不派发新任务", {
      ...reservations,
      cpuColor: realColors.cpuColor,
      memoryColor: realColors.memoryColor,
      canDispatch: false,
    });
  }
  if (heavy.elasticState === "backing_off" || normal.elasticState === "backing_off" || light.elasticState === "backing_off") {
    return verdictOf("backing_off", null, "上次任务异常，正在退避", {
      ...reservations,
      cpuColor: realColors.cpuColor,
      memoryColor: realColors.memoryColor,
      canDispatch: false,
    });
  }
  if (heavy.elasticState === "half_open" || normal.elasticState === "half_open" || light.elasticState === "half_open") {
    return verdictOf("probing", null, "半开试探中，仅放行一路探针", {
      ...reservations,
      cpuColor: realColors.cpuColor,
      memoryColor: realColors.memoryColor,
      canDispatch: false,
    });
  }

  // Authoritative path: evaluateHost already ran judgeHostCapacity and stamped verdictCode/colors.
  const authored = heavy.verdictCode ?? light.verdictCode ?? normal.verdictCode ?? null;
  if (authored !== null) {
    const primaryWeight: CapacityTaskWeight = authored === "ok" || authored === "small_only" ? "heavy" : "light";
    const source = primaryWeight === "heavy" ? heavy : light;
    const recentMs = finiteNonNegative(source.recentDispatchRemainingMs ?? heavy.recentDispatchRemainingMs ?? light.recentDispatchRemainingMs);
    const reasonText = authored === "ok" ? null : deriveCapacityReasonText(source, facts);
    return verdictOf(authored, primaryWeight, reasonText, {
      ...reservations,
      cpuColor: realColors.cpuColor,
      memoryColor: realColors.memoryColor,
      canDispatch: authored === "ok" || authored === "small_only",
      recentDispatchRemainingMs: authored === "red" ? 0 : recentMs,
    });
  }

  // Legacy synthetic evaluation fallback (unit tests passing raw { admitted, elasticState, capacityLimit } without verdictCode).
  if (heavy.admitted === true) {
    return verdictOf("ok", "heavy", null, {
      ...reservations,
      cpuColor: realColors.cpuColor,
      memoryColor: realColors.memoryColor,
      canDispatch: true,
    });
  }
  if (normal.admitted === true || light.admitted === true) {
    const fallbackCpu: CapacityMetricColor =
      realColors.cpuColor !== "normal" ? realColors.cpuColor : heavy.capacityLimit?.cpu ? "yellow" : "normal";
    const fallbackMem: CapacityMetricColor =
      realColors.memoryColor !== "normal" ? realColors.memoryColor : heavy.capacityLimit?.memory ? "yellow" : "normal";
    return verdictOf("small_only", "heavy", deriveCapacityReasonText(heavy, facts), {
      ...reservations,
      cpuColor: fallbackCpu,
      memoryColor: fallbackMem,
      canDispatch: true,
    });
  }
  if (light.elasticState === "warming") {
    const fallbackCpu: CapacityMetricColor =
      realColors.cpuColor !== "normal" ? realColors.cpuColor : light.capacityLimit?.cpu ? "yellow" : "normal";
    const fallbackMem: CapacityMetricColor =
      realColors.memoryColor !== "normal" ? realColors.memoryColor : light.capacityLimit?.memory ? "yellow" : "normal";
    return verdictOf("wait", "light", deriveCapacityReasonText(light, facts), {
      ...reservations,
      cpuColor: fallbackCpu,
      memoryColor: fallbackMem,
      canDispatch: false,
      recentDispatchRemainingMs: finiteNonNegative(light.recentDispatchRemainingMs),
    });
  }
  const fallbackCpu: CapacityMetricColor =
    realColors.cpuColor !== "normal" ? realColors.cpuColor : light.capacityLimit?.cpu ? "red" : "normal";
  const fallbackMem: CapacityMetricColor =
    realColors.memoryColor !== "normal"
      ? realColors.memoryColor
      : light.capacityLimit?.memory
        ? light.capacityLimit.memoryBottomLine
          ? "red"
          : "yellow"
        : "normal";
  return verdictOf("red", "light", deriveCapacityReasonText(light, facts), {
    ...reservations,
    cpuColor: fallbackCpu,
    memoryColor: fallbackMem,
    canDispatch: false,
  });
}

/* --------------------------------------------------------------------------------------------- */
/* Display metrics derived from the same evaluation facts (no independent thresholds)           */
/* --------------------------------------------------------------------------------------------- */

export const CAPACITY_WINDOW_MS = 60_000;

export interface CapacityMetricFacts {
  readonly role?: HostRole | string | null;
  readonly totalMemMB?: number | null;
  readonly availMemMB?: number | null;
  readonly memPercent?: number | null;
  readonly baseReserveMB?: number | null;
  readonly cpuCores?: number | null;
  readonly cpuAvg60s?: number | null;
  /** Short-window ratio (facts.cpuUsageRatio); used only when cpuAvg60s is genuinely absent. */
  readonly cpuUsageRatio?: number | null;
  readonly cpuShortRatio?: number | null;
  readonly cpuAvg60sSpanMs?: number | null;
}

export interface CapacityMetrics {
  /** Displayed CPU usage ratio: 60s average when available, otherwise the honest short-window fallback. */
  readonly cpuRatio: number | null;
  /** Legacy used percentage (kept for existing tool consumers). Display uses remainingCpuPercent. */
  readonly cpuPercent: number | null;
  /** R196 floored remaining CPU percent: floor((1 - cpuRatio) * 100). */
  readonly remainingCpuPercent: number | null;
  readonly cpuSource: "avg60s" | "fallback-short" | "unavailable";
  readonly cpuSpanMs: number | null;
  readonly cpuSpanSeconds: number | null;
  /** True when a real 60s average exists but measured coverage is still under 60s. */
  readonly cpuPartialWindow: boolean;
  /** True when UI must append the muted "*" marker (partial window or legacy fallback). */
  readonly cpuStar: boolean;
  readonly cpuStarReason: string | null;
  readonly cpuShortRatio: number | null;
  /** Instantaneous short-window CPU usage percent (legacy read-only fact). */
  readonly instantaneousCpuPercent: number | null;
  /** R196 floored remaining instantaneous CPU percent (accessibility only; never drives colour/cooling). */
  readonly instantaneousRemainingCpuPercent: number | null;
  readonly admitCpuThreshold: number;
  readonly cpuCores: number | null;
  /** Legacy used-pressure fraction 0..1 (kept for backward compatibility). */
  readonly cpuBarFraction: number | null;
  /** Legacy used-scale light-gray reservation segment (kept for backward compatibility). */
  readonly reservedCpuBarFraction: number;
  /** R196 expanded CPU bar total length: true remaining fraction clamp01(1 - cpuRatio). */
  readonly cpuRemainingFraction: number | null;
  /** R196 solid segment = max(0, cpuRemainingFraction - reservedCpuSegment). */
  readonly netCpuRemaining: number;
  /** R196 light-gray reservation segment inside total length: min(total, reservedCores / cpuCores). */
  readonly reservedCpuSegment: number;
  readonly totalMemMB: number | null;
  readonly availMemMB: number | null;
  /** R196 physical available memory in GB (exact float, no 3GB pre-deduction). */
  readonly availMemGB: number | null;
  /** R196 displayed physical available memory in GB, floored to 1 decimal place (e.g. 2.99 -> 2.9). */
  readonly displayAvailMemGB: number | null;
  /** Current memory usage percentage (legacy used value). */
  readonly memPercent: number | null;
  /** R196 floored physical remaining memory percent: floor((availMemMB / totalMemMB) * 100). */
  readonly remainingMemPercent: number | null;
  readonly baseReserveMB: number;
  readonly usableMemMB: number;
  /** Legacy net available after baseReserveMB (kept for backward compatibility). */
  readonly availableAfterReserveMB: number;
  readonly availableAfterReserveGB: number;
  /** Legacy used-pressure fraction 0..1 (kept for backward compatibility). */
  readonly memoryBarFraction: number | null;
  /** Legacy used-scale light-gray reservation segment (kept for backward compatibility). */
  readonly reservedMemBarFraction: number;
  /** R196 expanded memory bar total length: physical remaining fraction availMemMB / totalMemMB. */
  readonly memRemainingFraction: number | null;
  /** R196 solid segment = max(0, memRemainingFraction - reservedMemSegment). */
  readonly netMemRemaining: number;
  /** R196 light-gray reservation segment inside total length: min(total, reservedMemMB / totalMemMB). */
  readonly reservedMemSegment: number;
  readonly reservedCores: number;
  readonly reservedMemMB: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Build displayed numbers and bars from real facts plus the single verdict.
 *  - Every displayed percentage and expanded GB value is floored;
 *  - Expanded memory shows physical available GB (no 3GB pre-deduction);
 *  - Expanded bar total length equals true remaining fraction; reservation gray sits inside total.
 */
export function buildCapacityMetrics(facts: CapacityMetricFacts, verdict: CapacityVerdict): CapacityMetrics {
  const profile = getHostRoleProfile(facts.role);
  const avgRaw = finiteNumber(facts.cpuAvg60s);
  const avg = avgRaw !== null && avgRaw >= 0 && avgRaw <= 1 ? avgRaw : null;
  const shortRaw = finiteNumber(facts.cpuShortRatio) ?? finiteNumber(facts.cpuUsageRatio);
  const short = shortRaw !== null && shortRaw >= 0 && shortRaw <= 1 ? shortRaw : null;
  const source: CapacityMetrics["cpuSource"] = avg !== null ? "avg60s" : short !== null ? "fallback-short" : "unavailable";
  const ratio = source === "avg60s" ? avg : source === "fallback-short" ? short : null;
  const spanRaw = finiteNumber(facts.cpuAvg60sSpanMs);
  const span = source === "avg60s" && spanRaw !== null && spanRaw >= 0 ? Math.round(spanRaw) : null;
  const partial = source === "avg60s" && span !== null && span < CAPACITY_WINDOW_MS;
  const spanSeconds = span !== null ? Math.max(1, Math.round(span / 1000)) : null;
  const star = source === "fallback-short" || partial;
  const starReason =
    source === "fallback-short"
      ? "旧版主机未上报 60 秒平均，CPU 剩余显示的是短窗值"
      : partial && spanSeconds !== null
        ? `CPU 剩余平均已统计 ${spanSeconds} 秒，不足 60 秒`
        : null;

  const cpuPercent = ratio !== null ? Math.round(ratio * 100) : null;
  const remainingCpuPercent = ratio !== null ? floorPercent((1 - ratio) * 100) : null;
  const instantaneous = short !== null ? Math.round(short * 100) : null;
  const instantaneousRemainingCpuPercent = short !== null ? floorPercent((1 - short) * 100) : null;
  const coresRaw = finiteNumber(facts.cpuCores);
  const cpuCores = coresRaw !== null && coresRaw > 0 ? coresRaw : null;
  const admit = profile.admitThreshold;
  const cpuBarFraction = ratio !== null && admit > 0 ? clamp01(ratio / admit) : null;
  const reservedCores = finiteNonNegative(verdict.reservedCores);
  const rawReservedCpu = cpuCores !== null && admit > 0 ? clamp01(reservedCores / cpuCores / admit) : 0;
  const reservedCpuBarFraction = cpuBarFraction === null ? 0 : Math.min(rawReservedCpu, Math.max(0, 1 - cpuBarFraction));

  const totalRaw = finiteNumber(facts.totalMemMB);
  const totalMemMB = totalRaw !== null && totalRaw > 0 ? totalRaw : null;
  const availRaw = finiteNumber(facts.availMemMB);
  const availMemMB = availRaw !== null && availRaw >= 0 ? availRaw : null;
  const availMemGB = availMemMB !== null ? availMemMB / 1024 : null;
  const displayAvailMemGB = availMemGB !== null ? floorOneDecimal(availMemGB) : null;
  const baseRaw = finiteNumber(facts.baseReserveMB);
  const baseReserveMB = baseRaw !== null && baseRaw >= 0 ? baseRaw : profile.baseReserveMB;
  const usableMemMB = totalMemMB !== null ? Math.max(0, totalMemMB - baseReserveMB) : 0;
  const availableAfterReserveMB = availMemMB !== null ? Math.max(0, availMemMB - baseReserveMB) : 0;
  const availableAfterReserveGB = availableAfterReserveMB / 1024;
  const memPercentRaw = finiteNumber(facts.memPercent);
  const memPercent =
    memPercentRaw !== null && memPercentRaw >= 0 && memPercentRaw <= 100
      ? Math.round(memPercentRaw)
      : totalMemMB !== null && availMemMB !== null && totalMemMB > 0
        ? Math.min(100, Math.max(0, Math.round((1 - availMemMB / totalMemMB) * 100)))
        : null;
  const remainingMemPercent =
    totalMemMB !== null && availMemMB !== null && totalMemMB > 0
      ? floorPercent((availMemMB / totalMemMB) * 100)
      : memPercent !== null
        ? Math.max(0, Math.min(100, 100 - memPercent))
        : null;
  const memoryBarFraction =
    totalMemMB !== null && availMemMB !== null && usableMemMB > 0
      ? clamp01(1 - availableAfterReserveMB / usableMemMB)
      : totalMemMB !== null && availMemMB !== null
        ? 1
        : null;
  const reservedMemMB = finiteNonNegative(verdict.reservedMemMB);
  const rawReservedMem = usableMemMB > 0 ? clamp01(reservedMemMB / usableMemMB) : 0;
  const reservedMemBarFraction = memoryBarFraction === null ? 0 : Math.min(rawReservedMem, Math.max(0, 1 - memoryBarFraction));

  // R196 unified bar geometry: total === true remaining fraction; reserved sits inside total.
  const bars = computeCapacityBars({
    cpuRatio: ratio,
    cpuCores,
    availMemMB,
    totalMemMB,
    reservedCores,
    reservedMemMB,
  });

  return Object.freeze({
    cpuRatio: ratio,
    cpuPercent,
    remainingCpuPercent,
    cpuSource: source,
    cpuSpanMs: span,
    cpuSpanSeconds: spanSeconds,
    cpuPartialWindow: partial,
    cpuStar: star,
    cpuStarReason: starReason,
    cpuShortRatio: short,
    instantaneousCpuPercent: instantaneous,
    instantaneousRemainingCpuPercent,
    admitCpuThreshold: admit,
    cpuCores,
    cpuBarFraction,
    reservedCpuBarFraction,
    cpuRemainingFraction: bars.cpuRemainingFraction,
    netCpuRemaining: bars.netCpuRemaining,
    reservedCpuSegment: bars.reservedCpuSegment,
    totalMemMB,
    availMemMB,
    availMemGB,
    displayAvailMemGB,
    memPercent,
    remainingMemPercent,
    baseReserveMB,
    usableMemMB,
    availableAfterReserveMB,
    availableAfterReserveGB,
    memoryBarFraction,
    reservedMemBarFraction,
    memRemainingFraction: bars.memRemainingFraction,
    netMemRemaining: bars.netMemRemaining,
    reservedMemSegment: bars.reservedMemSegment,
    reservedCores,
    reservedMemMB,
  });
}

/** Full per-host capacity record shared by the scheduler view RPC and the snapshot fallback. */
export interface CapacityHostView {
  readonly source: "scheduler" | "snapshot-fallback";
  /** True only when built from the controller scheduler including this instance's reservations. */
  readonly reservationIncluded: boolean;
  readonly verdict: CapacityVerdict;
  readonly metrics: CapacityMetrics;
  readonly evaluations: CapacityEvaluationBundle | null;
}

export function capacityReservationNotice(view: Pick<CapacityHostView, "reservationIncluded"> | null | undefined): string | null {
  if (!view) return null;
  return view.reservationIncluded === true ? null : "未含刚派出任务的预留";
}
