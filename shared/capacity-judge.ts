import type { SchedulerTaskWeight } from "./scheduler-policy.ts";

/**
 * R196 — single browser-safe authority for CPU/memory remaining colour grading,
 * floor display rounding, true-remaining bar geometry, and dispatch verdict.
 *
 * Consumed directly by BOTH shared/elastic-scheduler.ts (list_host_load, claim:true,
 * doorbell waitKey, recommendedOrder) AND shared/capacity-verdict.ts (UI collapsed/expanded
 * displays and snapshot fallback). Zero I/O, zero timers, zero React.
 */

export type CapacityMetricColor = "normal" | "yellow" | "red";
export type CapacityCoreVerdictCode = "ok" | "small_only" | "wait" | "red";

export const R196_CAPACITY_THRESHOLDS = Object.freeze({
  cpuNormalMinPct: 40,
  cpuSmallOnlyMinPct: 30,
  cpuWaitMinPct: 20,
  memAlwaysNormalMinPct: 40,
  memNormalMinPct: 20,
  memNormalMinGB: 5,
  memRedMaxPct: 10,
  memRedMaxGB: 3,
});

const EPS = 1e-9;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function clamp0To100(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 100) return 100;
  return value;
}

/** Floor percentage to [0, 100] with tiny IEEE-754 epsilon so exact integers (e.g. 57.0) never drop by 1. */
export function floorPercent(rawPct: number): number {
  return Math.max(0, Math.min(100, Math.floor(clamp0To100(rawPct) + EPS)));
}

/** Floor non-negative GB value to one decimal place (e.g. 2.99 -> 2.9, 3.0 -> 3.0). */
export function floorOneDecimal(rawValue: number): number {
  if (!Number.isFinite(rawValue) || rawValue <= 0) return 0;
  return Math.floor((rawValue + EPS) * 10) / 10;
}

/** Format non-negative GB value floored to one decimal place. */
export function formatFloorOneDecimal(rawValue: number): string {
  return floorOneDecimal(rawValue).toFixed(1);
}

/**
 * R196 CPU remaining colour:
 *  - >= 40%: normal
 *  - [20%, 40%): yellow
 *  - < 20%: red
 */
export function classifyCpuColor(rawCpuRemainingPct: number): CapacityMetricColor {
  const pct = clamp0To100(rawCpuRemainingPct);
  if (pct + EPS >= R196_CAPACITY_THRESHOLDS.cpuNormalMinPct) return "normal";
  if (pct + EPS >= R196_CAPACITY_THRESHOLDS.cpuWaitMinPct) return "yellow";
  return "red";
}

/**
 * R196 physical available memory colour (no 3GB pre-deduction):
 *  1. >= 40% is ALWAYS normal (hard guarantee, including 8GB/10GB small-memory hosts);
 *  2. Below 40% (or when totalMemMB is unavailable):
 *     - < 10% OR < 3GB => red
 *     - >= 20% AND >= 5GB => normal
 *     - otherwise => yellow
 */
export function classifyMemoryColor(availMemMB: number, totalMemMB?: number | null): CapacityMetricColor {
  const avail = Number.isFinite(availMemMB) && availMemMB > 0 ? availMemMB : 0;
  const availGB = avail / 1024;
  const hasTotal = typeof totalMemMB === "number" && Number.isFinite(totalMemMB) && totalMemMB > 0;
  if (hasTotal) {
    const pct = clamp0To100((avail / (totalMemMB as number)) * 100);
    if (pct + EPS >= R196_CAPACITY_THRESHOLDS.memAlwaysNormalMinPct) return "normal";
    if (pct + EPS < R196_CAPACITY_THRESHOLDS.memRedMaxPct || availGB + EPS < R196_CAPACITY_THRESHOLDS.memRedMaxGB) {
      return "red";
    }
    if (pct + EPS >= R196_CAPACITY_THRESHOLDS.memNormalMinPct && availGB + EPS >= R196_CAPACITY_THRESHOLDS.memNormalMinGB) {
      return "normal";
    }
    return "yellow";
  }
  if (availGB + EPS < R196_CAPACITY_THRESHOLDS.memRedMaxGB) return "red";
  if (availGB + EPS >= R196_CAPACITY_THRESHOLDS.memNormalMinGB) return "normal";
  return "yellow";
}

export interface CapacityJudgeInput {
  /** Raw 60s average CPU usage ratio in [0, 1] (unrounded precision). */
  readonly cpuAvg60s: number;
  readonly cpuCores?: number | null;
  /** Physical available memory in MB (not pre-deducted). */
  readonly availMemMB: number;
  /** Total physical memory in MB; optional only for legacy callers. */
  readonly totalMemMB?: number | null;
  /** Currently active virtual reserved cores from just-dispatched tasks (excluding pending task). */
  readonly reservedCores?: number;
  /** Currently active virtual reserved memory MB from just-dispatched tasks (excluding pending task). */
  readonly reservedMemMB?: number;
  /** Real remaining ms of the 20s dispatch reservation/warmup window; 0 when expired/retired. */
  readonly recentDispatchRemainingMs?: number;
  /** Legacy external signal state override ("full" | "cruise") if supplied by old callers. */
  readonly legacySignalState?: "open" | "cruise" | "full" | "paused";
}

