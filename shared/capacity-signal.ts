import { z } from "zod";
import {
  formatHostRoleOptionLabel,
  getHostRoleProfile,
  HOST_ROLE_PROFILES,
  TASK_CPU_CORES_BUFFER,
  type HostRole,
  type HostRoleProfile,
} from "./scheduler-policy.ts";

export { formatHostRoleOptionLabel, getHostRoleProfile, HOST_ROLE_PROFILES, TASK_CPU_CORES_BUFFER };
export type { HostRole, HostRoleProfile };

/**
 * R151 layer 1/2 boundary — pure capacity projection used by the deterministic elastic scheduler.
 *
 * This module has ZERO I/O, ZERO timers, ZERO metadata or transport code. It only defines the
 * role/memory profile and the small validated capacity document the scheduler consumes. The real
 * physical facts come exclusively from server/host-resources.ts (one in-memory tick ring).
 */

export const HOST_TELEMETRY_VERSION = 1 as const;
/** Central timing tolerance; TTL here only bounds controller-side fact freshness. */
export const HOST_TELEMETRY_TIMING = Object.freeze({
  ttlMs: 90_000,
  maxFutureSkewMs: 5_000,
});
export const DEFAULT_TELEMETRY_TTL_MS = HOST_TELEMETRY_TIMING.ttlMs;
export const TELEMETRY_MEM_BUCKET_MB = 2048;
export const DEFAULT_HOST_ROLE = "interactive" as const;

export type HostCapacityState = "open" | "cruise" | "full" | "paused";

export const hostTelemetrySignalSchema = z
  .object({
    version: z.literal(HOST_TELEMETRY_VERSION),
    serverId: z.string().trim().min(1).max(200),
    state: z.enum(["open", "cruise", "full", "paused"]),
    role: z.enum(["interactive", "worker"]),
    cpuCores: z.number().finite().min(1).max(4096),
    cpuAvg60s: z.number().finite().min(0).max(1),
    /** R178 Part 3: optional 5s realtime short-window ratio for alert-zone burst slowdown only. */
    cpuShortRatio: z.number().finite().min(0).max(1).optional(),
    availMemMB: z.number().finite().min(0).max(1_000_000_000),
    /** R196: optional physical total memory MB so percentage-based memory grading (>=40% normal) is single-source. */
    totalMemMB: z.number().finite().min(0).max(1_000_000_000).optional(),
    baseReserveMB: z.number().finite().min(0).max(1_000_000),
    netFreeCores: z.number().finite().min(0).max(4096),
    netFreeMemBucketGB: z.number().finite().min(0).max(1_000_000),
    sampledAt: z.number().finite().min(0),
    ttlMs: z.number().int().positive().max(86_400_000).default(DEFAULT_TELEMETRY_TTL_MS),
    /** Public, non-sensitive sampling basis; absent for the pure facts projection. */
    memoryBasis: z.enum(["linux-memavailable", "windows-min-avail-commit", "fallback-os-freemem"]).optional(),
  })
  .strict();

export type HostTelemetrySignal = z.output<typeof hostTelemetrySignalSchema>;
export const hostCapacitySignalSchema = hostTelemetrySignalSchema;
export type HostCapacitySignal = HostTelemetrySignal;

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export function roundCpuAvg60s(value: number): number {
  return roundTo(clamp01(value), 2);
}

/** `netFreeCores = cpuCores * (1 - cpuAvg60s)` on the two-decimal displayed average. */
export function computeNetFreeCores(cpuCores: number, cpuAvg60s: number): number {
  const cores = Number.isFinite(cpuCores) && cpuCores > 0 ? cpuCores : 1;
  const avg = roundCpuAvg60s(cpuAvg60s);
  return Math.max(0, roundTo(cores * (1 - avg), 2));
}

/** `floor(max(0, availMemMB - baseReserveMB) / 2048) * 2`. */
export function computeNetFreeMemBucketGB(availMemMB: number, baseReserveMB: number): number {
  const headroom = Math.max(0, (Number.isFinite(availMemMB) ? availMemMB : 0) - (Number.isFinite(baseReserveMB) ? baseReserveMB : 0));
  return Math.floor(headroom / TELEMETRY_MEM_BUCKET_MB) * 2;
}

export interface CpuTimesLike {
  readonly times?: {
    readonly user?: number;
    readonly nice?: number;
    readonly sys?: number;
    readonly idle?: number;
    readonly irq?: number;
  };
}

export interface CpuCounters {
  readonly busy: number;
  readonly idle: number;
  readonly total: number;
}

function normalizeCpuTimes(cpus: readonly CpuTimesLike[] | CpuCounters): CpuCounters {
  if (!Array.isArray(cpus)) {
    const counters = cpus as CpuCounters;
    const total = Number.isFinite(counters.total) ? counters.total : 0;
    return { busy: Number.isFinite(counters.busy) ? counters.busy : 0, idle: Number.isFinite(counters.idle) ? counters.idle : 0, total };
  }
  let busy = 0;
  let idle = 0;
  for (const cpu of cpus ?? []) {
    const times = cpu?.times;
    if (!times) continue;
    const idleTicks = Number.isFinite(times.idle) ? (times.idle as number) : 0;
    const busyTicks = [times.user, times.nice, times.sys, times.irq].reduce<number>((sum, value) => sum + (Number.isFinite(value) ? (value as number) : 0), 0);
    busy += Math.max(0, busyTicks);
    idle += Math.max(0, idleTicks);
  }
  return { busy, idle, total: busy + idle };
}

