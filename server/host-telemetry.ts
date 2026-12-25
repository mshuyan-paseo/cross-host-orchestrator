import { spawn, type ChildProcessByStdio } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { PaseoApiLike } from "./target-host-client.ts";
import type { HostTelemetryTransport } from "./telemetry-transport.ts";

/**
 * R123 layer 1 — target-host autonomous hardware sampling + discrete capacity signal.
 *
 * Everything here is intentionally local-only and deterministic:
 *  - CPU is sampled from `os.cpus()` cumulative counters every 15s; the published value is the
 *    rolling mean of the latest four 15s windows (60s), never a single-point spike. During
 *    warm-up the missing windows are conservatively counted as 100% busy and no signal is
 *    published until the first full 60s average exists (baseline is "unknown", never 0%).
 *  - Linux available memory comes from `/proc/meminfo` `MemAvailable` (never `os.freemem()` on the
 *    normal path). Windows asks a hidden, bounded, non-interactive PowerShell/CIM query for
 *    `min(FreePhysicalMemory, FreeVirtualMemory)` and falls back to `os.freemem()` silently.
 *  - The role profile + dual-threshold hysteresis state machine is a pure function.
 *  - The outward signal is a minimal, Zod-strict discrete capacity document. The controller never
 *    sees sampling internals (paths, stderr, memory measurement basis, credentials, etc.).
 *  - Publishing is dead-band + keepalive gated; working hosts keepalive at 60s and idle hosts
 *    send a sparse heartbeat <= TTL/2 so the controller can still rank fresh hardware signals.
 */

export const HOST_TELEMETRY_VERSION = 1 as const;
/** Single timing authority for sampling, dead-band, keepalive, idle heartbeat and TTL/skew. */
export const HOST_TELEMETRY_TIMING = Object.freeze({
  cpuSampleIntervalMs: 15_000,
  cpuWindowSize: 4,
  cpuWindowMs: 60_000,
  minPublishIntervalMs: 30_000,
  cpuPublishDelta: 0.1,
  workingKeepaliveMs: 60_000,
  /** Sparse idle heartbeat: must stay <= ttlMs / 2 so a fresh signal remains rankable. */
  idleHeartbeatMs: 45_000,
  ttlMs: 90_000,
  /** Small centralized tolerance for slightly future samples caused by benign clock skew. */
  maxFutureSkewMs: 5_000,
  /** O2-02: bounded local agents.list activity query (total short deadline + pagination caps). */
  localActivityTimeoutMs: 750,
  localActivityPageLimit: 200,
  localActivityMaxPages: 8,
  /** r4 Z-01: bounded physical transport.write so a hung old write can never head-block newer generations. */
  transportWriteTimeoutMs: 5_000,
});
export const DEFAULT_TELEMETRY_TTL_MS = HOST_TELEMETRY_TIMING.ttlMs;
export const TELEMETRY_CPU_SAMPLE_INTERVAL_MS = HOST_TELEMETRY_TIMING.cpuSampleIntervalMs;
export const TELEMETRY_CPU_WINDOW_SIZE = HOST_TELEMETRY_TIMING.cpuWindowSize;
export const TELEMETRY_MIN_PUBLISH_INTERVAL_MS = HOST_TELEMETRY_TIMING.minPublishIntervalMs;
export const TELEMETRY_KEEPALIVE_INTERVAL_MS = HOST_TELEMETRY_TIMING.workingKeepaliveMs;
export const TELEMETRY_IDLE_HEARTBEAT_MS = HOST_TELEMETRY_TIMING.idleHeartbeatMs;
export const TELEMETRY_CPU_PUBLISH_DELTA = HOST_TELEMETRY_TIMING.cpuPublishDelta;
export const TELEMETRY_MAX_FUTURE_SKEW_MS = HOST_TELEMETRY_TIMING.maxFutureSkewMs;
export const TELEMETRY_LOCAL_ACTIVITY_TIMEOUT_MS = HOST_TELEMETRY_TIMING.localActivityTimeoutMs;
export const TELEMETRY_TRANSPORT_WRITE_TIMEOUT_MS = HOST_TELEMETRY_TIMING.transportWriteTimeoutMs;
export const TELEMETRY_MEM_BUCKET_MB = 2048;
export const DEFAULT_HOST_ROLE = "interactive" as const;
export const DEFAULT_WINDOWS_MEMORY_QUERY_TIMEOUT_MS = 1500;
/** Bounded retry/circuit-open schedule for a continuously failing Windows native query. */
export const WINDOWS_MEMORY_QUERY_BACKOFF_MS: readonly number[] = Object.freeze([30_000, 60_000, 120_000, 300_000]);

export type HostRole = "interactive" | "worker";
export type HostCapacityState = "open" | "cruise" | "full" | "paused";

export interface HostRoleProfile {
  readonly role: HostRole;
  /** At or above this CPU average a closed host would cruise; open hosts leave open. */
  readonly admitThreshold: number;
  /** At or above this CPU average an open/cruising host becomes full. */
  readonly stopThreshold: number;
  /** Memory at or below this reserve forces full; reopen requires strictly more. */
  readonly baseReserveMB: number;
}

export const HOST_ROLE_PROFILES: Readonly<Record<HostRole, HostRoleProfile>> = Object.freeze({
  interactive: Object.freeze({ role: "interactive", admitThreshold: 0.45, stopThreshold: 0.6, baseReserveMB: 6144 }),
  worker: Object.freeze({ role: "worker", admitThreshold: 0.65, stopThreshold: 0.8, baseReserveMB: 4096 }),
});

export function getHostRoleProfile(role: HostRole | string | null | undefined): HostRoleProfile {
  return role === "worker" ? HOST_ROLE_PROFILES.worker : HOST_ROLE_PROFILES.interactive;
}

export const hostTelemetrySignalSchema = z
  .object({
    version: z.literal(HOST_TELEMETRY_VERSION),
    serverId: z.string().trim().min(1).max(200),
    state: z.enum(["open", "cruise", "full", "paused"]),
    role: z.enum(["interactive", "worker"]),
    cpuCores: z.number().finite().min(1).max(4096),
    cpuAvg60s: z.number().finite().min(0).max(1),
    availMemMB: z.number().finite().min(0).max(1_000_000_000),
    baseReserveMB: z.number().finite().min(0).max(1_000_000),
    netFreeCores: z.number().finite().min(0).max(4096),
    netFreeMemBucketGB: z.number().finite().min(0).max(1_000_000),
    sampledAt: z.number().finite().min(0),
    ttlMs: z.number().int().positive().max(86_400_000).default(DEFAULT_TELEMETRY_TTL_MS),
    /** Public, non-sensitive sampling basis so a fallback period is distinguishable and degraded. */
    memoryBasis: z.enum(["linux-memavailable", "windows-min-avail-commit", "fallback-os-freemem"]).optional(),
  })
  .strict();

export type HostTelemetrySignal = z.output<typeof hostTelemetrySignalSchema>;
/** Aliases kept explicit for consumers that use the capacity-signal wording. */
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

