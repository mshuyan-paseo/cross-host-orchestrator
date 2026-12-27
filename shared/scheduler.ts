import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { dshSupplierViewSchema } from "./dsh-supplier-policy.ts";

/**
 * R151 layer 4 — single-source authoritative orchestrator view + scheduler control RPC contracts.
 *
 * Read-only view: consumed by the PC detail popover now and by deterministic multi-host controller
 * discovery on other clients (R149/R153) later. Control: strict discriminated input, atomic
 * persistence on the server, always answers with the updated authoritative view.
 */

export const ORCHESTRATOR_VIEW_VERSION = 1 as const;
export const SCHEDULER_WEIGHTS = ["light", "normal", "heavy"] as const;
export const schedulerWeightSchema = z.enum(SCHEDULER_WEIGHTS);
export type SchedulerWeight = z.output<typeof schedulerWeightSchema>;

export const HOST_POLICY_TOKEN_MAX_CHARS = 120;
export const HOST_POLICY_MAX_TOKENS = 40;

const hostPolicyTokens = z.array(z.string().trim().min(1).max(HOST_POLICY_TOKEN_MAX_CHARS)).max(HOST_POLICY_MAX_TOKENS);

export const hostPolicyInputSchema = z
  .object({
    include: hostPolicyTokens.optional(),
    exclude: hostPolicyTokens.optional(),
  })
  .strict();
export type HostPolicyInput = z.output<typeof hostPolicyInputSchema>;

export const normalizedHostPolicySchema = z
  .object({
    include: hostPolicyTokens,
    exclude: hostPolicyTokens,
  })
  .strict();
export type NormalizedHostPolicy = z.output<typeof normalizedHostPolicySchema>;

export const hostStatusToneSchema = z.enum(["ok", "cool", "busy", "warn", "offline", "controller"]);
export type HostStatusTone = z.output<typeof hostStatusToneSchema>;

/* --------------------------------------------------------------------------------------------- */
/* R188 — additive capacity verdict contract shared by get-orchestrator-view and fallback UI.     */
/* Older controllers omit `capacity`; new clients then derive locally from the snapshot and mark */
/* that reservations from freshly claimed tasks are not included.                                */
/* --------------------------------------------------------------------------------------------- */

const capacityLimitSignalsSchema = z
  .object({
    cpu: z.boolean(),
    memory: z.boolean(),
    cpuSustained: z.boolean(),
    cpuBurst: z.boolean(),
    memoryBottomLine: z.boolean(),
    memoryAlert: z.boolean(),
  })
  .strict();

export const capacityEvaluationViewSchema = z
  .object({
    taskWeight: z.enum(["heavy", "normal", "light"]).optional(),
    admitted: z.boolean(),
    elasticState: z.string().min(1).max(40),
    telemetryStatus: z.string().min(1).max(40).optional(),
    reason: z.string().min(1).max(2000),
    cpuCores: z.number().finite().min(0).max(4096).optional(),
    cpuAvg60s: z.number().finite().min(0).max(1).optional(),
    cpuShortRatio: z.number().finite().min(0).max(1).optional(),
    availMemMB: z.number().finite().min(0).max(1_000_000_000).optional(),
    totalMemMB: z.number().finite().min(0).max(1_000_000_000).optional(),
    baseReserveMB: z.number().finite().min(0).max(1_000_000).optional(),
    runningBufferMB: z.number().finite().min(0).max(1_000_000_000).optional(),
    pendingBufferMB: z.number().finite().min(0).max(1_000_000_000).optional(),
    pendingTaskBufferMB: z.number().finite().min(0).max(1_000_000_000).optional(),
    pendingReservationCores: z.number().finite().min(0).max(4096).optional(),
    activeReservedMemMB: z.number().finite().min(0).max(1_000_000_000).optional(),
    activeReservedCores: z.number().finite().min(0).max(4096).optional(),
    requiredMemMB: z.number().finite().min(0).max(1_000_000_000).optional(),
    virtualMemMB: z.number().finite().min(0).max(1_000_000_000).optional(),
    virtualCores: z.number().finite().min(0).max(4096).optional(),
    projectedMemAvailMB: z.number().finite().max(1_000_000_000).optional(),
    projectedCpu60s: z.number().finite().min(0).max(1).optional(),
    projectedCpuPeak: z.number().finite().min(0).max(4096).optional(),
    inAlertZone: z.boolean().optional(),
    needCooldown: z.boolean().optional(),
    netFreeCores: z.number().finite().min(0).max(4096).optional(),
    netFreeMemGB: z.number().finite().min(0).max(1_000_000).optional(),
    score: z.number().finite().min(0).max(1_000_000).optional(),
    hostRole: z.enum(["interactive", "worker"]).optional(),
    cpuColor: z.enum(["normal", "yellow", "red"]).optional(),
    memoryColor: z.enum(["normal", "yellow", "red"]).optional(),
    verdictCode: z.enum(["ok", "small_only", "wait", "red"]).optional(),
    recentDispatchRemainingMs: z.number().finite().min(0).max(86_400_000).optional(),
    capacityLimit: capacityLimitSignalsSchema.optional(),
    localBlocked: z.boolean().optional(),
  })
  .strict();
