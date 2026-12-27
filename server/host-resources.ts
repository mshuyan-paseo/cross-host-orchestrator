import { spawn, type ChildProcessByStdio } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { HostResourcesSnapshot, HostResourceCapacityState } from "../shared/host-resources.ts";
import type { DshRecentAgChild, DshSupplierFailureEvent } from "../shared/dsh-supplier-policy.ts";

/**
 * R144 — pure in-memory server resource collector.
 *
 * This module is deliberately independent from the R123/R124 60s telemetry publisher:
 *  - no settings gate: every host that has the plugin installed serves a snapshot;
 *  - no disk write, no workspace metadata write, no transport/queue;
 *  - only a bounded, sanitized metrics document leaves the host (see shared/host-resources.ts).
 *
 * CPU uses a short delta window over cumulative logical-core ticks with a debounce cache.
 * Linux memory uses /proc/meminfo MemAvailable plus cgroup v2/v1 finite quotas below host totals.
 * Windows memory uses a persistent hidden non-interactive PowerShell worker calling
 * GlobalMemoryStatusEx once and answering newline requests with total/available physical
 * memory (plus available page file for diagnostics), falling back silently to os.totalmem/freemem.
 */

export const HOST_RESOURCES_LINUX_PATHS = Object.freeze({
  procMeminfo: "/proc/meminfo",
  cgroupV2MemoryMax: "/sys/fs/cgroup/memory.max",
  cgroupV2MemoryCurrent: "/sys/fs/cgroup/memory.current",
  cgroupV2CpuMax: "/sys/fs/cgroup/cpu.max",
  cgroupV2CpuStat: "/sys/fs/cgroup/cpu.stat",
  cgroupV1MemoryLimit: "/sys/fs/cgroup/memory/memory.limit_in_bytes",
  cgroupV1MemoryUsage: "/sys/fs/cgroup/memory/memory.usage_in_bytes",
  cgroupV1CpuQuota: "/sys/fs/cgroup/cpu/cpu.cfs_quota_us",
  cgroupV1CpuPeriod: "/sys/fs/cgroup/cpu/cpu.cfs_period_us",
  cgroupV1CpuQuotaAlt: "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us",
  cgroupV1CpuPeriodAlt: "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us",
  cgroupV1CpuAcctUsage: "/sys/fs/cgroup/cpuacct/cpuacct.usage",
  cgroupV1CpuAcctUsageAlt: "/sys/fs/cgroup/cpu,cpuacct/cpuacct.usage",
});

export const DEFAULT_HOST_RESOURCES_CPU_DEBOUNCE_MS = 1_000;
/** R151: one pure in-memory tick-window ring drives both cpuPercent and the 60s sliding mean. */
export const DEFAULT_HOST_RESOURCES_CPU_WINDOW_MS = 60_000;
export const HOST_RESOURCES_CPU_RING_CAPACITY = 256;
/** R188: fixed in-memory CPU sampling cadence per host, completely decoupled from UI refresh. */
export const HOST_RESOURCES_CPU_SAMPLE_INTERVAL_MS = 5_000;
/**
 * R188: a gap above this threshold (sleep/resume, process stall, timer suspension) is a
 * discontinuity: the counters are re-baselined and no super-long sample enters the ring.
 */
export const HOST_RESOURCES_CPU_MAX_SAMPLE_GAP_MS = 15_000;
export const DEFAULT_LOCAL_ACTIVITY_TIMEOUT_MS = 750;
export const DEFAULT_WINDOWS_HOST_MEMORY_STARTUP_TIMEOUT_MS = 8_000;
export const DEFAULT_WINDOWS_HOST_MEMORY_QUERY_TIMEOUT_MS = 1_000;

const CGROUP_FINITE_LIMIT_CEILING_BYTES = 2 ** 60;

export interface HostResourceSchedulingHint {
  paused?: boolean;
  role?: string | null;
  controller?: boolean;
}

export interface HostResourcesDshPolicySnapshot {
  dshPolicyRevision?: number;
  dshRecentFailures?: DshSupplierFailureEvent[];
  dshRecentAgChildren?: DshRecentAgChild[];
}

export interface HostResourcesPaseoLike {
  hosts?: {
    list?: () => Promise<{ self?: { serverId?: string } } | undefined | null>;
  };
  agents?: {
    list?: (input: { includeBackground: boolean; page: { limit: number; cursor?: string } }) => Promise<{
      entries?: Array<{ agent?: { status?: string; provider?: string } | null } | null>;
      pageInfo?: { hasMore?: boolean; nextCursor?: string | null } | null;
    } | null | undefined>;
  };
}