/* -------------------------------------------------------------------------------------------- */
/* CPU delta sampling                                                                            */
/* -------------------------------------------------------------------------------------------- */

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
  let total = 0;
  for (const cpu of cpus ?? []) {
    const times = cpu?.times;
    if (!times) continue;
    const idleTicks = Number.isFinite(times.idle) ? (times.idle as number) : 0;
    const busyTicks = [times.user, times.nice, times.sys, times.irq].reduce<number>((sum, value) => sum + (Number.isFinite(value) ? (value as number) : 0), 0);
    busy += Math.max(0, busyTicks);
    idle += Math.max(0, idleTicks);
    total += Math.max(0, busyTicks) + Math.max(0, idleTicks);
  }
  return { busy, idle, total };
}

/** CPU busy ratio in [0,1] from two cumulative `os.cpus()` snapshots (or aggregated counters). */
export function computeCpuBusyRatio(previous: readonly CpuTimesLike[] | CpuCounters, current: readonly CpuTimesLike[] | CpuCounters): number {
  const prev = normalizeCpuTimes(previous);
  const curr = normalizeCpuTimes(current);
  const totalDelta = curr.total - prev.total;
  const idleDelta = curr.idle - prev.idle;
  if (!(totalDelta > 0) || idleDelta < 0) return 0;
  const busy = 1 - idleDelta / totalDelta;
  return clamp01(busy);
}

export function rollingAverage(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return clamp01(values.reduce((sum, value) => sum + value, 0) / values.length);
}

export interface CpuRollingAverager {
  /**
   * Feed a fresh cumulative `os.cpus()` snapshot. Returns the conservative rolling average:
   * 1 (fully busy/unknown) before the first full window set, then a fixed four-window mean whose
   * missing warm-up slots are padded with 1.0. `ready` becomes true only when all slots are real.
   */
  record(cpus: readonly CpuTimesLike[] | CpuCounters): number;
  /** Conservative fixed-denominator average; 1 while unknown/warm-up. */
  readonly average: number;
  /** Real measured windows only (never the padded warm-up slots). */
  readonly windows: readonly number[];
  readonly hasBaseline: boolean;
  /** True once the full 60s (four real 15s windows) average exists. */
  readonly ready: boolean;
  reset(): void;
}

/**
 * In-memory 60s CPU average over the latest `windowSize` (default 4) 15s delta windows.
 * Pure with respect to injected snapshots; no timers live here.
 */
export function createCpuRollingAverager(options: { windowSize?: number } = {}): CpuRollingAverager {
  const windowSize = Math.max(1, Math.floor(options.windowSize ?? TELEMETRY_CPU_WINDOW_SIZE));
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

export const createCpuAverageTracker = createCpuRollingAverager;
export const createCpu60sAverager = createCpuRollingAverager;

/* -------------------------------------------------------------------------------------------- */
/* Cross-platform available memory                                                               */
/* -------------------------------------------------------------------------------------------- */

export type MemoryMeasurementBasis = "linux-memavailable" | "windows-min-avail-commit" | "fallback-os-freemem";

export interface AvailableMemorySample {
  availMemMB: number;
  /** Sampling basis; the publisher exposes this non-sensitive enum as `signal.memoryBasis`. */
  basis: MemoryMeasurementBasis;
  /** Internal fallback marker (true only for os.freemem fallback); never exposes raw errors. */
  fallback: boolean;
}

/** Parse the `MemAvailable:` line of `/proc/meminfo` (kB → MB, rounded). Returns null when absent. */
export function parseLinuxMeminfoAvailableMB(content: string): number | null {
  if (typeof content !== "string") return null;
  const match = /^\s*MemAvailable:\s*(\d+)\s*kB\s*$/m.exec(content);
  if (!match) return null;
  const kb = Number(match[1]);
  if (!Number.isFinite(kb) || kb < 0) return null;
  return Math.round(kb / 1024);
}

/** Windows WMI/CIM values are in kB; the real available pool is the smaller of physical and commit. */
export function computeWindowsAvailableMB(freePhysicalKB: number, freeVirtualKB: number): number {
  const physical = Number.isFinite(freePhysicalKB) && freePhysicalKB > 0 ? freePhysicalKB : 0;
  const commit = Number.isFinite(freeVirtualKB) && freeVirtualKB > 0 ? freeVirtualKB : 0;
  return Math.round(Math.min(physical, commit) / 1024);
}

export function parseWindowsMemoryQueryOutput(stdout: string): { freePhysicalKB: number; freeVirtualKB: number } | null {
  if (typeof stdout !== "string") return null;
  const numbers = stdout
    .trim()
    .split(/\s+/)
    .map((token) => Number(token))
    .filter((value) => Number.isFinite(value) && value >= 0);
  if (numbers.length < 2) return null;
  return { freePhysicalKB: numbers[0], freeVirtualKB: numbers[1] };
}

export function parseWindowsAvailableMemMB(stdout: string): number | null {
  const parsed = parseWindowsMemoryQueryOutput(stdout);
  if (!parsed) return null;
  if (parsed.freePhysicalKB <= 0 && parsed.freeVirtualKB <= 0) return null;
  return computeWindowsAvailableMB(parsed.freePhysicalKB, parsed.freeVirtualKB);
}

export const chooseWindowsAvailableMB = computeWindowsAvailableMB;

/**
 * Default native Windows memory query.
 *
 * To avoid re-spawning PowerShell every 15s, ONE hidden non-interactive worker is started lazily
 * and kept warm. Its PowerShell script compiles a tiny P/Invoke wrapper around the Win32
 * `GlobalMemoryStatusEx` call once, then answers each newline request in-process with
 * `ullAvailPhys` (available physical) and `ullAvailPageFile` (available commit) in kB. The worker
 * is unref'd, has a bounded startup/query timeout, ignores stderr completely, and is killed on
 * timeout or plugin dispose. Any failure rejects and `sampleAvailableMemMB` silently falls back
 * to `os.freemem()`. Callers/tests can inject `runWindowsQuery` to avoid spawning entirely.
 */
const WINDOWS_MEMORY_WORKER_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -TypeDefinition @\"",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class ChoMemoryStatus {",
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
  "    if (!GlobalMemoryStatusEx(m)) { return \"0 0\"; }",
  "    return string.Format(\"{0} {1}\", (ulong)(m.ullAvailPhys / 1024UL), (ulong)(m.ullAvailPageFile / 1024UL));",
  "  }",
  "}",
  "\"@",
  "[Console]::Out.WriteLine('READY')",
  "[Console]::Out.Flush()",
  "while ($true) {",
  "  $line = [Console]::In.ReadLine()",
  "  if ($null -eq $line -or $line -eq 'exit') { break }",
  "  try { [Console]::Out.WriteLine([ChoMemoryStatus]::Read()); [Console]::Out.Flush() } catch { [Console]::Out.WriteLine('ERR'); [Console]::Out.Flush() }",
  "}",
].join("\n");

interface WindowsMemoryWorker {
  query(timeoutMs: number): Promise<string>;
  dispose(): void;
}

function windowsPowerShellExecutable(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? "";
  return systemRoot ? join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
}

function createWindowsMemoryWorker(options: { startupTimeoutMs?: number; executable?: string } = {}): WindowsMemoryWorker {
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
      const p = pending;
      pending = null;
      clearTimeout(p.timer);
      p.reject(error);
    }
    if (proc) {
      try {
        proc.stdin.end("exit\n");
      } catch {
        // ignore closing races
      }
      try {
        proc.kill();
      } catch {
        // ignore kill races
      }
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
    const p = pending;
    pending = null;
    clearTimeout(p.timer);
    if (trimmed.length === 0 || trimmed === "ERR") p.reject(new Error("windows memory query failed"));
    else p.resolve(trimmed);
  };
  const ensureChild = (): Promise<void> => {
    if (disposed) return Promise.reject(new Error("windows memory worker disposed"));
    if (child && ready) return Promise.resolve();
    if (!child) {
      const encoded = Buffer.from(WINDOWS_MEMORY_WORKER_SCRIPT, "utf16le").toString("base64");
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
        proc.on("error", () => {
          if (child === proc) dropChild(new Error("windows memory worker error"));
        });
        proc.on("exit", () => {
          if (child === proc) dropChild(new Error("windows memory worker exited"));
        });
        proc.stdin.on("error", () => {});
        // The helper must never keep the daemon alive on its own.
        proc.unref();
      } catch {
        child = null;
        return Promise.reject(new Error("windows memory worker spawn failed"));
      }
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = readyWaiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) readyWaiters.splice(index, 1);
        reject(new Error("windows memory worker startup timed out"));
        if (child) dropChild(new Error("windows memory worker startup timed out"));
      }, Math.max(100, options.startupTimeoutMs ?? 5000));
      timer.unref?.();
      readyWaiters.push({ resolve, reject, timer });
    });
  };
  const doQuery = async (timeoutMs: number): Promise<string> => {
    await ensureChild();
    const proc = child;
    if (!proc) throw new Error("windows memory worker unavailable");
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending && pending.timer === timer) {
          pending = null;
          reject(new Error("windows memory query timed out"));
          if (child) dropChild(new Error("windows memory query timed out"));
        }
      }, Math.max(100, timeoutMs));
      pending = {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      };
      try {
        proc.stdin.write("read\n");
      } catch {
        const p = pending;
        pending = null;
        clearTimeout(timer);
        p?.reject(new Error("windows memory worker write failed"));
      }
    });
  };
  return {
    query(timeoutMs: number) {
      const run = chain.then(
        () => doQuery(timeoutMs),
        () => doQuery(timeoutMs),
      );
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    dispose() {
      disposed = true;
      if (child) dropChild(new Error("windows memory worker disposed"));
    },
  };
}