export interface CapacityJudgment {
  readonly cpuColor: CapacityMetricColor;
  readonly memoryColor: CapacityMetricColor;
  readonly rawCpuRemainingPct: number;
  readonly displayCpuPct: number;
  readonly rawMemRemainingPct: number | null;
  readonly displayMemPct: number | null;
  readonly rawAvailMemGB: number;
  readonly displayAvailMemGB: number;
  readonly recentDispatchActive: boolean;
  readonly recentDispatchRemainingMs: number;
  readonly verdictCode: CapacityCoreVerdictCode;
  readonly canDispatch: boolean;
  readonly allowedWeights: readonly SchedulerTaskWeight[];
  readonly reasonText: string | null;
}

const ALLOWED_WEIGHTS_BY_CODE: Readonly<Record<CapacityCoreVerdictCode, readonly SchedulerTaskWeight[]>> = Object.freeze({
  ok: Object.freeze(["heavy", "normal", "light"] as const),
  small_only: Object.freeze(["light"] as const),
  wait: Object.freeze([] as const),
  red: Object.freeze([] as const),
});

export function isWeightAllowedByVerdict(verdictCode: CapacityCoreVerdictCode, weight: SchedulerTaskWeight): boolean {
  if (verdictCode === "ok") return true;
  if (verdictCode === "small_only") return weight === "light";
  return false;
}

export function judgeHostCapacity(input: CapacityJudgeInput): CapacityJudgment {
  const cpuRatio = clamp01(input.cpuAvg60s);
  const rawCpuRemainingPct = clamp0To100((1 - cpuRatio) * 100);
  const displayCpuPct = floorPercent(rawCpuRemainingPct);
  const cpuColor = classifyCpuColor(rawCpuRemainingPct);

  const availMemMB = Number.isFinite(input.availMemMB) && input.availMemMB > 0 ? input.availMemMB : 0;
  const hasTotal = typeof input.totalMemMB === "number" && Number.isFinite(input.totalMemMB) && input.totalMemMB > 0;
  const totalMemMB = hasTotal ? (input.totalMemMB as number) : null;
  const rawMemRemainingPct = totalMemMB !== null ? clamp0To100((availMemMB / totalMemMB) * 100) : null;
  const displayMemPct = rawMemRemainingPct !== null ? floorPercent(rawMemRemainingPct) : null;
  const rawAvailMemGB = availMemMB / 1024;
  const displayAvailMemGB = floorOneDecimal(rawAvailMemGB);
  const memoryColor = classifyMemoryColor(availMemMB, totalMemMB);

  const rawRecentMs =
    typeof input.recentDispatchRemainingMs === "number" &&
    Number.isFinite(input.recentDispatchRemainingMs) &&
    input.recentDispatchRemainingMs > 0
      ? input.recentDispatchRemainingMs
      : 0;
  const reservedCores =
    typeof input.reservedCores === "number" && Number.isFinite(input.reservedCores) && input.reservedCores > 0
      ? input.reservedCores
      : 0;
  const reservedMemMB =
    typeof input.reservedMemMB === "number" && Number.isFinite(input.reservedMemMB) && input.reservedMemMB > 0
      ? input.reservedMemMB
      : 0;
  const cpuCores =
    typeof input.cpuCores === "number" && Number.isFinite(input.cpuCores) && input.cpuCores > 0
      ? input.cpuCores
      : null;

  let recentDispatchActive = false;
  if (rawRecentMs > 0 && (reservedCores > 0 || reservedMemMB > 0)) {
    const projectedCpuPct =
      cpuCores !== null ? clamp0To100(rawCpuRemainingPct - (reservedCores / cpuCores) * 100) : rawCpuRemainingPct;
    const projectedMemMB = Math.max(0, availMemMB - reservedMemMB);
    const projectedCpuColor = classifyCpuColor(projectedCpuPct);
    const projectedMemColor = classifyMemoryColor(projectedMemMB, totalMemMB);
    recentDispatchActive = projectedCpuColor !== "normal" || projectedMemColor !== "normal";
  }
  const effectiveRecentMs = recentDispatchActive ? rawRecentMs : 0;

  let verdictCode: CapacityCoreVerdictCode;
  if (cpuColor === "red" || memoryColor === "red" || input.legacySignalState === "full") {
    verdictCode = "red";
  } else if (rawCpuRemainingPct + EPS < R196_CAPACITY_THRESHOLDS.cpuSmallOnlyMinPct || recentDispatchActive) {
    verdictCode = "wait";
  } else if (
    rawCpuRemainingPct + EPS < R196_CAPACITY_THRESHOLDS.cpuNormalMinPct ||
    memoryColor === "yellow" ||
    input.legacySignalState === "cruise"
  ) {
    verdictCode = "small_only";
  } else {
    verdictCode = "ok";
  }

  let reasonText: string | null = null;
  if (verdictCode !== "ok") {
    const parts: string[] = [];
    if (cpuColor !== "normal") parts.push(`CPU 仅剩 ${displayCpuPct}%`);
    if (memoryColor !== "normal") parts.push(`内存仅剩 ${displayAvailMemGB.toFixed(1)}GB`);
    if (verdictCode !== "red" && recentDispatchActive && effectiveRecentMs > 0) {
      const seconds = Math.max(1, Math.ceil(effectiveRecentMs / 1000));
      parts.push(`刚派出任务，约 ${seconds} 秒后再看`);
    }
    if (parts.length === 0) {
      if (input.legacySignalState === "full") parts.push("资源已达停派上限");
      else if (input.legacySignalState === "cruise") parts.push("资源仅适合小任务");
    }
    reasonText = parts.length > 0 ? parts.join("；") : null;
  }

  return Object.freeze({
    cpuColor,
    memoryColor,
    rawCpuRemainingPct,
    displayCpuPct,
    rawMemRemainingPct,
    displayMemPct,
    rawAvailMemGB,
    displayAvailMemGB,
    recentDispatchActive,
    recentDispatchRemainingMs: effectiveRecentMs,
    verdictCode,
    canDispatch: verdictCode === "ok" || verdictCode === "small_only",
    allowedWeights: ALLOWED_WEIGHTS_BY_CODE[verdictCode],
    reasonText,
  });
}

