import {
  buildCapacityMetrics,
  selectCapacityVerdict,
  type CapacityEvaluationBundle,
  type CapacityHostView,
  type CapacityMetricFacts,
  type CapacityRawEvaluation,
  type CapacityTaskWeight,
} from "./capacity-verdict.ts";
import type { ElasticHostEvaluation } from "./elastic-scheduler.ts";

/**
 * R188 — the ONE builder turning real evaluateHost outputs + facts into the capacity record used
 * by both list_host_load snapshots and the authoritative get-orchestrator-view RPC. No threshold
 * or number is recomputed here except the additive read-only projection in shared/capacity-verdict.
 */

const EVALUATION_KEYS = [
  "taskWeight",
  "admitted",
  "elasticState",
  "telemetryStatus",
  "reason",
  "cpuCores",
  "cpuAvg60s",
  "cpuShortRatio",
  "availMemMB",
  "totalMemMB",
  "baseReserveMB",
  "runningBufferMB",
  "pendingBufferMB",
  "pendingTaskBufferMB",
  "pendingReservationCores",
  "activeReservedMemMB",
  "activeReservedCores",
  "requiredMemMB",
  "virtualMemMB",
  "virtualCores",
  "projectedMemAvailMB",
  "projectedCpu60s",
  "projectedCpuPeak",
  "inAlertZone",
  "needCooldown",
  "netFreeCores",
  "netFreeMemGB",
  "score",
  "hostRole",
  "cpuColor",
  "memoryColor",
  "verdictCode",
  "recentDispatchRemainingMs",
  "capacityLimit",
  "localBlocked",
] as const;

/** Plain serializable view of one raw evaluation: values are copied verbatim, never recalculated. */
export function toCapacityEvaluationView(evaluation: CapacityRawEvaluation, taskWeight: CapacityTaskWeight): Record<string, unknown> {
  const source = evaluation as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { taskWeight };
  for (const key of EVALUATION_KEYS) {
    if (key === "taskWeight") continue;
    const value = source[key];
    if (value === undefined) continue;
    if (key === "capacityLimit" && value && typeof value === "object") {
      const limit = value as Record<string, unknown>;
      out.capacityLimit = {
        cpu: limit.cpu === true,
        memory: limit.memory === true,
        cpuSustained: limit.cpuSustained === true,
        cpuBurst: limit.cpuBurst === true,
        memoryBottomLine: limit.memoryBottomLine === true,
        memoryAlert: limit.memoryAlert === true,
      };
      continue;
    }
    out[key] = value;
  }
  return out;
}

export interface BuildCapacityHostViewInput {
  readonly evaluations?: Partial<Record<CapacityTaskWeight, ElasticHostEvaluation | CapacityRawEvaluation | null>> | null;
  readonly isController?: boolean;
  readonly offline?: boolean;
  readonly paused?: boolean;
  readonly unknown?: boolean;
  readonly facts: CapacityMetricFacts;
  readonly reservationIncluded?: boolean;
  readonly source?: CapacityHostView["source"];
}

export function buildCapacityHostView(input: BuildCapacityHostViewInput): CapacityHostView {
  const evaluations = input.evaluations ?? null;
  const raw = {
    heavy: evaluations?.heavy ?? null,
    normal: evaluations?.normal ?? null,
    light: evaluations?.light ?? null,
  };
  const verdict = selectCapacityVerdict({
    evaluations: raw,
    isController: input.isController === true,
    offline: input.offline === true,
    paused: input.paused === true,
    unknown: input.unknown === true,
    facts: input.facts,
  });
  const metrics = buildCapacityMetrics(input.facts, verdict);
  let bundle: CapacityEvaluationBundle | null = null;
  if (raw.heavy && raw.normal && raw.light) {
    bundle = {
      heavy: toCapacityEvaluationView(raw.heavy, "heavy"),
      normal: toCapacityEvaluationView(raw.normal, "normal"),
      light: toCapacityEvaluationView(raw.light, "light"),
    } as unknown as CapacityEvaluationBundle;
  }
  return {
    source: input.source ?? "scheduler",
    reservationIncluded: input.reservationIncluded !== false,
    verdict,
    metrics,
    evaluations: bundle,
  };
}