let defaultWindowsMemoryWorker: WindowsMemoryWorker | null = null;
let windowsQueryFailures = 0;
let windowsQueryCircuitOpenUntil = 0;

/** Bounded circuit-open delay for the Nth consecutive Windows native query failure. */
export function computeWindowsQueryBackoffMs(failures: number): number {
  const count = Number.isFinite(failures) ? Math.max(1, Math.floor(failures)) : 1;
  return WINDOWS_MEMORY_QUERY_BACKOFF_MS[Math.min(count - 1, WINDOWS_MEMORY_QUERY_BACKOFF_MS.length - 1)];
}

/**
 * Query the default Windows worker with a bounded failure circuit. While open, callers fail fast
 * so the publisher quietly uses the conservative `os.freemem()` fallback instead of re-spawning
 * (or re-querying) every 15s. A single success resets the circuit.
 */
export function runWindowsMemoryQuery(options: { timeoutMs?: number; now?: () => number } = {}): Promise<string> {
  const now = options.now ?? (() => Date.now());
  const at = now();
  if (Number.isFinite(windowsQueryCircuitOpenUntil) && at < windowsQueryCircuitOpenUntil) {
    return Promise.reject(new Error("windows memory query circuit open"));
  }
  if (!defaultWindowsMemoryWorker) defaultWindowsMemoryWorker = createWindowsMemoryWorker();
  return defaultWindowsMemoryWorker.query(Math.max(100, options.timeoutMs ?? DEFAULT_WINDOWS_MEMORY_QUERY_TIMEOUT_MS)).then(
    (value) => {
      windowsQueryFailures = 0;
      windowsQueryCircuitOpenUntil = 0;
      return value;
    },
    (error: unknown) => {
      windowsQueryFailures += 1;
      windowsQueryCircuitOpenUntil = at + computeWindowsQueryBackoffMs(windowsQueryFailures);
      throw error;
    },
  );
}

/** Kill the lazily-started default worker (plugin dispose / deterministic tests). */
export function disposeWindowsMemoryQueryWorker(): void {
  if (defaultWindowsMemoryWorker) {
    defaultWindowsMemoryWorker.dispose();
    defaultWindowsMemoryWorker = null;
  }
  windowsQueryFailures = 0;
  windowsQueryCircuitOpenUntil = 0;
}

export interface MemorySamplerDependencies {
  platform?: NodeJS.Platform;
  freememBytes?: () => number;
  readFileText?: (path: string) => Promise<string> | string;
  runWindowsQuery?: () => Promise<string> | string;
  procMeminfoPath?: string;
}

function fallbackMemory(deps: MemorySamplerDependencies): AvailableMemorySample {
  let bytes = 0;
  try {
    const raw = deps.freememBytes ? deps.freememBytes() : os.freemem();
    if (Number.isFinite(raw) && raw > 0) bytes = raw;
  } catch {
    bytes = 0;
  }
  return { availMemMB: Math.max(0, Math.round(bytes / (1024 * 1024))), basis: "fallback-os-freemem", fallback: true };
}

/**
 * Sample available memory using the best real source for the platform. Never throws: any failure
 * degrades to `os.freemem()` and marks `fallback` + `basis` internally only.
 */
export async function sampleAvailableMemMB(deps: MemorySamplerDependencies = {}): Promise<AvailableMemorySample> {
  const platform = deps.platform ?? process.platform;
  if (platform === "linux") {
    try {
      const path = deps.procMeminfoPath ?? "/proc/meminfo";
      const text = deps.readFileText ? await deps.readFileText(path) : await readFile(path, "utf8");
      const avail = parseLinuxMeminfoAvailableMB(text);
      if (avail !== null) return { availMemMB: Math.max(0, avail), basis: "linux-memavailable", fallback: false };
    } catch {
      // fall through to the safe os.freemem() fallback
    }
    return fallbackMemory(deps);
  }
  if (platform === "win32") {
    try {
      const stdout = deps.runWindowsQuery ? await deps.runWindowsQuery() : await runWindowsMemoryQuery();
      const avail = parseWindowsAvailableMemMB(stdout);
      if (avail !== null) return { availMemMB: Math.max(0, avail), basis: "windows-min-avail-commit", fallback: false };
    } catch {
      // silent safe fallback; the native error text (which may contain paths) is discarded
    }
    return fallbackMemory(deps);
  }
  return fallbackMemory(deps);
}

/* -------------------------------------------------------------------------------------------- */
/* Autonomous capacity state machine                                                            */
/* -------------------------------------------------------------------------------------------- */