export interface CapacityBarsInput {
  readonly cpuRatio: number | null;
  readonly cpuCores: number | null;
  readonly availMemMB: number | null;
  readonly totalMemMB: number | null;
  readonly reservedCores: number;
  readonly reservedMemMB: number;
}

export interface CapacityBarsResult {
  readonly cpuRemainingFraction: number | null;
  readonly netCpuRemaining: number;
  readonly reservedCpuSegment: number;
  readonly memRemainingFraction: number | null;
  readonly netMemRemaining: number;
  readonly reservedMemSegment: number;
}

/**
 * R196 third-revision bar geometry:
 *  - Total bar length === true remaining fraction (CPU: 1 - cpuAvg60s; Mem: availMemMB / totalMemMB).
 *  - Reserved gray segment sits strictly INSIDE the total length: min(total, reservedShare).
 *  - Solid segment === total - reserved, so solid + reserved === total always holds.
 */
export function computeCapacityBars(input: CapacityBarsInput): CapacityBarsResult {
  const reservedCores = Number.isFinite(input.reservedCores) && input.reservedCores > 0 ? input.reservedCores : 0;
  const reservedMemMB = Number.isFinite(input.reservedMemMB) && input.reservedMemMB > 0 ? input.reservedMemMB : 0;

  let cpuRemainingFraction: number | null = null;
  let reservedCpuSegment = 0;
  let netCpuRemaining = 0;
  if (typeof input.cpuRatio === "number" && Number.isFinite(input.cpuRatio)) {
    cpuRemainingFraction = clamp01(1 - clamp01(input.cpuRatio));
    const share =
      typeof input.cpuCores === "number" && Number.isFinite(input.cpuCores) && input.cpuCores > 0
        ? clamp01(reservedCores / input.cpuCores)
        : 0;
    reservedCpuSegment = Math.min(cpuRemainingFraction, share);
    netCpuRemaining = Math.max(0, cpuRemainingFraction - reservedCpuSegment);
  }

  let memRemainingFraction: number | null = null;
  let reservedMemSegment = 0;
  let netMemRemaining = 0;
  if (
    typeof input.totalMemMB === "number" &&
    Number.isFinite(input.totalMemMB) &&
    input.totalMemMB > 0 &&
    typeof input.availMemMB === "number" &&
    Number.isFinite(input.availMemMB) &&
    input.availMemMB >= 0
  ) {
    memRemainingFraction = clamp01(input.availMemMB / input.totalMemMB);
    const share = clamp01(reservedMemMB / input.totalMemMB);
    reservedMemSegment = Math.min(memRemainingFraction, share);
    netMemRemaining = Math.max(0, memRemainingFraction - reservedMemSegment);
  }

  return Object.freeze({
    cpuRemainingFraction,
    netCpuRemaining,
    reservedCpuSegment,
    memRemainingFraction,
    netMemRemaining,
    reservedMemSegment,
  });
}