export interface HostResourcesServiceOptions {
  serverId?: string;
  hostname?: string;
  platform?: NodeJS.Platform | string;
  cpuCount?: number;
  cpuTimes?: () => readonly CpuTimesLike[];
  now?: () => number;
  minCpuSampleIntervalMs?: number;
  readFileText?: (path: string) => Promise<string> | string;
  procMeminfoPath?: string;
  runWindowsQuery?: () => Promise<string> | string;
  totalmemBytes?: () => number;
  freememBytes?: () => number;
  getScheduling?: () => HostResourceSchedulingHint | null | undefined;
  resolveServerId?: (paseo?: HostResourcesPaseoLike | null) => Promise<string | undefined> | string | undefined;
  /** R151: bounded in-memory agents.list read used only to count local running sessions. */
  localActivityTimeoutMs?: number;
  /** R188: fixed CPU sampler interval (tests may shorten); defaults to 5s. */
  sampleIntervalMs?: number;
  /** R188: abnormal-gap threshold for re-baseline (tests may inject); defaults to 15s. */
  maxCpuSampleGapMs?: number;
  /** R188: injectable interval primitives for deterministic lifecycle tests. */
  setIntervalFn?: (handler: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
  /** R188: false disables the fixed sampler (deterministic legacy tests only). */
  autoSample?: boolean;
  /**
   * R200: optional pure in-memory DSH supplier policy revision + bounded sanitized recent
   * observations. When provided, get-host-resources adds the additive optional fields; when
   * omitted (legacy callers/tests), snapshots remain byte-for-byte compatible.
   */
  getDshPolicyState?: () => HostResourcesDshPolicySnapshot | null | undefined;
}

export interface HostResourcesService {
  getSnapshot(paseo?: HostResourcesPaseoLike | null): Promise<HostResourcesSnapshot>;
  dispose(): void;
}

export interface HostCpuWindowSample {
  readonly at: number;
  readonly ratio: number;
  readonly weight: number;
}

/**
 * R151: pure sliding-window accumulator over the SINGLE tick sampler output. Both the short
 * cpuPercent and cpuAvg60s come from the same sampled deltas; no second averager or timer exists.
 * The ring is bounded, timestamps older than 60s are evicted, and only real measured windows enter.
 */
export function appendHostCpuWindowSample(
  ring: HostCpuWindowSample[],
  sample: HostCpuWindowSample,
  options: { windowMs?: number; capacity?: number } = {},
): { ring: HostCpuWindowSample[]; average: number; spanMs: number } {
  const windowMs = Math.max(1, options.windowMs ?? DEFAULT_HOST_RESOURCES_CPU_WINDOW_MS);
  const capacity = Math.max(1, Math.floor(options.capacity ?? HOST_RESOURCES_CPU_RING_CAPACITY));
  const at = Number.isFinite(sample.at) ? sample.at : 0;
  const ratio = clamp01(sample.ratio);
  const weight = Number.isFinite(sample.weight) && sample.weight > 0 ? sample.weight : 1;
  const cutoff = at - windowMs;
  const next: HostCpuWindowSample[] = ring.filter((entry) => entry.at > cutoff).map((entry) => ({ ...entry }));
  next.push({ at, ratio, weight });
  while (next.length > capacity) next.shift();
  let weighted = 0;
  let totalWeight = 0;
  // R188: each sample describes the interval (at - weight, at]. The true recent-60s mean clips
  // the oldest interval at the window edge instead of counting it whole or dropping it early.
  for (const entry of next) {
    const overlap = Math.min(entry.at, at) - Math.max(entry.at - entry.weight, cutoff);
    if (overlap > 0) {
      weighted += entry.ratio * overlap;
      totalWeight += overlap;
    }
  }
  return {
    ring: next,
    average: totalWeight > 0 ? clamp01(weighted / totalWeight) : ratio,
    spanMs: totalWeight > 0 ? Math.min(windowMs, totalWeight) : 0,
  };
}

/**
 * R151: count local running sessions purely from the public in-memory agents list.
 * Never touches disk, workspace metadata, agent metadata or any write API. A bounded timeout or
 * any listing failure returns null/null (honest unavailable), never a fabricated zero.
 */
export async function countLocalRunningSessions(
  paseo: HostResourcesPaseoLike | null | undefined,
  options: { timeoutMs?: number; pageLimit?: number; maxPages?: number } = {},
): Promise<{ runningCount: number | null; dshRunningCount: number | null }> {
  const list = paseo?.agents?.list;
  if (typeof list !== "function") return { runningCount: null, dshRunningCount: null };
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_LOCAL_ACTIVITY_TIMEOUT_MS);
  const pageLimit = Math.max(1, Math.floor(options.pageLimit ?? 200));
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? 10));
  const consume = async (): Promise<{ runningCount: number; dshRunningCount: number }> => {
    let runningCount = 0;
    let dshRunningCount = 0;
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < maxPages; page += 1) {
      const result = await list.call(paseo?.agents, {
        includeBackground: true,
        page: { limit: pageLimit, ...(cursor ? { cursor } : {}) },
      });
      for (const entry of Array.isArray(result?.entries) ? result.entries : []) {
        const agent = entry?.agent;
        if (!agent || typeof agent !== "object") continue;
        const status = typeof agent.status === "string" ? agent.status : "";
        if (status !== "running" && status !== "initializing") continue;
        runningCount += 1;
        const provider = typeof agent.provider === "string" ? agent.provider.trim().toLowerCase() : "";
        if (provider === "dsh-managed" || provider.startsWith("dsh-managed/")) dshRunningCount += 1;
      }
      const pageInfo = result?.pageInfo;
      if (pageInfo?.hasMore !== true) break;
      const next = typeof pageInfo.nextCursor === "string" && pageInfo.nextCursor.length > 0 ? pageInfo.nextCursor : null;
      if (!next || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
    return { runningCount, dshRunningCount };
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const counted = await Promise.race([
      consume(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (!counted) return { runningCount: null, dshRunningCount: null };
    return counted;
  } catch {
    return { runningCount: null, dshRunningCount: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* --------------------------------------------------------------------------------------------- */
/* Small numeric helpers                                                                         */
/* --------------------------------------------------------------------------------------------- */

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

function finiteNonNegative(value: unknown): number | null {
  const number = typeof value === "string" && value.trim() === "" ? Number.NaN : Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function safeHostTotalMB(options: HostResourcesServiceOptions, bytesValue: number | null): number {
  if (bytesValue !== null && bytesValue > 0) return Math.max(0, Math.round(bytesValue / (1024 * 1024)));
  let bytes = 0;
  try {
    bytes = options.totalmemBytes ? options.totalmemBytes() : os.totalmem();
  } catch {
    bytes = 0;
  }
  return Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / (1024 * 1024)) : 0;
}

function safeHostFreeMB(options: HostResourcesServiceOptions, bytesValue: number | null): number {
  if (bytesValue !== null && bytesValue > 0) return Math.max(0, Math.round(bytesValue / (1024 * 1024)));
  let bytes = 0;
  try {
    bytes = options.freememBytes ? options.freememBytes() : os.freemem();
  } catch {
    bytes = 0;
  }
  return Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / (1024 * 1024)) : 0;
}

/* --------------------------------------------------------------------------------------------- */
/* CPU delta                                                                                     */
/* --------------------------------------------------------------------------------------------- */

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
  busy: number;
  idle: number;
  total: number;
}

function normalizeCpuTimes(cpus: readonly CpuTimesLike[]): CpuCounters {
  let busy = 0;
  let idle = 0;
  for (const cpu of Array.isArray(cpus) ? cpus : []) {
    const times = cpu?.times;
    if (!times) continue;
    const idleTicks = Number.isFinite(times.idle) ? Number(times.idle) : 0;
    const busyTicks = [times.user, times.nice, times.sys, times.irq].reduce<number>(
      (sum, value) => sum + (Number.isFinite(value) ? Number(value) : 0),
      0,
    );
    busy += Math.max(0, busyTicks);
    idle += Math.max(0, idleTicks);
  }
  return { busy, idle, total: busy + idle };
}

/* --------------------------------------------------------------------------------------------- */
/* Linux /proc/meminfo + cgroup                                                                  */
/* --------------------------------------------------------------------------------------------- */

/** Parse `MemTotal:` and `MemAvailable:` (kB). Returns null when either line is missing/invalid. */
export function parseLinuxMeminfo(content: string): { totalKB: number; availKB: number } | null {
  if (typeof content !== "string") return null;
  const total = /^\s*MemTotal:\s*(\d+)\s*kB\s*$/m.exec(content);
  const avail = /^\s*MemAvailable:\s*(\d+)\s*kB\s*$/m.exec(content);
  if (!total || !avail) return null;
  const totalKB = Number(total[1]);
  const availKB = Number(avail[1]);
  if (!Number.isFinite(totalKB) || totalKB <= 0 || !Number.isFinite(availKB) || availKB < 0) return null;
  return { totalKB, availKB: Math.min(availKB, totalKB) };
}

export function parseLinuxMeminfoMB(content: string): { totalMemMB: number; availMemMB: number } | null {
  const parsed = parseLinuxMeminfo(content);
  if (!parsed) return null;
  const totalMemMB = Math.round(parsed.totalKB / 1024);
  const availMemMB = Math.min(totalMemMB, Math.round(parsed.availKB / 1024));
  return { totalMemMB, availMemMB };
}

/** Parse a cgroup byte limit; "max", negative numbers, 0 and huge v1 sentinels mean unlimited. */
export function parseCgroupFiniteBytes(text: string | null | undefined): number | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed === "max") return null;
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0 || value >= CGROUP_FINITE_LIMIT_CEILING_BYTES) return null;
  return value;
}

export interface EffectiveCpuInfo {
  cores: number;
  capped: boolean;
}

/** Parse cgroup v2 `cpu.max` ("max 100000" or "$QUOTA $PERIOD"). */
export function parseCgroupV2CpuMax(text: string | null | undefined, hostCores: number): EffectiveCpuInfo | null {
  if (typeof text !== "string") return null;
  const parts = text.trim().split(/\s+/);
  if (parts.length < 1 || parts[0] === "max") return null;
  const quota = finiteNonNegative(parts[0]);
  const period = parts.length > 1 ? finiteNonNegative(parts[1]) : 100_000;
  if (quota === null || quota <= 0 || period === null || period <= 0) return null;
  return effectiveCoresFromQuota(quota / period, hostCores);
}

export function parseCgroupV1CpuQuota(
  quotaText: string | null | undefined,
  periodText: string | null | undefined,
  hostCores: number,
): EffectiveCpuInfo | null {
  const quota = finiteNonNegative(quotaText ?? "");
  const period = finiteNonNegative(periodText ?? "100000");
  if (quota === null || quota <= 0 || period === null || period <= 0) return null;
  return effectiveCoresFromQuota(quota / period, hostCores);
}

function effectiveCoresFromQuota(rawQuotaCores: number, hostCores: number): EffectiveCpuInfo {
  const host = Math.max(0.1, hostCores);
  if (!(rawQuotaCores > 0) || !(rawQuotaCores < host)) return { cores: roundTo(host, 1), capped: false };
  const effective = Math.max(0.1, roundTo(Math.min(host, rawQuotaCores), 1));
  return { cores: effective, capped: true };
}

/** Parse cumulative container CPU time from cgroup v2 `cpu.stat` (`usage_usec <microseconds>`). */
export function parseCgroupV2CpuStatUsageUsec(text: string | null | undefined): number | null {
  if (typeof text !== "string") return null;
  const match = /^\s*usage_usec\s+(\d+)\s*$/m.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Parse cumulative container CPU time from cgroup v1 `cpuacct.usage` (nanoseconds). */
export function parseCgroupV1CpuAcctUsageNs(text: string | null | undefined): number | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/* --------------------------------------------------------------------------------------------- */
/* Windows GlobalMemoryStatusEx worker                                                           */
/* --------------------------------------------------------------------------------------------- */

export const WINDOWS_HOST_MEMORY_WORKER_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -TypeDefinition @\"",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class ChoResourceMemoryStatus {",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  private class MEMORYSTATUSEX {",
  "    public uint dwLength; public uint dwMemoryLoad;",
  "    public ulong ullTotalPhys; public ulong ullAvailPhys;",
  "    public ulong ullTotalPageFile; public ulong ullAvailPageFile;",
  "    public ulong ullTotalVirtual; public ulong ullAvailVirtual; public ulong ullAvailExtendedVirtual;",
  "    public MEMORYSTATUSEX() { dwLength = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX)); }",
  "  }",
  "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
  "  private static extern bool GlobalMemoryStatusEx([In, Out] MEMORYSTATUSEX lpBuffer);",
  "  public static string Read() {",
  "    MEMORYSTATUSEX m = new MEMORYSTATUSEX();",
  "    if (!GlobalMemoryStatusEx(m)) { return \"0 0 0\"; }",
  "    return string.Format(\"{0} {1} {2}\", (ulong)(m.ullTotalPhys / 1024UL), (ulong)(m.ullAvailPhys / 1024UL), (ulong)(m.ullAvailPageFile / 1024UL));",
  "  }",
  "}",
  "\"@",
  "[Console]::Out.WriteLine('READY')",
  "[Console]::Out.Flush()",
  "while ($true) {",
  "  $line = [Console]::In.ReadLine()",
  "  if ($null -eq $line -or $line -eq 'exit') { break }",
  "  try { [Console]::Out.WriteLine([ChoResourceMemoryStatus]::Read()); [Console]::Out.Flush() } catch { [Console]::Out.WriteLine('ERR'); [Console]::Out.Flush() }",
  "}",
].join("\n");

/** Parse the worker's "totalPhysKB availPhysKB [availPageFileKB]" line. */
export function parseWindowsMemoryStatusOutput(stdout: string): { totalKB: number; availKB: number } | null {
  if (typeof stdout !== "string") return null;
  const numbers = stdout
    .trim()
    .split(/\s+/)
    .map((token) => Number(token))
    .filter((value) => Number.isFinite(value) && value >= 0);
  if (numbers.length < 2) return null;
  const totalKB = numbers[0] as number;
  const availKB = numbers[1] as number;
  if (!(totalKB > 0) || !(availKB >= 0)) return null;
  return { totalKB, availKB };
}

interface WindowsResourceWorker {
  query(timeoutMs: number): Promise<string>;
  dispose(): void;
}

function windowsPowerShellExecutable(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? "";
  return systemRoot ? join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
}

function createWindowsResourceWorker(options: { startupTimeoutMs?: number; executable?: string } = {}): WindowsResourceWorker {
  let child: ChildProcessByStdio<Writable, Readable, null> | null = null;
  let ready = false;
  let stdoutBuffer = "";
  let disposed = false;
  let chain: Promise<unknown> = Promise.resolve();
  let pending: { resolve: (value: string) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  const readyWaiters: Array<{ resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];

  const rejectWaiters = (error: Error) => {
    for (const waiter of readyWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };
  const dropChild = (error: Error) => {
    const proc = child;
    child = null;
    ready = false;
    stdoutBuffer = "";
    rejectWaiters(error);
    if (pending) {
      const current = pending;
      pending = null;
      clearTimeout(current.timer);
      current.reject(error);
    }
    if (proc) {
      try { proc.stdin.end("exit\n"); } catch { /* closing race */ }
      try { proc.kill(); } catch { /* kill race */ }
    }
  };
  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (trimmed === "READY") {
      ready = true;
      for (const waiter of readyWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
      return;
    }
    if (!pending) return;
    const current = pending;
    pending = null;
    clearTimeout(current.timer);
    if (trimmed.length === 0 || trimmed === "ERR" || trimmed === "0 0 0") current.reject(new Error("windows resource memory query failed"));
    else current.resolve(trimmed);
  };
  const ensureChild = (): Promise<void> => {
    if (disposed) return Promise.reject(new Error("windows resource memory worker disposed"));
    if (child && ready) return Promise.resolve();
    if (!child) {
      const encoded = Buffer.from(WINDOWS_HOST_MEMORY_WORKER_SCRIPT, "utf16le").toString("base64");
      try {
        const proc = spawn(options.executable ?? windowsPowerShellExecutable(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
          windowsHide: true,
          stdio: ["pipe", "pipe", "ignore"],
          shell: false,
        });
        child = proc;
        stdoutBuffer = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          if (child !== proc) return;
          stdoutBuffer += chunk;
          for (;;) {
            const index = stdoutBuffer.indexOf("\n");
            if (index < 0) break;
            const line = stdoutBuffer.slice(0, index).replace(/\r$/, "");
            stdoutBuffer = stdoutBuffer.slice(index + 1);
            handleLine(line);
          }
        });
        proc.on("error", () => { if (child === proc) dropChild(new Error("windows resource memory worker error")); });
        proc.on("exit", () => { if (child === proc) dropChild(new Error("windows resource memory worker exited")); });
        proc.stdin.on("error", () => {});
        proc.unref();
      } catch {
        child = null;
        return Promise.reject(new Error("windows resource memory worker spawn failed"));
      }
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = readyWaiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) readyWaiters.splice(index, 1);
        reject(new Error("windows resource memory worker startup timed out"));
        // Keep the hidden helper warming in the background: the caller falls back silently
        // to os.totalmem/freemem for this sample, and the next poll reuses the ready worker.
      }, Math.max(100, options.startupTimeoutMs ?? DEFAULT_WINDOWS_HOST_MEMORY_STARTUP_TIMEOUT_MS));
      timer.unref?.();
      readyWaiters.push({ resolve, reject, timer });
    });
  };
  const doQuery = async (timeoutMs: number): Promise<string> => {
    await ensureChild();
    const proc = child;
    if (!proc) throw new Error("windows resource memory worker unavailable");
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending && pending.timer === timer) {
          pending = null;
          reject(new Error("windows resource memory query timed out"));
          if (child) dropChild(new Error("windows resource memory query timed out"));
        }
      }, Math.max(100, timeoutMs));
      timer.unref?.();
      pending = {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
        timer,
      };
      try {
        proc.stdin.write("read\n");
      } catch {
        const current = pending;
        pending = null;
        clearTimeout(timer);
        current?.reject(new Error("windows resource memory worker write failed"));
      }
    });
  };
  return {
    query(timeoutMs: number) {
      const run = chain.then(() => doQuery(timeoutMs), () => doQuery(timeoutMs));
      chain = run.then(() => undefined, () => undefined);
      return run;
    },
    dispose() {
      disposed = true;
      if (child) dropChild(new Error("windows resource memory worker disposed"));
    },
  };
}