export interface CapacityStateInput {
  currentState?: HostCapacityState;
  /** Alias for currentState accepted for ergonomic callers. */
  previousState?: HostCapacityState;
  cpuAvg60s: number;
  availMemMB: number;
  role?: HostRole | string | null;
  paused?: boolean;
  profile?: HostRoleProfile;
}

/**
 * Pure dual-threshold hysteresis state machine.
 *  - `paused` flag (or an already paused state) is absorbing: always returns paused.
 *  - open → full when cpu >= stop OR mem <= baseReserve; otherwise open → cruise when cpu >= admit.
 *  - cruise escalates to full on stop/memory pressure; cruise/full only reopen when
 *    cpu < admit AND mem > baseReserve.
 */
export function nextHostCapacityState(input: CapacityStateInput): HostCapacityState {
  const current = input.currentState ?? input.previousState ?? "open";
  if (input.paused === true || current === "paused") return "paused";
  const profile = input.profile ?? getHostRoleProfile(input.role);
  const cpu = Number.isFinite(input.cpuAvg60s) ? input.cpuAvg60s : 1;
  const mem = Number.isFinite(input.availMemMB) ? input.availMemMB : 0;
  const overStop = cpu >= profile.stopThreshold;
  const belowReserve = mem <= profile.baseReserveMB;
  const overAdmit = cpu >= profile.admitThreshold;
  switch (current) {
    case "open":
      if (overStop || belowReserve) return "full";
      if (overAdmit) return "cruise";
      return "open";
    case "cruise":
      if (overStop || belowReserve) return "full";
      if (cpu < profile.admitThreshold && mem > profile.baseReserveMB) return "open";
      return "cruise";
    case "full":
      if (cpu < profile.admitThreshold && mem > profile.baseReserveMB) return "open";
      return "full";
    default:
      return "open";
  }
}

export const computeNextCapacityState = nextHostCapacityState;
export const transitionHostCapacityState = nextHostCapacityState;

export interface BuildHostTelemetrySignalInput {
  serverId: string;
  state: HostCapacityState;
  role?: HostRole | string | null;
  cpuCores: number;
  cpuAvg60s: number;
  availMemMB: number;
  baseReserveMB?: number;
  sampledAt: number;
  ttlMs?: number;
  /** Public sampling basis (e.g. fallback-os-freemem) so degraded fallback is distinguishable. */
  memoryBasis?: MemoryMeasurementBasis;
}

/** Build + strict-validate the minimal outward signal; paths/stderr/credentials never enter it. */
export function buildHostTelemetrySignal(input: BuildHostTelemetrySignalInput): HostTelemetrySignal {
  const role: HostRole = input.role === "worker" ? "worker" : "interactive";
  const profile = getHostRoleProfile(role);
  const cpuCores = Math.max(1, Number.isFinite(input.cpuCores) ? Math.round(input.cpuCores) : 1);
  const cpuAvg60s = roundCpuAvg60s(input.cpuAvg60s);
  const availMemMB = Math.max(0, Number.isFinite(input.availMemMB) ? Math.round(input.availMemMB) : 0);
  const baseReserveMB = Number.isFinite(input.baseReserveMB) ? Math.max(0, input.baseReserveMB as number) : profile.baseReserveMB;
  return hostTelemetrySignalSchema.parse({
    version: HOST_TELEMETRY_VERSION,
    serverId: input.serverId,
    state: input.state,
    role,
    cpuCores,
    cpuAvg60s,
    availMemMB,
    baseReserveMB,
    netFreeCores: computeNetFreeCores(cpuCores, cpuAvg60s),
    netFreeMemBucketGB: computeNetFreeMemBucketGB(availMemMB, baseReserveMB),
    sampledAt: Number.isFinite(input.sampledAt) ? input.sampledAt : 0,
    ttlMs: input.ttlMs ?? DEFAULT_TELEMETRY_TTL_MS,
    ...(input.memoryBasis !== undefined ? { memoryBasis: input.memoryBasis } : {}),
  });
}

/* -------------------------------------------------------------------------------------------- */
/* Dead-band publish decision                                                                    */
/* -------------------------------------------------------------------------------------------- */

export interface TelemetryPublishBaseline {
  sampledAt: number;
  state: HostCapacityState;
  netFreeMemBucketGB: number;
  cpuAvg60s: number;
}

export type TelemetryPublishReason =
  | "initial"
  | "state_changed"
  | "memory_bucket_changed"
  | "cpu_delta"
  | "working_keepalive"
  | "idle_heartbeat"
  | "deadband";

export interface TelemetryPublishDecisionInput {
  signal: HostTelemetrySignal;
  lastPublished: TelemetryPublishBaseline | null | undefined;
  /** True when real local runningCount > 0 (running/initializing sessions observed via public API). */
  working?: boolean;
  runningCount?: number;
}

export interface TelemetryPublishDecision {
  publish: boolean;
  reasons: TelemetryPublishReason[];
  elapsedMs: number | null;
}

/**
 * Dead-band rules:
 *  - first signal publishes immediately;
 *  - state flips publish immediately;
 *  - crossing a 2GB net-memory bucket publishes immediately (discrete capacity change);
 *  - CPU drift >= 0.10 publishes only after >= 30s since the last publish;
 *  - working hosts keepalive once 60s have elapsed;
 *  - idle hosts send a sparse heartbeat once <= TTL/2 (45s) has elapsed, so the controller can
 *    still rank them by fresh hardware after long idle periods without event storms.
 */
export function evaluateTelemetryDeadband(input: TelemetryPublishDecisionInput): TelemetryPublishDecision {
  const last = input.lastPublished ?? null;
  if (!last) return { publish: true, reasons: ["initial"], elapsedMs: null };
  const elapsed = input.signal.sampledAt - last.sampledAt;
  const elapsedMs = Number.isFinite(elapsed) ? elapsed : 0;
  const reasons: TelemetryPublishReason[] = [];
  if (input.signal.state !== last.state) reasons.push("state_changed");
  if (input.signal.netFreeMemBucketGB !== last.netFreeMemBucketGB) reasons.push("memory_bucket_changed");
  if (elapsedMs >= TELEMETRY_MIN_PUBLISH_INTERVAL_MS && Math.abs(input.signal.cpuAvg60s - last.cpuAvg60s) >= TELEMETRY_CPU_PUBLISH_DELTA) {
    reasons.push("cpu_delta");
  }
  const working = input.working === true || (typeof input.runningCount === "number" && input.runningCount > 0);
  if (working && elapsedMs >= TELEMETRY_KEEPALIVE_INTERVAL_MS) reasons.push("working_keepalive");
  if (!working && elapsedMs >= TELEMETRY_IDLE_HEARTBEAT_MS) reasons.push("idle_heartbeat");
  if (reasons.length === 0) return { publish: false, reasons: ["deadband"], elapsedMs };
  return { publish: true, reasons, elapsedMs };
}

export function shouldPublishHostTelemetry(input: TelemetryPublishDecisionInput): boolean {
  return evaluateTelemetryDeadband(input).publish;
}

/* -------------------------------------------------------------------------------------------- */
/* Stateful publisher (target side)                                                              */
/* -------------------------------------------------------------------------------------------- */

