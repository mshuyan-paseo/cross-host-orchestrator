import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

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
]);
export type SetSchedulerControlInput = z.output<typeof setSchedulerControlInputSchema>;
export const schedulerControlInputSchema = setSchedulerControlInputSchema;

export const setSchedulerControlRpc = defineRpc({
  name: "cross-host-orchestrator.set-scheduler-control",
  input: setSchedulerControlInputSchema,
  output: orchestratorViewSchema,
});