export type CapacityEvaluationView = z.output<typeof capacityEvaluationViewSchema>;

export const capacityVerdictSchema = z
  .object({
    code: z.enum(["ok", "small_only", "wait", "red", "backing_off", "probing", "paused", "controller", "offline", "unknown"]),
    label: z.string().min(1).max(40),
    tone: z.enum(["ok", "warning", "danger", "muted"]),
    primaryWeight: z.enum(["heavy", "normal", "light"]).nullable(),
    reasonText: z.string().min(1).max(500).nullable(),
    cpuColor: z.enum(["normal", "yellow", "red"]),
    memoryColor: z.enum(["normal", "yellow", "red"]),
    canDispatch: z.boolean(),
    recentDispatchRemainingMs: z.number().finite().min(0).max(86_400_000),
    cpuTriggered: z.boolean(),
    memoryTriggered: z.boolean(),
    burst: z.boolean(),
    reservedCores: z.number().finite().min(0).max(4096),
    reservedMemMB: z.number().finite().min(0).max(1_000_000_000),
  })
  .strict();

export const capacityMetricsSchema = z
  .object({
    cpuRatio: z.number().finite().min(0).max(1).nullable(),
    cpuPercent: z.number().int().min(0).max(100).nullable(),
    remainingCpuPercent: z.number().int().min(0).max(100).nullable(),
    cpuSource: z.enum(["avg60s", "fallback-short", "unavailable"]),
    cpuSpanMs: z.number().finite().min(0).max(60_000).nullable(),
    cpuSpanSeconds: z.number().int().min(1).max(60).nullable(),
    cpuPartialWindow: z.boolean(),
    cpuStar: z.boolean(),
    cpuStarReason: z.string().min(1).max(300).nullable(),
    cpuShortRatio: z.number().finite().min(0).max(1).nullable(),
    instantaneousCpuPercent: z.number().int().min(0).max(100).nullable(),
    instantaneousRemainingCpuPercent: z.number().int().min(0).max(100).nullable(),
    admitCpuThreshold: z.number().finite().min(0.01).max(1),
    cpuCores: z.number().finite().positive().max(4096).nullable(),
    cpuBarFraction: z.number().finite().min(0).max(1).nullable(),
    reservedCpuBarFraction: z.number().finite().min(0).max(1),
    cpuRemainingFraction: z.number().finite().min(0).max(1).nullable(),
    netCpuRemaining: z.number().finite().min(0).max(1),
    reservedCpuSegment: z.number().finite().min(0).max(1),
    totalMemMB: z.number().finite().min(0).max(1_000_000_000).nullable(),
    availMemMB: z.number().finite().min(0).max(1_000_000_000).nullable(),
    availMemGB: z.number().finite().min(0).max(1_000_000).nullable(),
    displayAvailMemGB: z.number().finite().min(0).max(1_000_000).nullable(),
    memPercent: z.number().int().min(0).max(100).nullable(),
    remainingMemPercent: z.number().int().min(0).max(100).nullable(),
    baseReserveMB: z.number().finite().min(0).max(1_000_000),
    usableMemMB: z.number().finite().min(0).max(1_000_000_000),
    availableAfterReserveMB: z.number().finite().min(0).max(1_000_000_000),
    availableAfterReserveGB: z.number().finite().min(0).max(1_000_000),
    memoryBarFraction: z.number().finite().min(0).max(1).nullable(),
    reservedMemBarFraction: z.number().finite().min(0).max(1),
    memRemainingFraction: z.number().finite().min(0).max(1).nullable(),
    netMemRemaining: z.number().finite().min(0).max(1),
    reservedMemSegment: z.number().finite().min(0).max(1),
    reservedCores: z.number().finite().min(0).max(4096),
    reservedMemMB: z.number().finite().min(0).max(1_000_000_000),
  })
  .strict();