type TimerHandle = unknown;

/**
 * r3 Z-01: lightweight physical-write serialization keyed by the shared transport object. It
 * protects both one publisher's generations and any legacy/new publisher instances sharing the
 * same transport (hot reload window): a newer paused write can never enter transport.write while
 * an older open write is still physically in flight, and queued stale work is re-checked right
 * before invocation so it is skipped instead of ever being issued out of order.
 *
 * r4 Z-01: the physical write is additionally bounded by an injectable monotonic timeout
 * (`writeTimeoutMs`, default 5000ms). If an old `transport.write` never settles, the timeout
 * releases the serial chain AND resolves the caller with `timeoutValue` so the newest generation's
 * `paused` publish proceeds immediately instead of being permanently head-blocked. The timed-out
 * underlying write is left to settle on its own (its result is ignored); a sanitized timeout line
 * is emitted via `onTimeout`. Queued work that became stale while waiting is still skipped by the
 * task's own last-moment generation check.
 */
const telemetryTransportWriteChains = new WeakMap<object, Promise<void>>();

interface TelemetryTransportWriteBounds<T> {
  writeTimeoutMs: number;
  setTimer: (callback: () => void, ms: number) => TimerHandle;
  clearTimer: (handle: TimerHandle) => void;
  timeoutValue: T;
  onTimeout?: () => void;
  /** Optional last-moment gate evaluated right as the queued task enters the serial chain (before arming timers or physical writes). */
  shouldSkip?: () => boolean;
  skipValue?: T;
}

function enqueueTelemetryTransportWrite<T>(transport: object, task: () => Promise<T>, bounds: TelemetryTransportWriteBounds<T>): Promise<T> {
  const previous = telemetryTransportWriteChains.get(transport) ?? Promise.resolve();
  const boundedTask = (): Promise<T> => {
    if (bounds.shouldSkip?.()) return Promise.resolve(bounds.skipValue as T);
    return new Promise<T>((resolve) => {
      let settled = false;
      let timer: TimerHandle | null = null;
      const done = (value: T): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) { bounds.clearTimer(timer); timer = null; }
        resolve(value);
      };
      // Arm the physical-write timeout as the task actually enters (after any older write settled).
      timer = bounds.setTimer(() => {
        if (settled) return;
        bounds.onTimeout?.();
        done(bounds.timeoutValue);
      }, bounds.writeTimeoutMs);
      Promise.resolve().then(task).then(
        (value) => done(value),
        () => done(bounds.timeoutValue),
      );
    });
  };
  const run = previous.then(boundedTask, boundedTask);
  const tail = run.then(() => undefined, () => undefined);
  telemetryTransportWriteChains.set(transport, tail);
  void tail.then(() => {
    if (telemetryTransportWriteChains.get(transport) === tail) telemetryTransportWriteChains.delete(transport);
  });
  return run;
}

interface TelemetryTransportCompensationConfig {
  writeTimeoutMs: number;
  setTimer: (callback: () => void, ms: number) => TimerHandle;
  clearTimer: (handle: TimerHandle) => void;
  logError: (line: string) => void;
}

/**
 * r5 F-02 / r6 F-03: per-transport ledger of physical writes, mirroring the lease coordinator's
 * late-write compensation invariant. Tracks monotonic `completionSeq` across every real physical
 * transport.write settlement (`latestOkCompletionSeq` vs `staleLateCompletionSeq`). Compensation
 * NEVER captures a stale `rewrite` closure at enqueue time: at the exact instant the serial chain
 * enters the compensation task (before arming timers or invoking `transport.write`), it dynamically
 * re-checks liveness (`latestOkIsLive()`), checks whether a newer authoritative physical write
 * already completed after the stale late commit (`latestOkCompletionSeq > staleLateCompletionSeq`),
 * and only if still needed executes the current `latestOkRewrite` once under the live publisher's
 * bounds.
 */
interface TelemetryTransportWriteLedger {
  nextWriteOpId: number;
  /** Monotonic counter incremented each time an underlying physical transport.write settles. */
  completionSeq: number;
  /** Highest writeOpId whose physical write successfully committed as authoritative. */
  latestOkOpId: number;
  /** completionSeq at which the latest authoritative physical write completed. */
  latestOkCompletionSeq: number;
  /** Highest completionSeq at which a bypassed stale physical write late-settled. */
  staleLateCompletionSeq: number;
  latestOkRewrite: (() => Promise<unknown>) | null;
  latestOkIsLive: (() => boolean) | null;
  latestOkConfig: TelemetryTransportCompensationConfig | null;
  compensating: boolean;
  compensationQueued: boolean;
}

const telemetryTransportWriteLedgers = new WeakMap<object, TelemetryTransportWriteLedger>();

function getTelemetryTransportWriteLedger(transport: object): TelemetryTransportWriteLedger {
  let ledger = telemetryTransportWriteLedgers.get(transport);
  if (!ledger) {
    ledger = {
      nextWriteOpId: 0,
      completionSeq: 0,
      latestOkOpId: 0,
      latestOkCompletionSeq: 0,
      staleLateCompletionSeq: 0,
      latestOkRewrite: null,
      latestOkIsLive: null,
      latestOkConfig: null,
      compensating: false,
      compensationQueued: false,
    };
    telemetryTransportWriteLedgers.set(transport, ledger);
  }
  return ledger;
}

function shouldSkipTelemetryCompensation(ledger: TelemetryTransportWriteLedger): boolean {
  if (!ledger.latestOkRewrite) return true;
  if (!ledger.latestOkIsLive || !ledger.latestOkIsLive()) return true;
  if (ledger.latestOkCompletionSeq > ledger.staleLateCompletionSeq) return true;
  return false;
}

function scheduleTelemetryWriteCompensation(transport: object, ledger: TelemetryTransportWriteLedger): void {
  if (shouldSkipTelemetryCompensation(ledger)) return;
  if (ledger.compensating) { ledger.compensationQueued = true; return; }
  const config = ledger.latestOkConfig;
  if (!config) return;
  ledger.compensating = true;
  let compBypassed = false;
  const compBounds: TelemetryTransportWriteBounds<"ok" | "failed" | "stale"> = {
    writeTimeoutMs: config.writeTimeoutMs,
    setTimer: config.setTimer,
    clearTimer: config.clearTimer,
    timeoutValue: "failed",
    shouldSkip: () => shouldSkipTelemetryCompensation(ledger),
    skipValue: "stale",
    onTimeout: () => {
      compBypassed = true;
      config.logError(`[host-telemetry] transport write timed out timeoutMs=${config.writeTimeoutMs}`);
    },
  };
  void enqueueTelemetryTransportWrite<"ok" | "failed" | "stale">(transport, async () => {
    // r6 F-03: dynamically re-verify liveness, completion order, and current authoritative rewrite
    // at the exact moment this queued compensation begins executing (never use an enqueue-time snapshot).
    if (shouldSkipTelemetryCompensation(ledger)) return "stale";
    const rewrite = ledger.latestOkRewrite;
    if (!rewrite) return "stale";
    const startedForOpId = ledger.latestOkOpId;
    const startedStaleSeq = ledger.staleLateCompletionSeq;
    try {
      const ok = (await rewrite()) === true;
      const doneSeq = ++ledger.completionSeq;
      if (ok && !compBypassed && ledger.latestOkOpId === startedForOpId && ledger.staleLateCompletionSeq === startedStaleSeq) {
        ledger.latestOkCompletionSeq = doneSeq;
      }
      if (compBypassed && ledger.latestOkOpId > startedForOpId) {
        ledger.staleLateCompletionSeq = Math.max(ledger.staleLateCompletionSeq, doneSeq);
        scheduleTelemetryWriteCompensation(transport, ledger);
      }
      return ok ? "ok" : "failed";
    } catch {
      const doneSeq = ++ledger.completionSeq;
      if (compBypassed && ledger.latestOkOpId > startedForOpId) {
        ledger.staleLateCompletionSeq = Math.max(ledger.staleLateCompletionSeq, doneSeq);
        scheduleTelemetryWriteCompensation(transport, ledger);
      }
      return "failed";
    }
  }, compBounds).then(() => {
    ledger.compensating = false;
    if (ledger.compensationQueued) {
      ledger.compensationQueued = false;
      scheduleTelemetryWriteCompensation(transport, ledger);
    }
  });
}

