import { getHostRoleProfile, type HostRole } from "./scheduler-policy.ts";

/**
 * R188 — browser-safe single authority for the host capacity verdict shown in the UI.
 *
 * Pure data + deterministic first-match rules only (zero I/O, zero timers, zero React).
 * The three raw evaluations are the REAL outputs of evaluateHost for heavy/normal/light over
 * the same facts and virtual ledger. This module never re-implements a threshold: it selects a
 * conclusion from those outputs and reads the structured trigger flags evaluateHost recorded.
 */

export type CapacityTaskWeight = "heavy" | "normal" | "light";
export type CapacityVerdictCode = "ok" | "small_only" | "wait" | "red" | "probing" | "paused" | "controller" | "offline" | "unknown";
export type CapacityVerdictTone = "ok" | "warning" | "danger" | "muted";

export const CAPACITY_TASK_WEIGHTS: readonly CapacityTaskWeight[] = Object.freeze(["heavy", "normal", "light"]);

export const CAPACITY_VERDICT_LABELS: Readonly<Record<CapacityVerdictCode, string>> = Object.freeze({
  ok: "可承接",
  small_only: "仅小任务",
  wait: "稍后再派",
  red: "不可承接",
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
  /** Restriction comes from sustained CPU (avg/stop/admit projection or sustained alert pressure). */
  readonly cpuSustained: boolean;
  /** CPU is restricted specifically by the short-window burst while sustained projected CPU still fits. */
  readonly cpuBurst: boolean;
  /** Hard memory bottom line (projected available <= base reserve) is hit. */
  readonly memoryBottomLine: boolean;
  /** Memory alert buffer is hit (and bottom line is not). */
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
  readonly baseReserveMB?: number;
  readonly runningBufferMB?: number;
  readonly pendingBufferMB?: number;
  readonly pendingTaskBufferMB?: number;
  readonly pendingReservationCores?: number;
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
}

export interface CapacityVerdict {
  readonly code: CapacityVerdictCode;
  readonly label: string;
  readonly tone: CapacityVerdictTone;
  readonly primaryWeight: CapacityTaskWeight | null;
  readonly reasonText: string | null;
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
  extra: Partial<Pick<CapacityVerdict, "cpuTriggered" | "memoryTriggered" | "burst" | "reservedCores" | "reservedMemMB">> = {},
): CapacityVerdict {
  return Object.freeze({
    code,
    label: CAPACITY_VERDICT_LABELS[code],
    tone: CAPACITY_VERDICT_TONES[code],
    primaryWeight,
    reasonText,
    cpuTriggered: extra.cpuTriggered === true,
    memoryTriggered: extra.memoryTriggered === true,
    burst: extra.burst === true,
    reservedCores: extra.reservedCores ?? 0,
    reservedMemMB: extra.reservedMemMB ?? 0,
  });
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function capacityPercentText(ratio: number | null | undefined): string {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return "0%";
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

/**
 * User-facing reason generated ONLY from evaluateHost's structured trigger record. Raw tool
 * reasons stay untouched; the UI never shows the self-renewing "剩 20s" alert countdown.
 */
export function deriveCapacityReasonText(evaluation: CapacityRawEvaluation | null | undefined): string | null {
  if (!evaluation) return null;
  const limit = evaluation.capacityLimit;
  const parts: string[] = [];
  if (limit) {
    if (limit.cpu) {
      if (limit.cpuBurst) {
        const current = typeof evaluation.cpuShortRatio === "number" && Number.isFinite(evaluation.cpuShortRatio)
          ? evaluation.cpuShortRatio
          : evaluation.cpuAvg60s;
        // R190: the burst sentence speaks remaining capacity (short-window usage 65% -> 当前剩 35%).
        if (typeof current === "number" && Number.isFinite(current)) {
          const usedPercent = Math.round(Math.max(0, Math.min(1, current)) * 100);
          const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent));
          parts.push(`CPU 剩余骤降，当前剩 ${remainingPercent}%`);
        } else {
          parts.push("CPU 剩余骤降");
        }
      } else {
        parts.push("CPU 剩余持续偏低");
      }
    }
    if (limit.memory) {
      parts.push(limit.memoryBottomLine ? "可用内存不足" : "可用内存接近保留线");
    }
  }
  if (parts.length > 0) return parts.join("；");
  switch (evaluation.elasticState) {
    case "backing_off":
      return "上次任务异常，正在退避";
    case "dsh_busy":
      return "有 DSH 任务在运行";
    case "degraded":
      return "指标未就绪或已过期";
    case "error":
      return "运行计数不可用";
    case "truncated":
      return "会话计数不完整";
    default:
      return evaluation.reason.trim().length > 0 ? "资源暂不可用" : null;
  }
}

function triggerFields(evaluation: CapacityRawEvaluation): Pick<CapacityVerdict, "cpuTriggered" | "memoryTriggered" | "burst"> {
  const limit = evaluation.capacityLimit;
  return {
    cpuTriggered: limit?.cpu === true,
    memoryTriggered: limit?.memory === true,
    burst: limit?.cpu === true && limit?.cpuBurst === true,
  };
}

function evaluationReservations(evals: Partial<Record<CapacityTaskWeight, CapacityRawEvaluation | null>> | null | undefined): { reservedCores: number; reservedMemMB: number } {
  const source = evals?.heavy ?? evals?.normal ?? evals?.light ?? null;
  return {
    reservedCores: finiteNonNegative(source?.pendingReservationCores),
    reservedMemMB: finiteNonNegative(source?.pendingBufferMB),
  };
}

/**
 * Frozen R188 verdict rules — top-down, first match wins, mutually exclusive and exhaustive:
 *  1. offline / unknown-or-stale / (controller local, paused, half-open probe) pre-empt task size;
 *     a half-open probe always shows 试探中 (yellow) even when admitted=true.
 *  2. heavy.admitted === true → 可承接 (green).
 *  3. normal.admitted || light.admitted → 仅小任务 (yellow); reason/triggers from the heavy run.
 *  4. all denied and light.elasticState === "warming" → 稍后再派 (yellow); from the light run.
 *  5. everything else → 不可承接 (red); from the light run.
 */
export function selectCapacityVerdict(input: CapacityVerdictInput): CapacityVerdict {
  const evals = input?.evaluations ?? null;
  const heavy = evals?.heavy ?? null;
  const normal = evals?.normal ?? null;
  const light = evals?.light ?? null;
  const reservations = evaluationReservations(evals);
  const special = (code: CapacityVerdictCode, reason: string | null) => verdictOf(code, null, reason, reservations);
  if (input?.offline === true) return special("offline", "主机离线，无法读取资源");
  if (input?.unknown === true || !heavy || !normal || !light) return special("unknown", "指标未就绪或已过期");
  if (heavy.elasticState === "offline") return special("offline", "主机离线，无法读取资源");
  if (heavy.elasticState === "degraded" || heavy.elasticState === "error" || heavy.elasticState === "truncated") {
    const reason = deriveCapacityReasonText(heavy);
    return special("unknown", reason === "资源暂不可用" ? "指标未就绪或已过期" : reason);
  }
  if (input?.isController === true) return special("controller", "本机为主控，不参与派单");
  if (heavy.elasticState === "paused" || input?.paused === true) return special("paused", "已暂停接单，暂不派发新任务");
  if (heavy.elasticState === "half_open" || normal.elasticState === "half_open" || light.elasticState === "half_open") {
    return special("probing", "半开试探中，仅放行一路探针");
  }
  if (heavy.admitted === true) return verdictOf("ok", "heavy", null, reservations);
  if (normal.admitted === true || light.admitted === true) {
    return verdictOf("small_only", "heavy", deriveCapacityReasonText(heavy), { ...triggerFields(heavy), ...reservations });
  }
  if (light.elasticState === "warming") {
    return verdictOf("wait", "light", deriveCapacityReasonText(light), { ...triggerFields(light), ...reservations });
  }
  return verdictOf("red", "light", deriveCapacityReasonText(light), { ...triggerFields(light), ...reservations });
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
  /** Legacy used percentage (kept for existing tool consumers). R190 display uses remainingCpuPercent. */
  readonly cpuPercent: number | null;
  /** R190 remaining CPU percent: max(0, min(100, 100 - cpuPercent)). 25% used -> 75 remaining. */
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
  /** R190 remaining instantaneous CPU percent: max(0, min(100, 100 - instantaneousCpuPercent)). */
  readonly instantaneousRemainingCpuPercent: number | null;
  readonly admitCpuThreshold: number;
  readonly cpuCores: number | null;
  /** Legacy used-pressure fraction 0..1: 60s avg ÷ role admit threshold (full = reached admit line). Kept for backward compatibility. */
  readonly cpuBarFraction: number | null;
  /** Legacy used-scale light-gray reservation segment adjacent to the CPU fill (kept for backward compatibility). */
  readonly reservedCpuBarFraction: number;
  /** R190 battery fraction 0..1: clamp01(1 - cpuRatio / admitCpuThreshold). Full = idle, empty = at admit line. */
  readonly cpuRemainingFraction: number | null;
  /** R190 solid net remaining fraction after subtracting just-dispatched reserved cores. */
  readonly netCpuRemaining: number;
  /** R190 light-gray segment right after the solid fill: max(0, cpuRemainingFraction - netCpuRemaining). */
  readonly reservedCpuSegment: number;
  readonly totalMemMB: number | null;
  readonly availMemMB: number | null;
  /** Current memory usage percentage (rounded like the snapshot); never averaged. Legacy used value. */
  readonly memPercent: number | null;
  /** R190 remaining memory percent: max(0, min(100, 100 - memPercent)). */
  readonly remainingMemPercent: number | null;
  readonly baseReserveMB: number;
  readonly usableMemMB: number;
  /** max(0, availMemMB - baseReserveMB), never negative. */
  readonly availableAfterReserveMB: number;
  readonly availableAfterReserveGB: number;
  /** Legacy used-pressure fraction 0..1: 1 - (availableAfterReserve / usableCapacity). Kept for backward compatibility. */
  readonly memoryBarFraction: number | null;
  /** Legacy used-scale light-gray reservation memory segment adjacent to the memory fill (kept for backward compatibility). */
  readonly reservedMemBarFraction: number;
  /** R190 battery fraction 0..1: clamp01(availableAfterReserveMB / usableMemMB). Full = all usable memory available, empty = 0 GB. */
  readonly memRemainingFraction: number | null;
  /** R190 solid net remaining fraction after subtracting just-dispatched reserved memory. */
  readonly netMemRemaining: number;
  /** R190 light-gray segment right after the solid fill: max(0, memRemainingFraction - netMemRemaining). */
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

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Build the displayed numbers/bars from real facts plus the selected verdict. CPU bar uses the
 * role admit threshold from shared/scheduler-policy; memory is expressed only in usable GB after
 * reserve. Reservation gray segments use the same scales and never exceed the track.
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
  const starReason = source === "fallback-short"
    ? "旧版主机未上报 60 秒平均，CPU 剩余显示的是短窗值"
    : partial && spanSeconds !== null
      ? `CPU 剩余平均已统计 ${spanSeconds} 秒，不足 60 秒`
      : null;
  const cpuPercent = ratio !== null ? Math.round(ratio * 100) : null;
  const remainingCpuPercent = cpuPercent !== null ? Math.max(0, Math.min(100, 100 - cpuPercent)) : null;
  const instantaneous = short !== null ? Math.round(short * 100) : null;
  const instantaneousRemainingCpuPercent = instantaneous !== null ? Math.max(0, Math.min(100, 100 - instantaneous)) : null;
  const coresRaw = finiteNumber(facts.cpuCores);
  const cpuCores = coresRaw !== null && coresRaw > 0 ? coresRaw : null;
  const admit = profile.admitThreshold;
  const cpuBarFraction = ratio !== null && admit > 0 ? clamp01(ratio / admit) : null;
  const reservedCores = finiteNonNegative(verdict.reservedCores);
  const rawReservedCpu = cpuCores !== null && admit > 0 ? clamp01((reservedCores / cpuCores) / admit) : 0;
  const reservedCpuBarFraction = cpuBarFraction === null ? 0 : Math.min(rawReservedCpu, Math.max(0, 1 - cpuBarFraction));
  // R190 — battery-style remaining CPU: full track = 100% of the role admit-line headroom.
  const cpuRemainingFraction = ratio !== null && admit > 0 ? clamp01(1 - ratio / admit) : null;
  const reservedCpuRatio = ratio !== null && cpuCores !== null && admit > 0 ? reservedCores / cpuCores : 0;
  const netCpuRemaining = cpuRemainingFraction === null ? 0 : clamp01(1 - ((ratio ?? 0) + reservedCpuRatio) / admit);
  const reservedCpuSegment = cpuRemainingFraction === null ? 0 : Math.max(0, cpuRemainingFraction - netCpuRemaining);

  const totalRaw = finiteNumber(facts.totalMemMB);
  const totalMemMB = totalRaw !== null && totalRaw > 0 ? totalRaw : null;
  const availRaw = finiteNumber(facts.availMemMB);
  const availMemMB = availRaw !== null && availRaw >= 0 ? availRaw : null;
  const baseRaw = finiteNumber(facts.baseReserveMB);
  const baseReserveMB = baseRaw !== null && baseRaw >= 0 ? baseRaw : profile.baseReserveMB;
  const usableMemMB = totalMemMB !== null ? Math.max(0, totalMemMB - baseReserveMB) : 0;
  const availableAfterReserveMB = availMemMB !== null ? Math.max(0, availMemMB - baseReserveMB) : 0;
  const availableAfterReserveGB = availableAfterReserveMB / 1024;
  const memPercentRaw = finiteNumber(facts.memPercent);
  const memPercent = memPercentRaw !== null && memPercentRaw >= 0 && memPercentRaw <= 100
    ? Math.round(memPercentRaw)
    : totalMemMB !== null && availMemMB !== null && totalMemMB > 0
      ? Math.min(100, Math.max(0, Math.round((1 - availMemMB / totalMemMB) * 100)))
      : null;
  const remainingMemPercent = memPercent !== null ? Math.max(0, Math.min(100, 100 - memPercent)) : null;
  const memoryBarFraction = totalMemMB !== null && availMemMB !== null && usableMemMB > 0
    ? clamp01(1 - availableAfterReserveMB / usableMemMB)
    : totalMemMB !== null && availMemMB !== null
      ? 1
      : null;
  const reservedMemMB = finiteNonNegative(verdict.reservedMemMB);
  const rawReservedMem = usableMemMB > 0 ? clamp01(reservedMemMB / usableMemMB) : 0;
  const reservedMemBarFraction = memoryBarFraction === null ? 0 : Math.min(rawReservedMem, Math.max(0, 1 - memoryBarFraction));
  // R190 — battery-style remaining memory: full track = all usable memory (total minus base reserve).
  const memRemainingFraction = totalMemMB !== null && availMemMB !== null
    ? usableMemMB > 0 ? clamp01(availableAfterReserveMB / usableMemMB) : 0
    : null;
  const netMemRemaining = memRemainingFraction === null ? 0 : usableMemMB > 0 ? clamp01((availableAfterReserveMB - reservedMemMB) / usableMemMB) : 0;
  const reservedMemSegment = memRemainingFraction === null ? 0 : Math.max(0, memRemainingFraction - netMemRemaining);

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
    cpuRemainingFraction,
    netCpuRemaining,
    reservedCpuSegment,
    totalMemMB,
    availMemMB,
    memPercent,
    remainingMemPercent,
    baseReserveMB,
    usableMemMB,
    availableAfterReserveMB,
    availableAfterReserveGB,
    memoryBarFraction,
    reservedMemBarFraction,
    memRemainingFraction,
    netMemRemaining,
    reservedMemSegment,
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