export const capacityHostViewSchema = z
  .object({
    source: z.enum(["scheduler", "snapshot-fallback"]),
    reservationIncluded: z.boolean(),
    verdict: capacityVerdictSchema,
    metrics: capacityMetricsSchema,
    evaluations: z
      .object({
        heavy: capacityEvaluationViewSchema,
        normal: capacityEvaluationViewSchema,
        light: capacityEvaluationViewSchema,
      })
      .strict()
      .nullable(),
  })
  .strict();
export type CapacityHostViewContract = z.output<typeof capacityHostViewSchema>;

export const orchestratorHostViewSchema = z
  .object({
    serverId: z.string().trim().min(1).max(200),
    label: z.string().trim().min(1).max(120),
    isLocal: z.boolean(),
    isController: z.boolean(),
    online: z.boolean(),
    cpuReady: z.boolean(),
    cpuPercent: z.number().int().min(0).max(100).nullable(),
    cpuAvg60s: z.number().finite().min(0).max(1).nullable(),
    cpuCores: z.number().finite().min(0).nullable(),
    cpuUsedCores: z.number().finite().min(0).nullable(),
    memPercent: z.number().int().min(0).max(100).nullable(),
    memUsedGB: z.number().finite().min(0).nullable(),
    memTotalGB: z.number().finite().min(0).nullable(),
    availMemMB: z.number().finite().min(0).nullable(),
    runningCount: z.number().int().min(0).nullable(),
    dshRunningCount: z.number().int().min(0).nullable(),
    stale: z.boolean(),
    error: z.string().nullable(),
    statusText: z.string().trim().min(1).max(120),
    statusTone: hostStatusToneSchema,
    /** R188 additive same-source scheduler verdict/metrics; absent on older controllers. */
    capacity: capacityHostViewSchema.optional(),
  })
  .strict();
export type OrchestratorHostView = z.output<typeof orchestratorHostViewSchema>;

export const orchestratorDoorbellViewSchema = z
  .object({
    waitKey: z.string().trim().min(1).max(64),
    controllerAgentId: z.string().trim().min(1).max(200),
    controllerTitle: z.string().max(120),
    label: z.string().max(80),
    filterSummary: z.string().min(1).max(300),
    armedAt: z.number().finite().min(0),
  })
  .strict();
export type OrchestratorDoorbellView = z.output<typeof orchestratorDoorbellViewSchema>;

export const orchestratorViewSchema = z
  .object({
    version: z.literal(ORCHESTRATOR_VIEW_VERSION),
    role: z.enum(["controller", "worker"]),
    generatedAt: z.string().min(1),
    doorbellPaused: z.boolean(),
    summaryLine: z.string().min(1),
    hosts: z.array(orchestratorHostViewSchema),
    doorbells: z.array(orchestratorDoorbellViewSchema),
    /** R200 additive optional DSH supplier policy list; older controllers omit it entirely. */
    dshSuppliers: z.array(dshSupplierViewSchema).optional(),
  })
  .strict();
export type OrchestratorView = z.output<typeof orchestratorViewSchema>;
export type OrchestratorRole = OrchestratorView["role"];

export const getOrchestratorViewRpc = defineRpc({
  name: "cross-host-orchestrator.get-orchestrator-view",
  input: z.object({}).strict(),
  output: orchestratorViewSchema,
});

export const setSchedulerControlInputSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("set_paused"),
      paused: z.boolean(),
    })
    .strict(),
  z
    .object({
      action: z.literal("cancel_doorbell"),
      controllerAgentId: z.string().trim().min(1).max(200),
      waitKey: z.string().trim().min(1).max(64),
    })
    .strict(),
  z
    .object({
      action: z.literal("restore_dsh_supplier"),
      supplier: z.string().trim().min(1).max(200),
    })
    .strict(),
]);
export type SetSchedulerControlInput = z.output<typeof setSchedulerControlInputSchema>;
export const schedulerControlInputSchema = setSchedulerControlInputSchema;

export const setSchedulerControlRpc = defineRpc({
  name: "cross-host-orchestrator.set-scheduler-control",
  input: setSchedulerControlInputSchema,
  output: orchestratorViewSchema,
});