export interface HostTelemetryActivity {
  runningCount: number;
}

export interface HostTelemetryPublisherOptions {
  serverId?: string;
  transport: HostTelemetryTransport;
  getPaseo?: () => PaseoApiLike | null | undefined;
  getSettings?: () => { hostRole?: HostRole | string | null; paused?: boolean | null } | null | undefined;
  getPreferredWorkspaceDirectory?: () => string | undefined | null;
  preferredWorkspaceDirectory?: string;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  intervalMs?: number;
  ttlMs?: number;
  cpuCores?: number;
  sampleCpuTimes?: () => readonly CpuTimesLike[];
  sampleMemory?: () => Promise<AvailableMemorySample> | AvailableMemorySample;
  getRunningCount?: () => number;
  getActivity?: () => HostTelemetryActivity;
  /** O2-02 short total timeout for the local paseo.agents.list activity fallback. */
  localActivityTimeoutMs?: number;
  localActivityPageLimit?: number;
  localActivityMaxPages?: number;
  resolveServerId?: (paseo: PaseoApiLike | null) => Promise<string | undefined>;
  /** r4 Z-01: bounded physical transport.write timeout (default 5000ms) to avoid serial-chain head-blocking. */
  writeTimeoutMs?: number;
  /** r4 Z-01: sanitized sink for transport-write timeout diagnostics (never raw error text). */
  logError?: (line: string) => void;
}

export interface HostTelemetrySampleResult {
  published: boolean;
  signal: HostTelemetrySignal | null;
  decision: TelemetryPublishDecision | null;
  skippedReason?: "missing_server_id" | "transport_skipped" | "no_paseo" | "cpu_warmup" | "sample_error" | "superseded";
}

export interface HostTelemetryPublisher {
  start(): void;
  stop(): void;
  dispose(): void;
  setPaseo(paseo: PaseoApiLike | null | undefined): void;
  onTurnStarted(agentId: string): void;
  onTurnEnded(agentId: string): void;
  sampleNow(): Promise<HostTelemetrySampleResult>;
  /**
   * R124: saved settings changed (notably the one-click paused / 暂不接单 switch). Immediately
   * resamples with fresh settings so flipping paused publishes `state:"paused"` without waiting
   * for the 15s sampling tick or the 30s CPU dead-band; unpausing also publishes promptly.
   */
  onSettingsChanged(): Promise<HostTelemetrySampleResult | null>;
  readonly state: HostCapacityState;
  readonly lastPublished: TelemetryPublishBaseline | null;
}

export interface LocalActivityListingOptions {
  timeoutMs?: number;
  pageLimit?: number;
  maxPages?: number;
}

/**
 * O2-02: bounded paginated read of the local Paseo `agents.list` for real running/initializing
 * activity. Short total deadline (default HOST_TELEMETRY_TIMING.localActivityTimeoutMs), cursor
 * loop/malformed pagination protection and page cap. Returns undefined on any failure/timeout so
 * the publisher keeps its locally observed turn count; raw errors are never logged.
 */