let defaultWindowsResourceWorker: WindowsResourceWorker | null = null;

/** Query the lazily-started, persistent non-interactive Windows native memory worker. */
export function runWindowsHostMemoryQuery(options: { timeoutMs?: number } = {}): Promise<string> {
  if (!defaultWindowsResourceWorker) defaultWindowsResourceWorker = createWindowsResourceWorker();
  return defaultWindowsResourceWorker.query(Math.max(100, options.timeoutMs ?? DEFAULT_WINDOWS_HOST_MEMORY_QUERY_TIMEOUT_MS));
}

/** Kill the default Windows worker (plugin dispose / deterministic tests). */
export function disposeWindowsHostResourcesWorker(): void {
  if (defaultWindowsResourceWorker) {
    defaultWindowsResourceWorker.dispose();
    defaultWindowsResourceWorker = null;
  }
}

/* --------------------------------------------------------------------------------------------- */
/* Memory sampling                                                                               */
/* --------------------------------------------------------------------------------------------- */

interface MemorySample {
  totalMemMB: number;
  availMemMB: number;
  usedMemMB: number;
  containerCapped: boolean;
}

async function readTextSafe(
  options: HostResourcesServiceOptions,
  path: string,
): Promise<string | null> {
  try {
    const text = options.readFileText ? await options.readFileText(path) : await readFile(path, "utf8");
    return typeof text === "string" ? text : null;
  } catch {
    return null;
  }
}

