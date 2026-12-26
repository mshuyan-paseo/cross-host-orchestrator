import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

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
    totalMemMB: z.number().finite().min(0).max(1_000_000_000),
    availMemMB: z.number().finite().min(0).max(1_000_000_000),
    usedMemMB: z.number().finite().min(0).max(1_000_000_000),
    memUsageRatio: z.number().finite().min(0).max(1),
    memPercent: z.number().int().min(0).max(100),
    /** True when a finite cgroup memory/cpu quota below the host total was applied. */
    containerCapped: z.boolean(),
    capacityState: hostResourceCapacityStateSchema,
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