export async function listLocalRunningSessionCount(paseo: PaseoApiLike | null | undefined, options: LocalActivityListingOptions = {}): Promise<number | undefined> {
  const agentsApi = paseo?.agents;
  const list = agentsApi?.list;
  if (!agentsApi || typeof list !== "function") return undefined;
  const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : HOST_TELEMETRY_TIMING.localActivityTimeoutMs;
  const pageLimit = typeof options.pageLimit === "number" && Number.isFinite(options.pageLimit) && options.pageLimit > 0 ? Math.floor(options.pageLimit) : HOST_TELEMETRY_TIMING.localActivityPageLimit;
  const maxPages = typeof options.maxPages === "number" && Number.isFinite(options.maxPages) && options.maxPages > 0 ? Math.floor(options.maxPages) : HOST_TELEMETRY_TIMING.localActivityMaxPages;
  const deadline = Date.now() + timeoutMs;
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let count = 0;
  try {
    for (let page = 0; page < maxPages; page += 1) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const listed = await Promise.race([
          Promise.resolve().then(() =>
            list.call(agentsApi, {
              includeBackground: true,
              page: { limit: pageLimit, ...(cursor ? { cursor } : {}) },
            }),
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("local activity timeout")), remaining);
          }),
        ]);
        const entries = Array.isArray(listed?.entries) ? listed.entries : [];
        for (const entry of entries) {
          if (entry?.agent?.status === "running" || entry?.agent?.status === "initializing") count += 1;
        }
        const pageInfo = listed?.pageInfo;
        if (pageInfo?.hasMore !== true) return count;
        const next = typeof pageInfo?.nextCursor === "string" && pageInfo.nextCursor.length > 0 ? pageInfo.nextCursor : null;
        if (!next || seenCursors.has(next) || page === maxPages - 1) return undefined;
        seenCursors.add(next);
        cursor = next;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function createHostTelemetryPublisher(options: HostTelemetryPublisherOptions): HostTelemetryPublisher {
  const now = options.now ?? (() => Date.now());
  const intervalMs = Math.max(1000, options.intervalMs ?? TELEMETRY_CPU_SAMPLE_INTERVAL_MS);
  const ttlMs = options.ttlMs ?? DEFAULT_TELEMETRY_TTL_MS;
  const defaultSetTimer = (callback: () => void, ms: number): TimerHandle => {
    const handle = setTimeout(callback, Math.max(0, ms));
    if (typeof handle === "object" && handle !== null && "unref" in handle && typeof (handle as { unref?: () => void }).unref === "function") {
      (handle as { unref: () => void }).unref();
    }
    return handle;
  };
  const defaultClearTimer = (handle: TimerHandle) => clearTimeout(handle as ReturnType<typeof setTimeout>);
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const requestedWriteTimeout = options.writeTimeoutMs;
  const writeTimeoutMs = typeof requestedWriteTimeout === "number" && Number.isFinite(requestedWriteTimeout) && requestedWriteTimeout > 0
    ? Math.max(1, Math.floor(requestedWriteTimeout))
    : TELEMETRY_TRANSPORT_WRITE_TIMEOUT_MS;
  const logError = options.logError ?? (() => {});

  const averager = createCpuRollingAverager({ windowSize: TELEMETRY_CPU_WINDOW_SIZE });
  const runningAgents = new Set<string>();
  let capturedPaseo: PaseoApiLike | null = null;
  let cachedServerId: string | undefined = options.serverId?.trim() || undefined;
  let cachedCpuCores: number | undefined = options.cpuCores;
  let state: HostCapacityState = "open";
  /** Last non-paused effective state, used to resume after the reversible DND switch is turned off. */
  let resumeState: HostCapacityState = "open";
  let lastPublished: TelemetryPublishBaseline | null = null;
  let started = false;
  let disposed = false;
  let timer: TimerHandle | null = null;
  let sampling: Promise<HostTelemetrySampleResult> | null = null;
  let pendingImmediateSample = false;
  /**
   * r2 建议-1: monotonically increasing publish generation. Every onSettingsChanged() bumps it
   * synchronously, so any older in-flight sample that resumes after an await observes the mismatch
   * and is discarded ("superseded") instead of writing a stale state/envelope over newer saved
   * settings (notably a late `open` overriding `paused`).
   */
  let publishGeneration = 0;

  const resolveCpuCores = (): number => {
    if (cachedCpuCores !== undefined) return Math.max(1, Math.round(cachedCpuCores) || 1);
    try {
      cachedCpuCores = Math.max(1, os.cpus()?.length ?? 1);
    } catch {
      cachedCpuCores = 1;
    }
    return cachedCpuCores;
  };

  const resolveServerId = async (paseo: PaseoApiLike | null): Promise<string | undefined> => {
    if (cachedServerId) return cachedServerId;
    try {
      let resolved: string | undefined;
      if (options.resolveServerId) resolved = await options.resolveServerId(paseo);
      else if (paseo && typeof paseo.hosts?.list === "function") {
        const directory = await paseo.hosts.list();
        resolved = directory?.self?.serverId;
      }
      if (typeof resolved === "string" && resolved.trim().length > 0) cachedServerId = resolved.trim();
    } catch {
      // resolution is best-effort; missing identity simply skips publishing
    }
    return cachedServerId;
  };

  const currentPaseo = (): PaseoApiLike | null => {
    try {
      return options.getPaseo?.() ?? capturedPaseo ?? null;
    } catch {
      return capturedPaseo;
    }
  };

  const doSampleInner = async (): Promise<HostTelemetrySampleResult> => {
    const sampleGeneration = publishGeneration;
    const superseded = (): HostTelemetrySampleResult => ({ published: false, signal: null, decision: null, skippedReason: "superseded" });
    const isStale = (): boolean => disposed || sampleGeneration !== publishGeneration;
    const sampledAt = now();
    let cpuAvg = averager.average;
    try {
      const sampler = options.sampleCpuTimes ?? (() => os.cpus());
      cpuAvg = averager.record(sampler());
    } catch {
      cpuAvg = averager.average;
    }
    let memory: AvailableMemorySample;
    try {
      memory = options.sampleMemory
        ? await options.sampleMemory()
        : await sampleAvailableMemMB();
    } catch {
      memory = fallbackMemory({});
    }
    if (isStale()) return superseded(); // await sampleMemory boundary
    let settings: { hostRole?: HostRole | string | null; paused?: boolean | null } | null | undefined;
    try {
      settings = options.getSettings?.();
    } catch {
      settings = null;
    }
    const role: HostRole = settings?.hostRole === "worker" ? "worker" : "interactive";
    const paused = settings?.paused === true;
    if (!averager.ready) {
      if (!paused) {
        const wasPaused = state === "paused";
        // Baseline/warm-up is UNKNOWN, never a real 0%. Keep the effective state non-admittable
        // and publish nothing until the first full 60s average exists (controller degrades safely).
        state = "full";
        resumeState = "full";
        if (!wasPaused) {
          return {
            published: false,
            signal: null,
            decision: { publish: false, reasons: ["deadband"], elapsedMs: null },
            skippedReason: "cpu_warmup",
          };
        }
        // R124: we were explicitly paused and the operator just resumed while still warming up.
        // Publish the conservative non-admittable state immediately so controllers stop seeing
        // a fresh `paused` signal; the 0% baseline is still never published as open.
      } else {
        // R124: paused is never admissible, so it is safe (and required for the one-click switch)
        // to publish `state:"paused"` immediately even before the 60s CPU baseline is ready.
        if (state !== "paused") resumeState = state;
        state = "paused";
      }
    } else if (paused) {
      if ((state as HostCapacityState) !== "paused") resumeState = state as HostCapacityState;
      state = "paused";
    } else {
      // The pure state machine treats an observed "paused" current state as absorbing. The
      // one-click switch is reversible, so resume from the last non-paused state and recompute
      // with the real thresholds; the pure helper's absorbing contract stays unchanged.
      const baseState = (state as HostCapacityState) === "paused" ? (resumeState === "paused" ? "open" : resumeState) : (state as HostCapacityState);
      state = nextHostCapacityState({ currentState: baseState, cpuAvg60s: cpuAvg, availMemMB: memory.availMemMB, role, paused: false });
      resumeState = state;
    }

    const paseo = currentPaseo();
    const serverId = await resolveServerId(paseo);
    if (isStale()) return superseded(); // await identity-resolution boundary (old settings/state computed)
    if (!serverId) return { published: false, signal: null, decision: null, skippedReason: "missing_server_id" };

    const signal = buildHostTelemetrySignal({
      serverId,
      state,
      role,
      cpuCores: resolveCpuCores(),
      cpuAvg60s: cpuAvg,
      availMemMB: memory.availMemMB,
      sampledAt,
      ttlMs,
      memoryBasis: memory.basis,
    });

    let runningCount = runningAgents.size;
    try {
      const activity = options.getActivity?.();
      if (activity) {
        runningCount = activity.runningCount;
      } else {
        if (typeof options.getRunningCount === "function") {
          runningCount = options.getRunningCount();
        } else if (paseo && typeof paseo.agents?.list === "function") {
          // S-02/O2-02: once a local Paseo handle was captured through a lifecycle hook, use the
          // real visible running/initializing set via bounded pagination + short total timeout.
          // Failure/timeout keeps the locally observed turn count below.
          const counted = await listLocalRunningSessionCount(paseo, {
            ...(options.localActivityTimeoutMs !== undefined ? { timeoutMs: options.localActivityTimeoutMs } : {}),
            ...(options.localActivityPageLimit !== undefined ? { pageLimit: options.localActivityPageLimit } : {}),
            ...(options.localActivityMaxPages !== undefined ? { maxPages: options.localActivityMaxPages } : {}),
          });
          if (typeof counted === "number" && Number.isFinite(counted)) runningCount = counted;
        }
      }
    } catch {
      // keep tracked values on activity provider failure
    }
    if (isStale()) return superseded(); // await local activity enumeration boundary
    const working = runningCount > 0;
    const decision = evaluateTelemetryDeadband({ signal, lastPublished, working });
    if (!decision.publish) return { published: false, signal, decision };

    let preferredDirectory: string | undefined;
    try {
      preferredDirectory = options.getPreferredWorkspaceDirectory?.() ?? options.preferredWorkspaceDirectory ?? undefined;
    } catch {
      preferredDirectory = options.preferredWorkspaceDirectory;
    }
    let writeOutcome: "ok" | "failed" | "stale" = "failed";
    if (isStale()) return superseded(); // never even start a stale transport write
    try {
      const transport = options.transport as HostTelemetryTransport & { publish?: HostTelemetryTransport["write"] };
      const write = typeof transport.write === "function" ? transport.write.bind(transport) : typeof transport.publish === "function" ? transport.publish.bind(transport) : null;
      if (write) {
        const transportKey = (typeof transport === "object" && transport !== null) || typeof transport === "function"
          ? transport as unknown as object
          : options.transport as unknown as object;
        // r5 F-02 / r6 F-03: track monotonic writeOpId, physical completionSeq, and whether timeout
        // bypassed this write so late-settling stale writes trigger dynamic, liveness-checked
        // compensation without ever overwriting newer authoritative commits or writing after dispose.
        const ledger = getTelemetryTransportWriteLedger(transportKey);
        const writeOpId = ++ledger.nextWriteOpId;
        let bypassed = false;
        const rewriteThis = () => write(paseo, signal, preferredDirectory ? { preferredDirectory } : undefined);
        const compConfig: TelemetryTransportCompensationConfig = { writeTimeoutMs, setTimer, clearTimer, logError };
        const writeBounds: TelemetryTransportWriteBounds<"ok" | "failed" | "stale"> = {
          writeTimeoutMs,
          setTimer,
          clearTimer,
          timeoutValue: "failed",
          shouldSkip: () => isStale(),
          skipValue: "stale",
          onTimeout: () => {
            bypassed = true;
            logError(`[host-telemetry] transport write timed out timeoutMs=${writeTimeoutMs}`);
          },
        };
        writeOutcome = await enqueueTelemetryTransportWrite<"ok" | "failed" | "stale">(transportKey, async () => {
          // Final last-moment liveness + publishGeneration check immediately before physical
          // transport entry: a task that became stale or disposed while queued is skipped entirely.
          if (isStale()) return "stale";
          try {
            const ok = (await rewriteThis()) === true;
            const doneSeq = ++ledger.completionSeq;
            if (ok && !bypassed && writeOpId > ledger.latestOkOpId) {
              ledger.latestOkOpId = writeOpId;
              ledger.latestOkCompletionSeq = doneSeq;
              ledger.latestOkRewrite = rewriteThis;
              ledger.latestOkIsLive = () => !disposed;
              ledger.latestOkConfig = compConfig;
            }
            // F-02/F-03: a bypassed old write that late-commits may have overwritten a newer
            // authoritative signal -> record its completionSeq and trigger dynamic compensation.
            if (bypassed && ledger.latestOkOpId > writeOpId) {
              ledger.staleLateCompletionSeq = Math.max(ledger.staleLateCompletionSeq, doneSeq);
              scheduleTelemetryWriteCompensation(transportKey, ledger);
            }
            return ok ? "ok" : "failed";
          } catch {
            const doneSeq = ++ledger.completionSeq;
            if (bypassed && ledger.latestOkOpId > writeOpId) {
              ledger.staleLateCompletionSeq = Math.max(ledger.staleLateCompletionSeq, doneSeq);
              scheduleTelemetryWriteCompensation(transportKey, ledger);
            }
            return "failed";
          }
        }, writeBounds);
      }
    } catch {
      writeOutcome = "failed";
    }
    if (writeOutcome === "stale" || isStale()) return superseded(); // a newer settings generation won while queued/in flight
    if (writeOutcome !== "ok") return { published: false, signal, decision, skippedReason: "transport_skipped" };
    lastPublished = { sampledAt: signal.sampledAt, state: signal.state, netFreeMemBucketGB: signal.netFreeMemBucketGB, cpuAvg60s: signal.cpuAvg60s };
    return { published: true, signal, decision };
  };

  const doSample = async (): Promise<HostTelemetrySampleResult> => {
    try {
      return await doSampleInner();
    } catch {
      // O-03: a sampling/clock/validation exception degrades silently and never escapes as an
      // unhandled rejection. No raw error text/stderr/path is logged or returned.
      state = "full";
      return { published: false, signal: null, decision: null, skippedReason: "sample_error" };
    }
  };

  const sampleNow = (): Promise<HostTelemetrySampleResult> => {
    if (disposed) return Promise.resolve({ published: false, signal: null, decision: null, skippedReason: "no_paseo" });
    if (sampling) return sampling;
    sampling = doSample().finally(() => {
      sampling = null;
    });
    return sampling;
  };

  /**
   * R124: immediate settings-change sample. If a sample is already in flight it completes with the
   * old settings first and this request is then re-run once with the fresh settings; repeated
   * pokes while one immediate pass is pending coalesce into one extra pass (never a loop).
   */
  const onSettingsChanged = async (): Promise<HostTelemetrySampleResult | null> => {
    if (disposed) return null;
    publishGeneration += 1; // r2 建议-1: synchronously invalidate every older in-flight sample
    pendingImmediateSample = true;
    if (sampling) {
      try {
        await sampling;
      } catch {
        // sampleNow never rejects; defensive only.
      }
    }
    let lastResult: HostTelemetrySampleResult | null = null;
    while (pendingImmediateSample && !disposed) {
      pendingImmediateSample = false;
      try {
        lastResult = await sampleNow();
      } catch {
        lastResult = null;
      }
    }
    return lastResult;
  };

  const schedule = () => {
    if (!started || disposed) return;
    timer = setTimer(() => {
      timer = null;
      if (!started || disposed) return;
      void sampleNow()
        .catch(() => undefined)
        .finally(() => schedule());
    }, intervalMs);
  };

  return {
    start() {
      if (started || disposed) return;
      started = true;
      schedule();
    },
    stop() {
      started = false;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      started = false;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      runningAgents.clear();
      disposeWindowsMemoryQueryWorker();
    },
    setPaseo(paseo) {
      if (paseo) {
        capturedPaseo = paseo;
        try {
          const pausedNow = options.getSettings?.()?.paused === true;
          if (pausedNow && started && !disposed && (lastPublished?.state !== "paused" || state !== "paused")) {
            // A host saved as paused publishes paused as soon as a local Paseo handle is captured.
            void onSettingsChanged();
          }
        } catch {
          // best-effort immediate paused publish; never let a settings getter failure break hooks
        }
      }
    },
    onTurnStarted(agentId) {
      if (typeof agentId === "string" && agentId.length > 0) runningAgents.add(agentId);
    },
    onTurnEnded(agentId) {
      if (typeof agentId === "string") runningAgents.delete(agentId);
    },
    sampleNow,
    onSettingsChanged,
    get state() {
      return state;
    },
    get lastPublished() {
      return lastPublished;
    },
  };
}