async function sampleLinuxMemory(options: HostResourcesServiceOptions): Promise<MemorySample> {
  const meminfoText = await readTextSafe(options, options.procMeminfoPath ?? HOST_RESOURCES_LINUX_PATHS.procMeminfo);
  const parsed = meminfoText ? parseLinuxMeminfo(meminfoText) : null;
  let totalMB: number;
  let hostTotalBytes: number;
  if (parsed) {
    hostTotalBytes = parsed.totalKB * 1024;
    totalMB = Math.round(parsed.totalKB / 1024);
    let availMB = Math.min(totalMB, Math.round(parsed.availKB / 1024));
    const hostSample: MemorySample = {
      totalMemMB: totalMB,
      availMemMB: availMB,
      usedMemMB: Math.max(0, totalMB - availMB),
      containerCapped: false,
    };
    // cgroup v2: memory.max + memory.current
    const v2Max = parseCgroupFiniteBytes(await readTextSafe(options, HOST_RESOURCES_LINUX_PATHS.cgroupV2MemoryMax));
    if (v2Max !== null && v2Max < hostTotalBytes) {
      const currentRaw = await readTextSafe(options, HOST_RESOURCES_LINUX_PATHS.cgroupV2MemoryCurrent);
      const current = currentRaw !== null ? parseCgroupFiniteBytes(currentRaw) ?? (currentRaw.trim() === "0" ? 0 : null) : null;
      if (current !== null) return cappedMemorySample(v2Max, current);
    }
    // cgroup v1: memory.limit_in_bytes + memory.usage_in_bytes
    const v1Limit = parseCgroupFiniteBytes(await readTextSafe(options, HOST_RESOURCES_LINUX_PATHS.cgroupV1MemoryLimit));
    if (v1Limit !== null && v1Limit < hostTotalBytes) {
      const usageRaw = await readTextSafe(options, HOST_RESOURCES_LINUX_PATHS.cgroupV1MemoryUsage);
      const usage = usageRaw !== null ? parseCgroupFiniteBytes(usageRaw) ?? (usageRaw.trim() === "0" ? 0 : null) : null;
      if (usage !== null) return cappedMemorySample(v1Limit, usage);
    }
    return hostSample;
  }
  // /proc/meminfo unavailable: degrade silently to OS physical memory.
  totalMB = safeHostTotalMB(options, null);
  const availMB = Math.min(totalMB, safeHostFreeMB(options, null));
  return {
    totalMemMB: totalMB,
    availMemMB: availMB,
    usedMemMB: Math.max(0, totalMB - availMB),
    containerCapped: false,
  };
}

