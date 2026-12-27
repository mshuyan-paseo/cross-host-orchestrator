import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { dshRecentAgChildSchema, dshSupplierFailureEventSchema } from "./dsh-supplier-policy.ts";

/**
 * R144: read-only, pure in-memory host CPU / memory snapshot shared between the daemon
 * collector and every Paseo client. The schema is intentionally strict and contains only
 * desensitized metrics — never paths, command lines, hostnames of other machines or stderr.
 */
export const hostResourceCapacityStateSchema = z.enum([
  "open",
  "cruise",
  "full",
  "paused",
  "controller",
  "unknown",
]);
export type HostResourceCapacityState = z.output<typeof hostResourceCapacityStateSchema>;

export const hostResourcesSnapshotSchema = z
  .object({
    serverId: z.string().trim().min(1).max(200),
    hostname: z.string().trim().min(1).max(255),
    platform: z.string().trim().min(1).max(32),
    /** Effective logical cores (container quota aware), rounded to one decimal. */
    cpuCores: z.number().finite().min(0.1).max(4096),
    /** Nullable while cpuReady is false: unknown CPU metrics are represented honestly, never as 0%. */
    cpuUsageRatio: z.number().finite().min(0).max(1).nullable(),
    cpuUsedCores: z.number().finite().min(0).max(4096).nullable(),
    cpuPercent: z.number().int().min(0).max(100).nullable(),
    /** False until a real short-window delta exists; never report a fabricated 0% as ready. */
    cpuReady: z.boolean(),
    /**
     * R151: 60s sliding mean (0..1) from the SAME pure in-memory CPU tick ring that feeds
     * cpuPercent. Null while no real delta exists. Optional for backward compatibility with
     * R144/R148/R149 readers; the scheduler treats a missing/null average as not ready.
     */
    cpuAvg60s: z.number().finite().min(0).max(1).nullable().optional(),
    /**
     * R188: real measured coverage (ms, capped at the 60s window) backing cpuAvg60s. Absent on
     * older readers/hosts; the UI marks an average whose coverage is under 60s honestly.
     */
    cpuAvg60sSpanMs: z.number().finite().min(0).max(60_000).nullable().optional(),
    totalMemMB: z.number().finite().min(0).max(1_000_000_000),
    availMemMB: z.number().finite().min(0).max(1_000_000_000),
    usedMemMB: z.number().finite().min(0).max(1_000_000_000),
    memUsageRatio: z.number().finite().min(0).max(1),
    memPercent: z.number().int().min(0).max(100),
    /** True when a finite cgroup memory/cpu quota below the host total was applied. */
    containerCapped: z.boolean(),
    capacityState: hostResourceCapacityStateSchema,
    /**
     * R178: additive optional local role profile. Older snapshots omit it and the controller
     * conservatively falls back to the interactive profile; new hosts publish their configured role.
     */
    hostRole: z.enum(["interactive", "worker"]).optional(),
    /**
     * R151: live local running sessions (running + initializing) counted from the public
     * in-memory agents list only. Null when that read was unavailable; never a fabricated 0.
     */
    runningCount: z.number().int().min(0).max(1_000_000).nullable().optional(),
    /** R151: running/initializing sessions whose provider is dsh-managed. */
    dshRunningCount: z.number().int().min(0).max(1_000_000).nullable().optional(),
    /**
     * R200: additive optional DSH supplier policy revision known by this host. Older hosts omit
     * these fields and remain valid; upgraded hosts publish them through get-host-resources.
     */
    dshPolicyRevision: z.number().int().min(0).optional(),
    /** R200: recent bounded, fully sanitized local DSH failure observations (10 min / max 20). */
    dshRecentFailures: z.array(dshSupplierFailureEventSchema).max(20).optional(),
    /** R200: recent sanitized antigravity-child observations used by the controller to correlate fallback. */
    dshRecentAgChildren: z.array(dshRecentAgChildSchema).max(20).optional(),
    /** Epoch milliseconds when this snapshot was sampled. */
    sampledAt: z.number().finite().min(0),
  })
  .strict();

export type HostResourcesSnapshot = z.output<typeof hostResourcesSnapshotSchema>;

/** Public read-only plugin RPC: every installed host serves its own in-memory snapshot. */
export const getHostResourcesRpc = defineRpc({
  name: "cross-host-orchestrator.get-host-resources",
  input: z.object({}).strict(),
  output: hostResourcesSnapshotSchema,
});