/** CPU busy ratio in [0,1] from two cumulative `os.cpus()` snapshots (or aggregated counters). */
export function computeCpuBusyRatio(previous: readonly CpuTimesLike[] | CpuCounters, current: readonly CpuTimesLike[] | CpuCounters): number {
  const prev = normalizeCpuTimes(previous);
  const curr = normalizeCpuTimes(current);
  const totalDelta = curr.total - prev.total;
  const idleDelta = curr.idle - prev.idle;
  if (!(totalDelta > 0) || idleDelta < 0) return 0;
  return clamp01(1 - idleDelta / totalDelta);
}

export function rollingAverage(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return clamp01(values.reduce((sum, value) => sum + value, 0) / values.length);
}

export interface CpuRollingAverager {
  record(cpus: readonly CpuTimesLike[] | CpuCounters): number;
  readonly average: number;
  readonly windows: readonly number[];
  readonly hasBaseline: boolean;
  readonly ready: boolean;
  reset(): void;
}

/**
 * Pure legacy rolling averager kept for the deterministic scheduler unit contract. The production
 * fact source no longer uses it: host-resources.ts has the single tick-window ring.
 */
export function createCpuRollingAverager(options: { windowSize?: number } = {}): CpuRollingAverager {
  const windowSize = Math.max(1, Math.floor(options.windowSize ?? 4));
  const windows: number[] = [];
  let previous: CpuCounters | null = null;
  const conservativeAverage = (): number => {
    const missing = Math.max(0, windowSize - windows.length);
    const total = windows.reduce((sum, value) => sum + value, 0) + missing * 1;
    return clamp01(total / windowSize);
  };
  return {
    record(cpus) {
      const current = normalizeCpuTimes(cpus);
      if (previous === null) {
        previous = current;
        return conservativeAverage();
      }
      const ratio = computeCpuBusyRatio(previous, current);
      previous = current;
      windows.push(ratio);
      if (windows.length > windowSize) windows.splice(0, windows.length - windowSize);
      return conservativeAverage();
    },
    get average() {
      return conservativeAverage();
    },
    get windows() {
      return [...windows];
    },
    get hasBaseline() {
      return previous !== null;
    },
    get ready() {
      return windows.length >= windowSize;
    },
    reset() {
      windows.length = 0;
      previous = null;
    },
  };
}

export interface BuildHostTelemetrySignalInput {
  serverId: string;
  state: HostCapacityState;
  role?: HostRole | string | null;
  cpuCores: number;
  cpuAvg60s: number;
  /** Optional 5s realtime ratio; legacy callers omit it and evaluation safely falls back to cpuAvg60s. */
  cpuShortRatio?: number;
  availMemMB: number;
  /** Optional physical total memory MB; propagated by production facts and snapshot fallback. */
  totalMemMB?: number;
  baseReserveMB?: number;
  sampledAt: number;
  ttlMs?: number;
  memoryBasis?: "linux-memavailable" | "windows-min-avail-commit" | "fallback-os-freemem";
}

/** Build + strict-validate the minimal capacity signal consumed by the pure scheduler. */
export function buildHostTelemetrySignal(input: BuildHostTelemetrySignalInput): HostTelemetrySignal {
  const role: HostRole = input.role === "worker" ? "worker" : "interactive";
  const profile = getHostRoleProfile(role);
  const cpuCores = Math.max(1, Number.isFinite(input.cpuCores) ? Math.round(input.cpuCores) : 1);
  // R196: keep raw precision (do not round 0.604 -> 0.60) so judge and floor display never disagree.
  const cpuAvg60s = clamp01(input.cpuAvg60s);
  const cpuShortRatio =
    typeof input.cpuShortRatio === "number" && Number.isFinite(input.cpuShortRatio)
      ? clamp01(input.cpuShortRatio)
      : undefined;
  // R196 S-01: keep raw memory MB precision (no Math.round) so boundary values like 3071.6MB /
  // 4095.6MB produce identical verdict and floor display across engine, tool and fallback.
  const availMemMB = Math.max(0, Number.isFinite(input.availMemMB) ? input.availMemMB : 0);
  const totalMemMB =
    typeof input.totalMemMB === "number" && Number.isFinite(input.totalMemMB) && input.totalMemMB > 0
      ? input.totalMemMB
      : undefined;
  const baseReserveMB = Number.isFinite(input.baseReserveMB) ? Math.max(0, input.baseReserveMB as number) : profile.baseReserveMB;
  return hostTelemetrySignalSchema.parse({
    version: HOST_TELEMETRY_VERSION,
    serverId: input.serverId,
    state: input.state,
    role,
    cpuCores,
    cpuAvg60s,
    ...(cpuShortRatio !== undefined ? { cpuShortRatio } : {}),
    availMemMB,
    ...(totalMemMB !== undefined ? { totalMemMB } : {}),
    baseReserveMB,
    netFreeCores: computeNetFreeCores(cpuCores, cpuAvg60s),
    netFreeMemBucketGB: computeNetFreeMemBucketGB(availMemMB, baseReserveMB),
    sampledAt: Number.isFinite(input.sampledAt) ? input.sampledAt : 0,
    ttlMs: input.ttlMs ?? DEFAULT_TELEMETRY_TTL_MS,
    ...(input.memoryBasis !== undefined ? { memoryBasis: input.memoryBasis } : {}),
  });
}