function cappedMemorySample(limitBytes: number, currentBytes: number): MemorySample {
  const totalMemMB = Math.max(0, Math.round(limitBytes / (1024 * 1024)));
  const usedMemMB = Math.min(totalMemMB, Math.max(0, Math.round(currentBytes / (1024 * 1024))));
  return {
    totalMemMB,
    availMemMB: Math.max(0, totalMemMB - usedMemMB),
    usedMemMB,
    containerCapped: true,
  };
}

async function sampleWindowsMemory(options: HostResourcesServiceOptions): Promise<MemorySample> {
  try {
    let stdout: string;
    if (options.runWindowsQuery) {
      stdout = await options.runWindowsQuery();
    } else {
      // First RPC must stay well inside the client's bounded 4s per-host timeout: race the
      // persistent worker with a short cold-start budget; it keeps warming and later polls
      // receive native GlobalMemoryStatusEx values.
      const query = runWindowsHostMemoryQuery();
      stdout = await new Promise<string>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error("windows resource memory cold-start budget"));
        }, 800);
        timer.unref?.();
        query.then(
          (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          },
          (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
          },
        );
      });
    }
    const parsed = parseWindowsMemoryStatusOutput(stdout);
    if (parsed) {
      const totalMemMB = Math.max(0, Math.round(parsed.totalKB / 1024));
      const availMemMB = Math.min(totalMemMB, Math.max(0, Math.round(parsed.availKB / 1024)));
      return { totalMemMB, availMemMB, usedMemMB: Math.max(0, totalMemMB - availMemMB), containerCapped: false };
    }
  } catch {
    // Native error details (possibly paths/stderr) are intentionally discarded.
  }
  return fallbackMemorySample(options);
}

function fallbackMemorySample(options: HostResourcesServiceOptions): MemorySample {
  const totalMemMB = safeHostTotalMB(options, null);
  const availMemMB = Math.min(totalMemMB, safeHostFreeMB(options, null));
  return { totalMemMB, availMemMB, usedMemMB: Math.max(0, totalMemMB - availMemMB), containerCapped: false };
}

async function sampleMemory(options: HostResourcesServiceOptions, platform: string): Promise<MemorySample> {
  if (platform === "linux") return await sampleLinuxMemory(options);
  if (platform === "win32") return await sampleWindowsMemory(options);
  return fallbackMemorySample(options);
}

/* --------------------------------------------------------------------------------------------- */
/* CPU quota                                                                                     */
/* --------------------------------------------------------------------------------------------- */

async function sampleCpuQuota(options: HostResourcesServiceOptions, platform: string, hostCores: number): Promise<EffectiveCpuInfo> {
  if (platform !== "linux") return { cores: roundTo(hostCores, 1), capped: false };
  const v2Text = await readTextSafe(options, HOST_RESOURCES_LINUX_PATHS.cgroupV2CpuMax);
  const v2 = parseCgroupV2CpuMax(v2Text, hostCores);
  if (v2) return v2;
  let quotaText = await readTextSafe(options, HOST_RESOURCES_LINUX_PATHS.cgroupV1CpuQuota);
  let periodText = await readTextSafe(options, HOST_RESOURCES_LINUX_PATHS.cgroupV1CpuPeriod);
  if (quotaText === null) {
    quotaText = await readTextSafe(options, HOST_RESOURCES_LINUX_PATHS.cgroupV1CpuQuotaAlt);
    if (periodText === null) periodText = await readTextSafe(options, HOST_RESOURCES_LINUX_PATHS.cgroupV1CpuPeriodAlt);
  }
  const v1 = parseCgroupV1CpuQuota(quotaText, periodText, hostCores);
  if (v1) return v1;
  return { cores: roundTo(hostCores, 1), capped: false };
}

type CgroupCpuSource = "v2-cpu.stat" | "v1-cpuacct.usage";

interface CgroupCpuCounters {
  source: CgroupCpuSource;
  usageUnits: number;
  unitsPerSecond: number;
}

interface CgroupCpuSample extends CgroupCpuCounters {
  sampledAt: number;
}

/**
 * R188 r2 R-01 — completion-order guard for asynchronous CPU sampling. Background ticks and
 * getSnapshot reads overlap; a ticket is allocated when the sample's logical time is captured.
 * Once a newer ticket has been applied, an older ticket that resumes later is stale and must be
 * discarded instead of comparing its old timestamp with the newer baseline (which looked like a
 * negative elapsed / wall-clock rollback and wiped the warmed window).
 */
interface CpuSampleTicket {
  sequence: number;
  at: number;
}

/**
 * Read real container CPU accounting when available. cgroup v2 `cpu.stat` `usage_usec` is in
 * microseconds; cgroup v1 `cpuacct.usage` is in nanoseconds (common cpuacct and cpu,cpuacct mounts).
 * A missing/malformed file returns null so the caller can gracefully fall back to host scaling.
 */
async function sampleCgroupCpuCounters(options: HostResourcesServiceOptions): Promise<CgroupCpuCounters | null> {
  const v2Text = await readTextSafe(options, HOST_RESOURCES_LINUX_PATHS.cgroupV2CpuStat);
  const v2Usage = parseCgroupV2CpuStatUsageUsec(v2Text);
  if (v2Usage !== null) {
    return { source: "v2-cpu.stat", usageUnits: v2Usage, unitsPerSecond: 1_000_000 };
  }
  let v1Text = await readTextSafe(options, HOST_RESOURCES_LINUX_PATHS.cgroupV1CpuAcctUsage);
  let v1Usage = parseCgroupV1CpuAcctUsageNs(v1Text);
  if (v1Usage === null) {
    v1Text = await readTextSafe(options, HOST_RESOURCES_LINUX_PATHS.cgroupV1CpuAcctUsageAlt);
    v1Usage = parseCgroupV1CpuAcctUsageNs(v1Text);
  }
  if (v1Usage !== null) {
    return { source: "v1-cpuacct.usage", usageUnits: v1Usage, unitsPerSecond: 1_000_000_000 };
  }
  return null;
}

/* --------------------------------------------------------------------------------------------- */
/* Scheduling label                                                                              */
/* --------------------------------------------------------------------------------------------- */

/**
 * R188 — lifecycle-only label for the legacy `capacityState` snapshot field. The old local
 * short-window cruise/full judgement was removed: evaluateHost is the only capacity judge, so a
 * ready ordinary host is always published as "open" regardless of its instantaneous load.
 */
function deriveCapacityLifecycleState(scheduling: HostResourceSchedulingHint | null | undefined, cpuReady: boolean): HostResourceCapacityState {
  if (scheduling === null || scheduling === undefined) return "unknown";
  if (scheduling.paused === true) return "paused";
  if (scheduling.controller === true) return "controller";
  if (!cpuReady) return "unknown";
  return "open";
}

/* --------------------------------------------------------------------------------------------- */
/* Service                                                                                       */
/* --------------------------------------------------------------------------------------------- */

export function createHostResourcesService(options: HostResourcesServiceOptions = {}): HostResourcesService {
  const now = options.now ?? (() => Date.now());
  const platform = String(options.platform ?? process.platform);
  const hostname = (options.hostname?.trim() || String(os.hostname() || "unknown-host")).slice(0, 255);
  const debounceMs = Math.max(0, options.minCpuSampleIntervalMs ?? DEFAULT_HOST_RESOURCES_CPU_DEBOUNCE_MS);
  const maxCpuSampleGapMs = Math.max(1, Number.isFinite(options.maxCpuSampleGapMs) ? Number(options.maxCpuSampleGapMs) : HOST_RESOURCES_CPU_MAX_SAMPLE_GAP_MS);
  const cpuSampler = options.cpuTimes ?? (() => os.cpus());
  let cachedServerId: string | undefined = options.serverId?.trim() || undefined;
  let disposed = false;

  let hostCores = 1;
  try {
    const raw = options.cpuCount ?? (cpuSampler()?.length ?? 1);
    hostCores = Number.isFinite(raw) && raw > 0 ? raw : 1;
  } catch {
    hostCores = 1;
  }

  let previousCpu: CpuCounters | null = null;
  let previousCpuAt = now();
  try {
    previousCpu = normalizeCpuTimes(cpuSampler());
    if (!(previousCpu.total > 0)) previousCpu = null;
  } catch {
    previousCpu = null;
  }
  let cachedRatio: number | null = null;
  let lastCpuComputedAt = Number.NEGATIVE_INFINITY;
  let previousCgroupCpu: CgroupCpuSample | null = null;
  let cachedCgroupRatio: number | null = null;
  let lastCgroupComputedAt = Number.NEGATIVE_INFINITY;
  let cpuSampleSequence = 0;
  let latestAppliedCpuSampleSequence = 0;
  let latestAppliedCpuSampleAt = Number.NEGATIVE_INFINITY;
  const beginCpuSample = (at: number): CpuSampleTicket => ({ sequence: ++cpuSampleSequence, at });
  const isStaleCpuSample = (ticket: CpuSampleTicket): boolean => ticket.sequence < latestAppliedCpuSampleSequence;
  const markCpuSampleApplied = (ticket: CpuSampleTicket): void => {
    latestAppliedCpuSampleSequence = ticket.sequence;
    if (Number.isFinite(ticket.at)) latestAppliedCpuSampleAt = ticket.at;
  };
  // R151: the one bounded in-memory tick-window ring. Every real measured delta (host ticks or
  // Linux cgroup accounting) is appended here exactly once; debounced calls never append.
  let cpuWindowRing: HostCpuWindowSample[] = [];
  let slidingCpuAverage: number | null = null;
  let slidingSpanMs = 0;
  const clearCpuWindow = () => {
    cpuWindowRing = [];
    slidingCpuAverage = null;
    slidingSpanMs = 0;
  };
  const recordCpuWindow = (at: number, ratio: number, weight: number) => {
    const next = appendHostCpuWindowSample(cpuWindowRing, { at, ratio, weight });
    cpuWindowRing = next.ring;
    slidingCpuAverage = next.average;
    slidingSpanMs = next.spanMs;
  };
  const localActivityTimeoutMs = Math.max(
    1,
    Number.isFinite(options.localActivityTimeoutMs) ? Number(options.localActivityTimeoutMs) : DEFAULT_LOCAL_ACTIVITY_TIMEOUT_MS,
  );

  const resolveServerId = async (paseo?: HostResourcesPaseoLike | null): Promise<string> => {
    if (cachedServerId) return cachedServerId;
    try {
      let resolved: string | undefined;
      if (options.resolveServerId) resolved = await options.resolveServerId(paseo);
      else if (paseo && typeof paseo.hosts?.list === "function") {
        const directory = await paseo.hosts.list();
        resolved = directory?.self?.serverId;
      }
      if (typeof resolved === "string" && resolved.trim().length > 0) {
        cachedServerId = resolved.trim();
        return cachedServerId;
      }
    } catch {
      // identity lookup is best-effort; the next RPC retries
    }
    return hostname || "local-host";
  };

  const nextCpuRatio = (ticket: CpuSampleTicket, effectiveCores: number, cpuCapped: boolean): number | null => {
    if (disposed) return cachedRatio;
    // R188 r2 R-01: out-of-order completion of an older read is not a clock discontinuity.
    if (isStaleCpuSample(ticket)) return cachedRatio;
    const sampledAt = ticket.at;
    let counters: CpuCounters | null = null;
    try {
      counters = normalizeCpuTimes(cpuSampler());
    } catch {
      counters = null;
    }
    if (!counters || !(counters.total > 0)) return cachedRatio;
    markCpuSampleApplied(ticket);
    if (previousCpu === null) {
      previousCpu = counters;
      previousCpuAt = sampledAt;
      return cachedRatio;
    }
    const elapsedMs = sampledAt - previousCpuAt;
    // R188: sleep/resume, timer suspension, wall-clock rollback or an abnormally long gap is a
    // discontinuity. Re-baseline and drop the stale ring so no giant sample can dominate the mean.
    if (!Number.isFinite(elapsedMs) || elapsedMs > maxCpuSampleGapMs || elapsedMs < 0) {
      previousCpu = counters;
      previousCpuAt = sampledAt;
      cachedRatio = null;
      lastCpuComputedAt = Number.NEGATIVE_INFINITY;
      clearCpuWindow();
      return null;
    }
    {
      const totalDelta = counters.total - previousCpu.total;
      const idleDelta = counters.idle - previousCpu.idle;
      const busyDelta = totalDelta - idleDelta;
      // Counter rollback/wrap (any cumulative component went backwards) is also a re-baseline.
      if (totalDelta < 0 || idleDelta < 0 || busyDelta < 0) {
        previousCpu = counters;
        previousCpuAt = sampledAt;
        cachedRatio = null;
        lastCpuComputedAt = Number.NEGATIVE_INFINITY;
        clearCpuWindow();
        return null;
      }
      if (totalDelta > 0 && idleDelta >= 0) {
        const withinDebounce = cachedRatio !== null && sampledAt - lastCpuComputedAt < debounceMs;
        if (!withinDebounce) {
          const hostBusyRatio = clamp01(1 - idleDelta / totalDelta);
          const scaled = cpuCapped ? (hostBusyRatio * hostCores) / Math.max(0.1, effectiveCores) : hostBusyRatio;
          cachedRatio = clamp01(scaled);
          // R188: weight by real elapsed time. The tick-delta fallback only covers degenerate
          // zero-elapsed synthetic calls (for example a test snapshot at the exact creation ms).
          recordCpuWindow(sampledAt, cachedRatio, elapsedMs > 0 ? elapsedMs : Math.max(1, totalDelta));
          previousCpu = counters;
          previousCpuAt = sampledAt;
          lastCpuComputedAt = sampledAt;
        }
      }
    }
    return cachedRatio;
  };

  /**
   * Real container CPU accounting: Δusage / (quotaCores * Δt). The first readable sample is only a
   * baseline (null -> cpuReady:false); a later sample with zero Δusage is a genuine ready 0% (idle
   * container). The same min-sample debounce applies to avoid high-frequency jitter.
   */
  const nextCgroupCpuRatio = (current: CgroupCpuCounters, ticket: CpuSampleTicket, quotaCores: number): number | null => {
    if (disposed) return cachedCgroupRatio;
    // R188 r2 R-01: discard a stale older read that lost the race to a newer sample.
    if (isStaleCpuSample(ticket)) return cachedCgroupRatio;
    markCpuSampleApplied(ticket);
    const sampledAt = ticket.at;
    if (!previousCgroupCpu || previousCgroupCpu.source !== current.source) {
      previousCgroupCpu = { ...current, sampledAt };
      cachedCgroupRatio = null;
      lastCgroupComputedAt = Number.NEGATIVE_INFINITY;
      clearCpuWindow();
      return null;
    }
    const elapsedMs = sampledAt - previousCgroupCpu.sampledAt;
    // R188 r2 R-02: the cgroup path shares the host-counter rules exactly. Wall-clock rollback
    // (negative elapsed) and gaps above max are discontinuities: drop the warm ring and re-baseline.
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > maxCpuSampleGapMs) {
      previousCgroupCpu = { ...current, sampledAt };
      cachedCgroupRatio = null;
      lastCgroupComputedAt = Number.NEGATIVE_INFINITY;
      clearCpuWindow();
      return null;
    }
    if (elapsedMs === 0) return cachedCgroupRatio;
    const withinDebounce = sampledAt - lastCgroupComputedAt < debounceMs;
    if (withinDebounce && lastCgroupComputedAt !== Number.NEGATIVE_INFINITY) return cachedCgroupRatio;
    const usageDelta = current.usageUnits - previousCgroupCpu.usageUnits;
    if (!(usageDelta >= 0)) {
      // Counter reset/wrap: re-baseline and wait for the next real delta.
      previousCgroupCpu = { ...current, sampledAt };
      cachedCgroupRatio = null;
      lastCgroupComputedAt = Number.NEGATIVE_INFINITY;
      clearCpuWindow();
      return null;
    }
    const capacityCoreSeconds = Math.max(0.1, quotaCores) * (elapsedMs / 1000);
    const usedCoreSeconds = usageDelta / current.unitsPerSecond;
    cachedCgroupRatio = clamp01(capacityCoreSeconds > 0 ? usedCoreSeconds / capacityCoreSeconds : 0);
    recordCpuWindow(sampledAt, cachedCgroupRatio, Math.max(1, elapsedMs));
    previousCgroupCpu = { ...current, sampledAt };
    lastCgroupComputedAt = sampledAt;
    return cachedCgroupRatio;
  };

  // R188: Linux container accounting needs an async baseline read. Prime it once at creation
  // (CPU counters/quota files only) so the very first fixed tick already yields a real sample.
  let primeCpuBaselinePromise: Promise<void> = Promise.resolve();
  if (platform === "linux") {
    primeCpuBaselinePromise = (async () => {
      try {
        const sampledAt = now();
        const [quota, cgroupCpu] = await Promise.all([
          sampleCpuQuota(options, platform, hostCores),
          sampleCgroupCpuCounters(options),
        ]);
        if (disposed || !cgroupCpu || previousCgroupCpu) return;
        const effectiveCores = Math.max(0.1, Math.min(hostCores, quota.cores));
        previousCgroupCpu = { ...cgroupCpu, sampledAt };
        void effectiveCores;
      } catch {
        // Best effort: a later tick/getSnapshot sets the baseline when files become readable.
      }
    })();
  }

  // R188 fixed CPU-only sampler: every tick reads CPU counters (and on Linux container hosts the
  // same cgroup usage/quota files getSnapshot uses). It never reads memory, lists agents, touches
  // disk for writes, writes metadata, sends network requests or spawns child processes.
  let backgroundSampling = false;
  const runBackgroundCpuSample = async (): Promise<void> => {
    if (disposed || backgroundSampling) return;
    backgroundSampling = true;
    try {
      await primeCpuBaselinePromise;
      if (disposed) return;
      const sampledAt = now();
      const ticket = beginCpuSample(sampledAt);
      if (platform === "linux") {
        const [quota, cgroupCpu] = await Promise.all([
          sampleCpuQuota(options, platform, hostCores),
          sampleCgroupCpuCounters(options),
        ]);
        if (disposed) return;
        const effectiveCores = Math.max(0.1, Math.min(hostCores, quota.cores));
        if (cgroupCpu) nextCgroupCpuRatio(cgroupCpu, ticket, effectiveCores);
        else nextCpuRatio(ticket, effectiveCores, quota.capped);
      } else {
        nextCpuRatio(ticket, hostCores, false);
      }
    } catch {
      // A failed background read never breaks snapshots; the next real delta re-baselines.
    } finally {
      backgroundSampling = false;
    }
  };

  let samplerHandle: unknown = null;
  if (options.autoSample !== false) {
    const intervalMs = Math.max(1, Number.isFinite(options.sampleIntervalMs) ? Number(options.sampleIntervalMs) : HOST_RESOURCES_CPU_SAMPLE_INTERVAL_MS);
    const schedule = options.setIntervalFn ?? ((handler: () => void, ms: number) => setInterval(handler, ms));
    try {
      samplerHandle = schedule(() => { void runBackgroundCpuSample(); }, intervalMs);
      const handle = samplerHandle as { unref?: () => void } | null;
      handle?.unref?.();
    } catch {
      samplerHandle = null;
    }
  }

  return {
    async getSnapshot(paseo?: HostResourcesPaseoLike | null): Promise<HostResourcesSnapshot> {
      await primeCpuBaselinePromise;
      const sampledAt = now();
      const cpuTicket = beginCpuSample(sampledAt);
      const [memory, quota, cgroupCpu, localRunning] = await Promise.all([
        sampleMemory(options, platform),
        sampleCpuQuota(options, platform, hostCores),
        platform === "linux" ? sampleCgroupCpuCounters(options) : Promise.resolve(null),
        countLocalRunningSessions(paseo, { timeoutMs: localActivityTimeoutMs }),
      ]);
      const effectiveCores = Math.max(0.1, Math.min(hostCores, quota.cores));
      const cpuCores = roundTo(effectiveCores, 1);
      // Prefer real container CPU accounting on Linux when readable; only fall back to host-tick
      // scaling (possibly quota-scaled) when cgroup CPU statistics are unavailable/malformed.
      const ratio = cgroupCpu
        ? nextCgroupCpuRatio(cgroupCpu, cpuTicket, effectiveCores)
        : nextCpuRatio(cpuTicket, effectiveCores, quota.capped);
      const cpuReady = ratio !== null;
      const cpuUsageRatio = cpuReady ? clamp01(ratio as number) : null;
      const cpuUsedCores = cpuUsageRatio !== null ? Math.min(cpuCores, Math.max(0, roundTo(cpuCores * cpuUsageRatio, 1))) : null;
      const cpuPercent = cpuUsageRatio !== null ? Math.min(100, Math.max(0, Math.round(cpuUsageRatio * 100))) : null;
      const cpuAvg60s = cpuReady && slidingCpuAverage !== null ? roundTo(clamp01(slidingCpuAverage), 4) : null;
      const cpuAvg60sSpanMs = cpuAvg60s !== null ? Math.min(DEFAULT_HOST_RESOURCES_CPU_WINDOW_MS, Math.max(0, Math.round(slidingSpanMs))) : null;
      const totalMemMB = Math.max(0, memory.totalMemMB);
      const usedMemMB = Math.min(totalMemMB, Math.max(0, memory.usedMemMB));
      const availMemMB = Math.min(totalMemMB, Math.max(0, totalMemMB - usedMemMB));
      const memUsageRatio = totalMemMB > 0 ? clamp01(usedMemMB / totalMemMB) : 0;
      const memPercent = Math.min(100, Math.max(0, Math.round(memUsageRatio * 100)));
      const scheduling = options.getScheduling ? options.getScheduling() : {};
      const capacityState = deriveCapacityLifecycleState(scheduling, cpuReady);
      const hostRole = scheduling?.role === "worker" ? "worker" : "interactive";
      const serverId = await resolveServerId(paseo);
      let dshPolicyState: HostResourcesDshPolicySnapshot | null = null;
      try {
        dshPolicyState = options.getDshPolicyState ? options.getDshPolicyState() ?? null : null;
      } catch {
        dshPolicyState = null;
      }
      const snapshot: HostResourcesSnapshot = {
        serverId: serverId.slice(0, 200),
        hostname,
        platform: platform.slice(0, 32),
        cpuCores,
        cpuUsageRatio,
        cpuUsedCores,
        cpuPercent,
        cpuReady,
        cpuAvg60s,
        cpuAvg60sSpanMs,
        totalMemMB,
        availMemMB,
        usedMemMB,
        memUsageRatio,
        memPercent,
        containerCapped: Boolean(memory.containerCapped || quota.capped),
        capacityState,
        hostRole,
        runningCount: localRunning.runningCount,
        dshRunningCount: localRunning.dshRunningCount,
        ...(dshPolicyState
          ? {
              ...(typeof dshPolicyState.dshPolicyRevision === "number" ? { dshPolicyRevision: dshPolicyState.dshPolicyRevision } : {}),
              ...(Array.isArray(dshPolicyState.dshRecentFailures) ? { dshRecentFailures: dshPolicyState.dshRecentFailures } : {}),
              ...(Array.isArray(dshPolicyState.dshRecentAgChildren) ? { dshRecentAgChildren: dshPolicyState.dshRecentAgChildren } : {}),
            }
          : {}),
        sampledAt: Number.isFinite(sampledAt) && sampledAt >= 0
          ? Math.max(sampledAt, Number.isFinite(latestAppliedCpuSampleAt) ? latestAppliedCpuSampleAt : sampledAt)
          : Date.now(),
      };
      return snapshot;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (samplerHandle !== null && samplerHandle !== undefined) {
        const handle = samplerHandle;
        samplerHandle = null;
        try {
          const clear = options.clearIntervalFn ?? ((value: unknown) => clearInterval(value as ReturnType<typeof setInterval>));
          clear(handle);
        } catch {
          // best-effort cleanup
        }
      }
      if (platform === "win32" && !options.runWindowsQuery) disposeWindowsHostResourcesWorker();
    },
  };
}

export type { HostResourcesSnapshot };
