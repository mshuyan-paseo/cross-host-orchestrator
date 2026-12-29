import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { PaseoApiLike } from "./target-host-client.ts";
import { sanitizeErrorText, describeError } from "./sanitize.ts";
import { HOST_ROLE_PROFILES } from "./capacity-signal.ts";
import { createServicePaseoSource, type ServicePaseoSource } from "./service-paseo.ts";
import {
  capReminderText,
  hostMatchesPolicy,
  normalizeHostPolicy,
  type HostLoadEntry,
  type HostLoadService,
  type HostLoadSnapshot,
} from "./host-load.ts";
import type {
  HostStatusTone,
  NormalizedHostPolicy,
  OrchestratorDoorbellView,
  OrchestratorHostView,
  OrchestratorRole,
  OrchestratorView,
  SchedulerWeight,
  SetSchedulerControlInput,
} from "../shared/scheduler.ts";

/**
 * R151 layer 3/4 — the ONE capacity doorbell state machine and authoritative view builder.
 *
 * Design invariants:
 *  - edge-driven: a real target session end/exit/archive edge rings immediately; pure hardware
 *    CPU/memory recovery requires two consecutive beats (anti-jitter);
 *  - one-shot + same-beat merge: a triggered bell is atomically deleted; all bells of the same
 *    controller satisfied in the same beat merge into ONE concise queued wake message;
 *  - FIFO one-slot-one-wake: one freed host slot wakes only the earliest matching controller;
 *  - same (controllerAgentId, waitKey) cannot ring twice inside 60 seconds; re-arming is allowed;
 *  - delivery only to alive, non-archived controllers who are idle for >= 2s, always with
 *    activeTurnBehavior:"queue" (never interrupt / steer);
 *  - unrelated keys, other controllers, user chat and pause never clear armed bells;
 *  - 60 minute overdue bells: archived/disappeared owners are cleaned silently; alive owners get
 *    exactly one terminal timeout notice once idle;
 *  - doorbellPaused is a global send gate: armed bells are preserved and re-evaluated on resume;
 *  - tiny atomic tmp+rename persistence of paused + active bells only.
 */

export const DOORBELL_MAX_PER_CONTROLLER = 4;
export const DOORBELL_WAIT_KEY_MAX_CHARS = 64;
export const DOORBELL_WAIT_LABEL_MAX_CHARS = 80;
export const DOORBELL_COOLDOWN_MS = 60_000;
export const DOORBELL_TIMEOUT_MS = 60 * 60_000;
export const DOORBELL_IDLE_MIN_MS = 2_000;
export const DOORBELL_HARDWARE_RECOVERY_BEATS = 2;
export const DOORBELL_BEAT_INTERVAL_MS = 1_000;
export const DOORBELL_WAKE_MAX_CHARS = 400;
/** r2 M-03: bounded per-controller retry delays after a transient queued-send failure. */
export const DOORBELL_DELIVERY_RETRY_MS: readonly number[] = Object.freeze([1_000, 2_000, 5_000, 15_000, 30_000]);
/** r217 D-A4: transient delivery failures log the first line, then every Nth or >=60s apart. */
export const DOORBELL_FAILURE_LOG_EVERY = 10;
export const DOORBELL_FAILURE_LOG_INTERVAL_MS = 60_000;
export const SCHEDULER_STATE_FILE = "scheduler-state.json";
const PERSISTED_VERSION = 1 as const;
const LOCAL_EDGE_KEY = "\u0000local-host";
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

type TimerHandle = unknown;

export interface DoorbellRecord {
  waitKey: string;
  controllerAgentId: string;
  controllerTitle: string;
  label: string;
  weight: SchedulerWeight;
  hostPolicy: NormalizedHostPolicy;
  requireZeroDsh: boolean;
  armedAt: number;
  seq: number;
}

interface InternalDoorbell extends DoorbellRecord {
  hardwareStreak: number;
  edgeReady: boolean;
  edgeInitialized: boolean;
  edgeSeen: Record<string, number>;
}

interface PersistedDoorbellState {
  version: typeof PERSISTED_VERSION;
  doorbellPaused: boolean;
  nextSeq: number;
  doorbells: DoorbellRecord[];
}

export interface ControllerInspection {
  alive?: boolean;
  archived?: boolean;
  status?: string | null;
  title?: string | null;
}

export interface DoorbellWakeDeliveryInput {
  paseo: PaseoApiLike;
  controllerAgentId: string;
  controllerTitle: string;
  kind: "capacity" | "timeout";
  waitKeys: string[];
  hostLabels: string[];
  messageId: string;
  text: string;
  activeTurnBehavior: "queue";
}

export interface DoorbellWakeDeliveryResult {
  ok?: boolean;
  detail?: string;
}

export type DoorbellToolAction = "armed" | "refreshed" | "not_needed" | "cleared" | "cleared_all" | "none" | "error";

export interface DoorbellToolResult {
  ok: boolean;
  action: DoorbellToolAction;
  code?: string;
  message?: string;
  waitKey?: string;
  label?: string;
  activeCount?: number;
  max?: number;
}

export interface DoorbellToolRequest {
  controllerAgentId?: string | null;
  controllerTitle?: string | null;
  clearWaitKey?: string | null;
  waitKey?: string | null;
  waitLabel?: string | null;
  weight?: SchedulerWeight;
  hostPolicy?: NormalizedHostPolicy;
  requireZeroDsh?: boolean;
  hasAcceptableHosts: boolean;
  paseo?: PaseoApiLike | null;
}

export interface DoorbellSchedulerOptions {
  service: Pick<HostLoadService, "getSnapshot">;
  now?: () => number;
  /** Explicit private data directory; undefined resolves the plugin data dir, null disables disk. */
  dataDir?: string | null;
  setTimer?: (callback: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  beatIntervalMs?: number;
  getRole?: () => OrchestratorRole;
  sendWake?: (input: DoorbellWakeDeliveryInput) => Promise<DoorbellWakeDeliveryResult | void> | DoorbellWakeDeliveryResult | void;
  inspectController?: (paseo: PaseoApiLike | null, agentId: string) => Promise<ControllerInspection | null | undefined>;
  logError?: (line: string) => void;
  randomId?: () => string;
  /**
   * r217 (D-A2/S-A1): single long-lived service-identity API source. Production wires the
   * resolver built from `server.paseo` (0.23.0+) with its lazy legacy fallback (0.22.4). All
   * background evaluation, restore, and wake use only this handle. Omitted means a standalone
   * legacy source seeded by the existing explicit/attach parameters (direct embedders/tests).
   */
  paseoSource?: ServicePaseoSource;
}

export interface OrchestratorViewBuildOptions {
  /** Explicit fresh host scan (control path / on-demand refresh); bypasses HostLoadService's raw cache. */
  fresh?: boolean;
}

export interface DoorbellScheduler {
  /**
   * r217: legacy/seed capture only. Routes through the single service-identity source: on 0.23.0+
   * it can never replace `server.paseo`; RPC handlers no longer call it. Kept for the lifecycle
   * hook capture seam and direct embedders/tests.
   */
  attachPaseo(paseo: PaseoApiLike | null | undefined): void;
  noteControllerSeen(agentId: string, title?: string | null): void;
  noteControllerTurnStarted(agentId: string, title?: string | null): void;
  noteControllerTurnEnded(agentId: string, title?: string | null): void;
  noteControllerGone(agentId: string): void;
  /** r2 M-04: authoritative ownership check against live doorbell storage (includes restored bells). */
  hasDoorbellsForOwner(agentId: string): boolean;
  /** Target-side session end/exit/archive edge. serverId omitted means the local controller host. */
  noteTargetEdge(serverId?: string | null): void;
  /** Prime/refresh the session-count edge baseline from a fresh tool query without clearing bells. */
  observeSnapshot(snapshot: HostLoadSnapshot): void;
  /** R202: drop the read-only view in-flight single-flight slot immediately (settings/role changes). */
  invalidateViewCache(): void;
  restore(paseo?: PaseoApiLike | null): Promise<void>;
  applyToolDoorbell(request: DoorbellToolRequest): DoorbellToolResult;
  setPaused(paused: boolean): boolean;
  isPaused(): boolean;
  cancelDoorbell(controllerAgentId: string, waitKey: string): boolean;
  getDoorbells(): DoorbellRecord[];
  beat(paseo?: PaseoApiLike | null): Promise<void>;
  evaluateNow(paseo?: PaseoApiLike | null): Promise<void>;
  buildView(paseo?: PaseoApiLike | null, options?: OrchestratorViewBuildOptions): Promise<OrchestratorView>;
  dispose(): void;
}

interface ControllerRuntime {
  agentId: string;
  title: string;
  alive: boolean;
  archived: boolean;
  running: boolean;
  idleSince: number | null;
  turnKnown: boolean;
}

interface Deliverability {
  alive: boolean;
  deliverable: boolean;
  title: string;
}

interface EvalInfo {
  accepted: HostLoadEntry[];
  edgeChanged: boolean;
  firable: boolean;
  cooldownReady: boolean;
}

/** Production plugin-private data directory. Explicit env override supports deterministic tests. */
export function resolveSchedulerDataDir(env: Record<string, string | undefined> = process.env, home: string = os.homedir()): string {
  const explicit = env.CHO_SCHEDULER_STATE_DIR?.trim() || env.PASEO_PLUGIN_DATA_DIR?.trim();
  if (explicit) return explicit;
  const paseoHome = env.PASEO_HOME?.trim() || join(home, ".paseo");
  return join(paseoHome, "plugin-data", "cross-host-orchestrator");
}

function cloneDoorbell(bell: InternalDoorbell): DoorbellRecord {
  return {
    waitKey: bell.waitKey,
    controllerAgentId: bell.controllerAgentId,
    controllerTitle: bell.controllerTitle,
    label: bell.label,
    weight: bell.weight,
    hostPolicy: { include: [...bell.hostPolicy.include], exclude: [...bell.hostPolicy.exclude] },
    requireZeroDsh: bell.requireZeroDsh,
    armedAt: bell.armedAt,
    seq: bell.seq,
  };
}

function sanitizeBoundedText(value: unknown, maxChars: number, fallback = ""): string {
  let safe = "";
  if (typeof value === "string") {
    try {
      safe = sanitizeErrorText(value).replace(/[\r\n\t]+/g, " ").trim();
    } catch {
      safe = "";
    }
  }
  const chosen = safe.length > 0 ? safe : fallback;
  return Array.from(chosen).slice(0, maxChars).join("");
}

function sanitizePolicyTokens(tokens: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const token of Array.isArray(tokens) ? tokens : []) {
    if (typeof token !== "string") continue;
    const safe = sanitizeBoundedText(token.trim(), 120);
    if (safe.length > 0 && !out.includes(safe)) out.push(safe);
  }
  return out;
}

function sanitizePolicy(policy: { include?: readonly string[]; exclude?: readonly string[] } | null | undefined): NormalizedHostPolicy {
  const normalized = normalizeHostPolicy(policy);
  return { include: sanitizePolicyTokens(normalized.include), exclude: sanitizePolicyTokens(normalized.exclude) };
}

function validWaitKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > DOORBELL_WAIT_KEY_MAX_CHARS || CONTROL_CHARACTERS.test(trimmed)) return null;
  return trimmed;
}

function normalizeWeight(value: unknown): SchedulerWeight {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (normalized === "light" || normalized === "normal" || normalized === "heavy") return normalized;
  return "heavy";
}

/**
 * Pure summary-line authority: short human Chinese, no ticking countdown, no guessed demand count.
 */
export function formatOrchestratorSummary(input: { paused: boolean; waiting: number; running: number }): string {
  const waiting = Math.max(0, Math.floor(input.waiting));
  const running = Math.max(0, Math.floor(input.running));
  if (input.paused) {
    return `自动唤醒已暂停 · 共 ${running} 个会话在跑${waiting > 0 ? ` · ${waiting} 项等待空位` : ""}`;
  }
  if (waiting > 0) return `${waiting} 项任务正等主机空位 · ${running} 个会话在跑`;
  if (running === 0) return "当前无任务被主机资源卡住 · 暂无运行中会话";
  return `当前无任务被主机资源卡住 · ${running} 个会话在跑（其余受前置/同仓约束，见需求胶囊）`;
}

function suffixOfRunning(runningCount: number | null | undefined): string {
  const count = typeof runningCount === "number" && Number.isFinite(runningCount) && runningCount > 0 ? Math.floor(runningCount) : 0;
  return count === 0 ? "空闲" : `${count} 在跑`;
}

/**
 * Pure server-side status phrase for one host. Constant text only: never embeds a remaining-seconds
 * countdown, so the PC detail popover can re-render every second without jitter.
 */
export function deriveOrchestratorHostStatus(entry: HostLoadEntry, options: { isController: boolean }): { statusText: string; statusTone: HostStatusTone } {
  if (!entry.online || entry.status === "offline") return { statusText: "离线", statusTone: "offline" };
  if (entry.status !== "ok" || entry.reachable === false) {
    if (entry.backoff === true) return { statusText: "报错退避中", statusTone: "warn" };
    return { statusText: "不可用(查询失败)", statusTone: "warn" };
  }
  if (options.isController) return { statusText: "主控机", statusTone: "controller" };
  if (entry.cpuReady === false) return { statusText: "CPU 采样中", statusTone: "warn" };
  if (typeof entry.cpuAvg60s !== "number") {
    // r3 F-03: an older target that simply never reports the 60s average is not merely "sampling";
    // it is explicitly unreported and never admitted by this controller.
    return { statusText: entry.factsStale === true ? "CPU 均线未上报 · 不放行" : "CPU 采样中", statusTone: "warn" };
  }
  if (typeof entry.runningCount !== "number") return { statusText: "运行计数未上报 · 不放行", statusTone: "warn" };
  if (typeof entry.dshRunningCount !== "number" && entry.factsStale === true && entry.admitted !== true) return { statusText: "DSH 计数未上报 · 不放行", statusTone: "warn" };
  const suffix = suffixOfRunning(entry.runningCount);
  const verdict = entry.capacity?.verdict;
  if (verdict) {
    switch (verdict.code) {
      case "ok":
        return { statusText: `${verdict.label} · ${suffix}`, statusTone: "ok" };
      case "small_only":
        return { statusText: `${verdict.label} · ${suffix}`, statusTone: "warn" };
      case "wait":
        return { statusText: `${verdict.label} · ${suffix}`, statusTone: "cool" };
      case "red":
        return { statusText: `${verdict.label} · ${suffix}`, statusTone: "busy" };
      case "paused":
      case "backing_off":
      case "probing":
        return { statusText: `${verdict.label} · ${suffix}`, statusTone: "warn" };
      case "offline":
        return { statusText: "离线", statusTone: "offline" };
      case "controller":
        return { statusText: "主控机", statusTone: "controller" };
      default:
        return { statusText: `指标未就绪 · ${suffix}`, statusTone: "warn" };
    }
  }
  const state = entry.elasticState;
  if (state === "paused") return { statusText: `已暂停接单 · ${suffix}`, statusTone: "warn" };
  if (state === "backing_off") return { statusText: `退避中 · ${suffix}`, statusTone: "warn" };
  if (state === "half_open") return { statusText: `试探中 · ${suffix}`, statusTone: "warn" };
  if (state === "warming") return { statusText: `稍后再派 · ${suffix}`, statusTone: "cool" };
  if (entry.admitted === true) return { statusText: `可承接 · ${suffix}`, statusTone: "ok" };
  const reason = typeof entry.reason === "string" ? entry.reason : "";
  if (reason.startsWith("内存留底线")) {
    const reserveGB = Math.max(
      1,
      Math.round(
        (typeof entry.baseReserveMB === "number" && entry.baseReserveMB > 0
          ? entry.baseReserveMB
          : HOST_ROLE_PROFILES.interactive.baseReserveMB) / 1024,
      ),
    );
    return { statusText: `达内存安全线（留 ${reserveGB}G 保底）· ${suffix}`, statusTone: "busy" };
  }
  if (state === "full") return { statusText: `不可承接 · ${suffix}`, statusTone: "busy" };
  if (state === "cruise") return { statusText: `暂不可派单 · ${suffix}`, statusTone: "warn" };
  if (state === "dsh_busy") return { statusText: `有 DSH 在跑 · ${suffix}`, statusTone: "busy" };
  if (state === "truncated") return { statusText: `会话计数不完整 · ${suffix}`, statusTone: "warn" };
  if (state === "degraded") return { statusText: `指标未就绪 · ${suffix}`, statusTone: "warn" };
  return { statusText: `暂不可派单 · ${suffix}`, statusTone: "warn" };
}

export function formatDoorbellFilterSummary(policy: NormalizedHostPolicy, labelFor: (token: string) => string, requireZeroDsh: boolean): string {
  const parts: string[] = [];
  if (policy.include.length > 0) parts.push(`仅${policy.include.map(labelFor).join("、")}`);
  if (policy.exclude.length > 0) parts.push(`排除${policy.exclude.map(labelFor).join("、")}`);
  if (requireZeroDsh) parts.push("需 0 个 DSH");
  return parts.length > 0 ? parts.join(" · ") : "任意执行机";
}

export function createDoorbellScheduler(options: DoorbellSchedulerOptions): DoorbellScheduler {
  const now = options.now ?? (() => Date.now());
  const beatIntervalMs = Math.max(50, Number.isFinite(options.beatIntervalMs) ? Number(options.beatIntervalMs) : DOORBELL_BEAT_INTERVAL_MS);
  const defaultSetTimer = (callback: () => void, ms: number): TimerHandle => {
    const handle = setTimeout(callback, Math.max(0, ms));
    if (typeof handle === "object" && handle !== null && "unref" in handle && typeof (handle as { unref?: () => void }).unref === "function") {
      (handle as { unref: () => void }).unref();
    }
    return handle;
  };
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? ((handle: TimerHandle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const logError = options.logError ?? ((line: string) => process.stderr.write(`${line}\n`));
  const randomId = options.randomId ?? randomUUID;
  const dataDir = options.dataDir === null ? null : options.dataDir ?? resolveSchedulerDataDir();
  const stateFilePath = dataDir ? join(dataDir, SCHEDULER_STATE_FILE) : null;
  /**
   * r217 D-A2: the ONLY PaseoApi handle used by background work. On 0.23.0+ this is fixed to the
   * plugin-scope `server.paseo`; on 0.22.4 it lazily captures the plugin-level singleton once.
   * No RPC-scoped `context.paseo` is ever stored as the scheduler's service handle.
   */
  const paseoSource = options.paseoSource ?? createServicePaseoSource(null);
  const servicePaseo = (): PaseoApiLike | null => paseoSource.get();
  let persistCounter = 0;

  let disposed = false;
  let doorbellPaused = false;
  let nextSeq = 1;
  let bells: InternalDoorbell[] = [];
  let timer: TimerHandle | null = null;
  let timerArmed = false;
  let runningPromise: Promise<void> | null = null;
  let rerunRequested = false;
  /** r2 M-03: delivery attempts are locked per planned group until the awaited send settles. */
  const inFlightGroups = new Set<string>();
  /** r2 M-03: controller -> transient send failure count and next retry instant. */
  const deliveryBackoff = new Map<string, { failures: number; until: number }>();
  /**
   * r217 D-A4: per-(controller, kind) transient delivery failure log throttle state. Logs the
   * first failure immediately, then every 10th cumulative failure or once >=60s since the last
   * logged line. Reset on successful delivery and whenever that controller's bells are cleaned.
   */
  const deliveryFailureLog = new Map<string, { failures: number; lastLoggedAt: number }>();
  const runtime = new Map<string, ControllerRuntime>();
  const edgeRevisions = new Map<string, number>();
  const lastRangAt = new Map<string, number>();
  const lastRunningByHost = new Map<string, { running: number | null; dsh: number | null }>();
  let lastProbeHosts: HostLoadEntry[] = [];
  /**
   * R202 read-only view single-flight state. The expensive raw scan cache lives in HostLoadService
   * (short TTL, raw facts only); every buildView still derives a fresh capacity snapshot from it so
   * reservations, claim cooldowns and clock-decayed values are never stale. State mutations bump the
   * generation so read-only views arriving after a control/tool change never join an older in-flight read.
   */
  let viewSnapshotGeneration = 0;
  let viewSnapshotInFlight: { generation: number; promise: Promise<HostLoadSnapshot | null> } | null = null;

  function invalidateViewSnapshotCache(): void {
    viewSnapshotGeneration += 1;
    viewSnapshotInFlight = null;
  }

  /* ------------------------------------------------------------------------------------------ */
  /* Persistence: tiny JSON, atomic write-temp-then-rename, strict sanitization on load.          */
  /* ------------------------------------------------------------------------------------------ */

  function persist(): void {
    if (!stateFilePath) return;
    const document: PersistedDoorbellState = {
      version: PERSISTED_VERSION,
      doorbellPaused,
      nextSeq,
      doorbells: bells.map((bell) => cloneDoorbell(bell)).sort((left, right) => left.seq - right.seq),
    };
    persistCounter += 1;
    const tempPath = `${stateFilePath}.${process.pid}.${persistCounter}.tmp`;
    try {
      mkdirSync(dataDir as string, { recursive: true });
      writeFileSync(tempPath, `${JSON.stringify(document)}\n`, "utf8");
      renameSync(tempPath, stateFilePath);
    } catch (error) {
      try { unlinkSync(tempPath); } catch { /* best-effort temp cleanup */ }
      logError(`[doorbell] 状态持久化失败：${describeError(error)}`);
    }
  }

  function restoreInternalBell(raw: unknown, fallbackSeq: number): InternalDoorbell | null {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Record<string, unknown>;
    const waitKey = validWaitKey(item.waitKey);
    const controllerAgentId = typeof item.controllerAgentId === "string" ? item.controllerAgentId.trim().slice(0, 200) : "";
    if (!waitKey || controllerAgentId.length === 0) return null;
    const weight = normalizeWeight(item.weight);
    const policyRaw = item.hostPolicy && typeof item.hostPolicy === "object" ? (item.hostPolicy as { include?: unknown; exclude?: unknown }) : {};
    const hostPolicy = sanitizePolicy({
      include: Array.isArray(policyRaw.include) ? policyRaw.include.filter((value): value is string => typeof value === "string") : [],
      exclude: Array.isArray(policyRaw.exclude) ? policyRaw.exclude.filter((value): value is string => typeof value === "string") : [],
    });
    const armedAtRaw = Number(item.armedAt);
    const armedAt = Number.isFinite(armedAtRaw) && armedAtRaw >= 0 ? armedAtRaw : now();
    const seqRaw = Number(item.seq);
    const seq = Number.isFinite(seqRaw) && seqRaw >= 0 ? Math.floor(seqRaw) : fallbackSeq;
    const label = sanitizeBoundedText(item.label, DOORBELL_WAIT_LABEL_MAX_CHARS, waitKey) || waitKey;
    const controllerTitle = sanitizeBoundedText(item.controllerTitle, 120);
    return {
      waitKey,
      controllerAgentId,
      controllerTitle,
      label,
      weight,
      hostPolicy,
      requireZeroDsh: item.requireZeroDsh === true,
      armedAt,
      seq,
      hardwareStreak: 0,
      edgeReady: false,
      edgeInitialized: false,
      edgeSeen: {},
    };
  }

  function loadPersistedState(): void {
    if (!stateFilePath) return;
    let raw: string;
    try {
      raw = readFileSync(stateFilePath, "utf8");
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || parsed.version !== PERSISTED_VERSION) return;
      doorbellPaused = parsed.doorbellPaused === true;
      const rawBells = Array.isArray(parsed.doorbells) ? parsed.doorbells : [];
      const restored: InternalDoorbell[] = [];
      const perController = new Map<string, number>();
      let derivedSeq = 1;
      for (const item of rawBells) {
        const bell = restoreInternalBell(item, derivedSeq);
        if (!bell) continue;
        if (restored.some((existing) => existing.controllerAgentId === bell.controllerAgentId && existing.waitKey === bell.waitKey)) continue;
        const count = perController.get(bell.controllerAgentId) ?? 0;
        if (count >= DOORBELL_MAX_PER_CONTROLLER) continue;
        perController.set(bell.controllerAgentId, count + 1);
        restored.push(bell);
        derivedSeq = Math.max(derivedSeq + 1, bell.seq + 1);
      }
      restored.sort((left, right) => left.seq - right.seq || left.armedAt - right.armedAt);
      bells = restored;
      const persistedNext = Number(parsed.nextSeq);
      nextSeq = Math.max(Number.isFinite(persistedNext) && persistedNext >= 1 ? Math.floor(persistedNext) : 1, derivedSeq);
    } catch (error) {
      // Corrupt state must never crash plugin startup; start clean.
      logError(`[doorbell] 状态恢复失败，已按空状态启动：${describeError(error)}`);
      doorbellPaused = false;
      bells = [];
      nextSeq = 1;
    }
  }

  loadPersistedState();

  /* ------------------------------------------------------------------------------------------ */
  /* Timers + controller runtime tracking                                                         */
  /* ------------------------------------------------------------------------------------------ */

  function clearScheduledTimer(): void {
    if (!timerArmed || timer === null) {
      timer = null;
      timerArmed = false;
      return;
    }
    const handle = timer;
    timer = null;
    timerArmed = false;
    try { clearTimer(handle); } catch { /* best effort */ }
  }

  function armTimer(delayMs: number): void {
    if (disposed || doorbellPaused || bells.length === 0 || !servicePaseo()) {
      clearScheduledTimer();
      return;
    }
    if (timerArmed) return;
    timerArmed = true;
    const handle = setTimer(() => {
      timer = null;
      timerArmed = false;
      void runEvaluation("beat").finally(() => {
        if (!disposed && !doorbellPaused && bells.length > 0) armTimer(beatIntervalMs);
      });
    }, Math.max(0, delayMs));
    timer = handle;
  }

  function ensureRuntime(agentId: string, title?: string | null): ControllerRuntime {
    let state = runtime.get(agentId);
    if (!state) {
      state = { agentId, title: "", alive: true, archived: false, running: false, idleSince: null, turnKnown: false };
      runtime.set(agentId, state);
    }
    const cleanTitle = typeof title === "string" ? sanitizeBoundedText(title, 120) : "";
    if (cleanTitle.length > 0) state.title = cleanTitle;
    return state;
  }

  function updatePersistedTitles(agentId: string, title: string): void {
    if (title.length === 0) return;
    let changed = false;
    for (const bell of bells) {
      if (bell.controllerAgentId === agentId && bell.controllerTitle !== title) {
        bell.controllerTitle = title;
        changed = true;
      }
    }
    if (changed) persist();
  }

  function noteControllerSeen(agentId: string, title?: string | null): void {
    if (disposed || typeof agentId !== "string" || agentId.trim().length === 0) return;
    const id = agentId.trim();
    const state = ensureRuntime(id, title);
    state.alive = true;
    state.archived = false;
    if (state.title.length > 0) updatePersistedTitles(id, state.title);
  }

  function noteControllerTurnStarted(agentId: string, title?: string | null): void {
    if (disposed || typeof agentId !== "string" || agentId.trim().length === 0) return;
    const id = agentId.trim();
    const state = ensureRuntime(id, title);
    state.alive = true;
    state.archived = false;
    state.running = true;
    state.idleSince = null;
    state.turnKnown = true;
    if (state.title.length > 0) updatePersistedTitles(id, state.title);
  }

  function noteControllerTurnEnded(agentId: string, title?: string | null): void {
    if (disposed || typeof agentId !== "string" || agentId.trim().length === 0) return;
    const id = agentId.trim();
    const state = ensureRuntime(id, title);
    state.alive = true;
    state.archived = false;
    state.running = false;
    state.idleSince = now();
    state.turnKnown = true;
    if (state.title.length > 0) updatePersistedTitles(id, state.title);
    if (bells.some((bell) => bell.controllerAgentId === id)) armTimer(DOORBELL_IDLE_MIN_MS);
  }

  function noteControllerGone(agentId: string): void {
    if (typeof agentId !== "string" || agentId.trim().length === 0) return;
    const id = agentId.trim();
    const state = ensureRuntime(id);
    state.alive = false;
    state.archived = true;
    state.running = false;
    state.idleSince = null;
    state.turnKnown = true;
    resetDeliveryFailure(id);
    // r2 M-04: gone/archived owners are cleaned immediately and silently from authoritative
    // storage. This never depends on lifecycle `roots`: restored owners are found here too.
    const before = bells.length;
    bells = bells.filter((bell) => bell.controllerAgentId !== id);
    if (bells.length !== before) {
      persist();
      if (bells.length === 0) clearScheduledTimer();
    }
  }

  function hasDoorbellsForOwner(agentId: string): boolean {
    if (typeof agentId !== "string" || agentId.trim().length === 0) return false;
    const id = agentId.trim();
    return bells.some((bell) => bell.controllerAgentId === id);
  }

  function bumpEdge(key: string): void {
    edgeRevisions.set(key, (edgeRevisions.get(key) ?? 0) + 1);
  }

  function snapshotEdgeRevisions(): Record<string, number> {
    return Object.fromEntries(edgeRevisions.entries());
  }

  function noteTargetEdge(serverId?: string | null): void {
    if (disposed) return;
    invalidateViewSnapshotCache();
    const explicit = typeof serverId === "string" && serverId.trim().length > 0 ? serverId.trim() : null;
    if (explicit && lastProbeHosts.some((host) => host.isLocal && host.serverId === explicit)) {
      bumpEdge(LOCAL_EDGE_KEY);
    } else {
      bumpEdge(explicit ?? LOCAL_EDGE_KEY);
    }
    if (bells.length > 0 && !doorbellPaused && servicePaseo()) void runEvaluation("event");
  }

  function observeSnapshot(snapshot: HostLoadSnapshot): void {
    if (disposed || !snapshot) return;
    const okHosts = snapshot.hosts.filter((host) => host.status === "ok");
    // Use the same drop detector as the periodic probe so a tool query also notices an edge.
    for (const host of okHosts) {
      const running = typeof host.runningCount === "number" ? host.runningCount : null;
      const dsh = typeof host.dshRunningCount === "number" ? host.dshRunningCount : null;
      const previous = lastRunningByHost.get(host.serverId);
      if (previous) {
        if (running !== null && previous.running !== null && running < previous.running) bumpEdge(host.serverId);
        if (dsh !== null && previous.dsh !== null && dsh < previous.dsh) bumpEdge(host.serverId);
      }
      lastRunningByHost.set(host.serverId, { running, dsh });
    }
    if (lastProbeHosts.length === 0 && okHosts.length > 0) lastProbeHosts = okHosts;
  }

  /* ------------------------------------------------------------------------------------------ */
  /* Delivery eligibility: alive, not archived, idle >= 2s, never interrupt.                     */
  /* ------------------------------------------------------------------------------------------ */

  async function defaultInspectController(paseo: PaseoApiLike | null, agentId: string): Promise<ControllerInspection | null> {
    try {
      const handle = paseo?.agents?.ref?.(agentId);
      if (!handle || typeof handle.refresh !== "function") return null;
      const refreshed = await handle.refresh();
      const agent = refreshed?.agent as { archivedAt?: unknown; status?: unknown; title?: unknown } | null | undefined;
      if (!agent || typeof agent !== "object") return { alive: false, archived: true };
      const archived = agent.archivedAt !== undefined && agent.archivedAt !== null && agent.archivedAt !== "" && agent.archivedAt !== false;
      return {
        alive: !archived,
        archived,
        status: typeof agent.status === "string" ? agent.status : null,
        title: typeof agent.title === "string" ? agent.title : null,
      };
    } catch {
      return null;
    }
  }
  const inspectController = options.inspectController ?? defaultInspectController;

  async function deliverabilityOf(agentId: string, paseo: PaseoApiLike | null, at: number, cache: Map<string, Deliverability>): Promise<Deliverability> {
    const cached = cache.get(agentId);
    if (cached) return cached;
    const blank = (alive: boolean, deliverable: boolean, title: string): Deliverability => {
      const result = { alive, deliverable, title };
      cache.set(agentId, result);
      return result;
    };
    let state = runtime.get(agentId);
    if (!state || !state.turnKnown || !state.alive || state.archived) {
      const info = await inspectController(paseo, agentId);
      if (info === undefined || info === null) {
        // Refresh unavailable/failed: use local lifecycle knowledge if we have it; otherwise wait.
        if (state && state.turnKnown && state.alive && !state.archived) {
          // fall through to local verdict
        } else {
          return blank(state?.alive !== false, false, state?.title ?? "");
        }
      } else if (info.alive === false || info.archived === true) {
        state = ensureRuntime(agentId);
        state.alive = false;
        state.archived = true;
        state.running = false;
        state.idleSince = null;
        state.turnKnown = true;
        return blank(false, false, state.title);
      } else {
        state = ensureRuntime(agentId, info.title);
        state.alive = true;
        state.archived = false;
        const status = typeof info.status === "string" ? info.status.trim().toLowerCase() : "";
        if (status === "running" || status === "initializing") {
          state.running = true;
          state.idleSince = null;
          state.turnKnown = true;
        } else if (status === "idle") {
          if (!state.turnKnown || state.idleSince === null) {
            state.running = false;
            state.idleSince = at;
          }
          state.turnKnown = true;
        } else if (status.length > 0) {
          // error/closed/unknown states are not idle: never deliver while not proven idle.
          state.running = true;
          state.idleSince = null;
          state.turnKnown = true;
        } else {
          // alive proven but status unknown: keep waiting for a definite idle observation.
          state.running = true;
          state.idleSince = null;
          state.turnKnown = true;
        }
      }
    }
    if (!state || !state.alive || state.archived) return blank(false, false, state?.title ?? "");
    const title = state.title || bells.find((bell) => bell.controllerAgentId === agentId)?.controllerTitle || "";
    if (state.running || state.idleSince === null) return blank(true, false, title);
    return blank(true, at - state.idleSince >= DOORBELL_IDLE_MIN_MS, title);
  }

  /** r2 M-03: propagate send failures to the state machine; only the caller may consume a bell. */
  async function sendWake(input: Omit<DoorbellWakeDeliveryInput, "activeTurnBehavior" | "messageId"> & { activeTurnBehavior: "queue"; messageId: string }): Promise<void> {
    if (options.sendWake) {
      const result = await options.sendWake(input);
      if (result && result.ok === false) throw new Error(result.detail || "wake sender rejected delivery");
      return;
    }
    const handle = input.paseo.agents?.ref?.(input.controllerAgentId);
    if (!handle || typeof handle.send !== "function") throw new Error("controller send handle unavailable");
    await handle.send(input.text, { activeTurnBehavior: "queue", messageId: input.messageId });
  }

  /**
   * r2 M-03: conservative terminal-owner classifier. Only an explicit archived/not-found signal
   * for the controller/session/agent silently cleans its bells; generic network/timeout errors
   * always remain retryable so a transient blip can never lose a wake or timeout notice.
   */
  function isTerminalOwnerDeliveryError(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const candidate = error as { code?: unknown; reason?: unknown; message?: unknown };
    const code = typeof candidate.code === "string" ? candidate.code.toUpperCase() : "";
    const reason = typeof candidate.reason === "string" ? candidate.reason.toUpperCase() : "";
    const tokens = `${code} ${reason}`;
    if (/\b(?:AGENT|CONTROLLER|SESSION|OWNER)_(?:ARCHIVED|NOT_FOUND|GONE|MISSING|UNKNOWN)\b/.test(tokens)) return true;
    if (/\bARCHIVED\b/.test(tokens) && /\b(?:AGENT|CONTROLLER|SESSION|OWNER|ARCHIVED)\b/.test(tokens)) return true;
    const message = typeof candidate.message === "string" ? candidate.message : "";
    if (/\b(?:agent|controller|session|owner)\b[^.!?\n]{0,80}\b(?:was |is |has been )?(?:archived|not found|missing|gone|no longer exists|does not exist|unknown)\b/i.test(message)) return true;
    return /(主控|会话|智能体|控制器)[^。！？\n]{0,30}(已归档|不存在|找不到|已消失)/.test(message);
  }

  function retryDelayFor(failures: number): number {
    const index = Math.min(Math.max(1, failures) - 1, DOORBELL_DELIVERY_RETRY_MS.length - 1);
    return DOORBELL_DELIVERY_RETRY_MS[index] ?? DOORBELL_DELIVERY_RETRY_MS[DOORBELL_DELIVERY_RETRY_MS.length - 1] ?? 1_000;
  }

  function recordDeliveryFailure(controllerAgentId: string, at: number): number {
    const failures = (deliveryBackoff.get(controllerAgentId)?.failures ?? 0) + 1;
    const delay = retryDelayFor(failures);
    deliveryBackoff.set(controllerAgentId, { failures, until: at + delay });
    return delay;
  }

  /**
   * r217 D-A4: bounded, sanitized diagnostics for the 30s transient-retry exit. The first failure
   * of a streak logs immediately; afterwards only every 10th cumulative failure or when at least
   * 60s passed since the last emitted line. Every emitted line carries the cumulative count.
   */
  function noteTransientDeliveryFailure(controllerAgentId: string, kind: "capacity" | "timeout", at: number, delay: number, error: unknown): void {
    const key = `${controllerAgentId}\u0000${kind}`;
    const previous = deliveryFailureLog.get(key);
    const failures = (previous?.failures ?? 0) + 1;
    const lastLoggedAt = previous?.lastLoggedAt ?? null;
    const shouldLog =
      failures === 1 ||
      failures % DOORBELL_FAILURE_LOG_EVERY === 0 ||
      lastLoggedAt === null ||
      at - lastLoggedAt >= DOORBELL_FAILURE_LOG_INTERVAL_MS;
    if (!shouldLog) {
      deliveryFailureLog.set(key, { failures, lastLoggedAt: lastLoggedAt as number });
      return;
    }
    deliveryFailureLog.set(key, { failures, lastLoggedAt: at });
    // describeError keeps the full existing redaction pipeline for tokens, paths and secrets.
    logError(`[doorbell] 唤醒投递失败（${kind}，累计第 ${failures} 次）：${describeError(error)}；保留门铃，${delay}ms 后重试`);
  }

  /** r217 D-A4: reset failure-log counters for one controller (all kinds), or everything. */
  function clearDeliveryFailureLog(controllerAgentId?: string): void {
    if (controllerAgentId === undefined) {
      deliveryFailureLog.clear();
      return;
    }
    const prefix = `${controllerAgentId}\u0000`;
    for (const key of Array.from(deliveryFailureLog.keys())) {
      if (key.startsWith(prefix)) deliveryFailureLog.delete(key);
    }
  }

  /** Successful delivery / doorbell cleanup: drop both backoff and cumulative failure counters. */
  function resetDeliveryFailure(controllerAgentId: string): void {
    deliveryBackoff.delete(controllerAgentId);
    clearDeliveryFailureLog(controllerAgentId);
  }

  /** A bell was explicitly cleared/removed: reset its log streak; drop backoff once no bell remains. */
  function noteDoorbellCleanupFor(controllerAgentId: string): void {
    clearDeliveryFailureLog(controllerAgentId);
    if (!bells.some((bell) => bell.controllerAgentId === controllerAgentId)) deliveryBackoff.delete(controllerAgentId);
  }

  function deliveryBlockedUntil(controllerAgentId: string, at: number): number {
    const backoff = deliveryBackoff.get(controllerAgentId);
    if (!backoff || backoff.until <= at) return 0;
    return backoff.until - at;
  }

  function nextRetryDelay(fallbackMs: number): number {
    let delay = fallbackMs;
    const at = now();
    for (const [controllerAgentId, backoff] of deliveryBackoff) {
      if (!bells.some((bell) => bell.controllerAgentId === controllerAgentId)) {
        resetDeliveryFailure(controllerAgentId);
        continue;
      }
      const remaining = backoff.until - at;
      if (remaining > 0) delay = Math.min(delay, remaining);
    }
    return Math.max(0, delay);
  }

  function wakeItemLabel(bell: DoorbellRecord): string {
    return bell.label && bell.label !== bell.waitKey ? `${bell.waitKey}（${bell.label}）` : bell.waitKey;
  }

  function capacityWakeText(groupBells: DoorbellRecord[], hostLabels: string[]): string {
    const items = groupBells.map(wakeItemLabel).join("、");
    const hosts = hostLabels.join("、") || "目标主机";
    return capReminderText(
      `[一次性门铃] 主机空位已就绪：${items} 可派单（${hosts}）。请立即调用 list_host_load（claim:true）领取并派单；本铃已一次性消费，不会重复提醒。`,
      DOORBELL_WAKE_MAX_CHARS,
    );
  }

  function timeoutWakeText(bell: DoorbellRecord): string {
    return capReminderText(
      `[一次性门铃] 超时撤回：等待空位已满 60 分钟，${wakeItemLabel(bell)} 已自动撤回。如仍需等待请重新调用 list_host_load 挂铃。`,
      DOORBELL_WAKE_MAX_CHARS,
    );
  }

  /* ------------------------------------------------------------------------------------------ */
  /* Core evaluation                                                                              */
  /* ------------------------------------------------------------------------------------------ */

  function updateEdgeObservations(snapshots: Map<SchedulerWeight, HostLoadSnapshot>): void {
    const seen = new Set<string>();
    for (const snapshot of snapshots.values()) {
      for (const host of snapshot.hosts) {
        if (host.status !== "ok" || seen.has(host.serverId)) continue;
        seen.add(host.serverId);
        const running = typeof host.runningCount === "number" ? host.runningCount : null;
        const dsh = typeof host.dshRunningCount === "number" ? host.dshRunningCount : null;
        const previous = lastRunningByHost.get(host.serverId);
        if (previous) {
          if (running !== null && previous.running !== null && running < previous.running) bumpEdge(host.serverId);
          if (dsh !== null && previous.dsh !== null && dsh < previous.dsh) bumpEdge(host.serverId);
        }
        lastRunningByHost.set(host.serverId, { running, dsh });
      }
    }
  }

  function syncBellEdgeBaseline(bell: InternalDoorbell, hosts: HostLoadEntry[]): void {
    for (const host of hosts) {
      bell.edgeSeen[host.serverId] = edgeRevisions.get(host.serverId) ?? 0;
      if (host.isLocal) bell.edgeSeen[LOCAL_EDGE_KEY] = edgeRevisions.get(LOCAL_EDGE_KEY) ?? 0;
    }
  }

  function acceptedHostsFor(snapshot: HostLoadSnapshot | undefined, bell: InternalDoorbell): HostLoadEntry[] {
    if (!snapshot) return [];
    const byId = new Map(snapshot.hosts.map((host) => [host.serverId, host]));
    const accepted: HostLoadEntry[] = [];
    for (const evaluation of snapshot.recommendedOrder) {
      const host = byId.get(evaluation.serverId);
      if (!host || host.status !== "ok" || evaluation.admitted !== true) continue;
      if (!hostMatchesPolicy(host, bell.hostPolicy)) continue;
      if (bell.requireZeroDsh && host.dshRunningCount !== 0) continue;
      accepted.push(host);
    }
    return accepted;
  }

  function cooldownKey(agentId: string, waitKey: string): string {
    return `${agentId}\u0000${waitKey}`;
  }

  function cooldownReadyAt(agentId: string, waitKey: string, at: number): boolean {
    const last = lastRangAt.get(cooldownKey(agentId, waitKey));
    return last === undefined || at - last >= DOORBELL_COOLDOWN_MS;
  }

  async function evaluateInternal(mode: "beat" | "event", explicitPaseo?: PaseoApiLike | null): Promise<void> {
    if (disposed) return;
    // r217: an explicit argument is only a legacy/standalone seed (direct embedders/tests); it can
    // never overwrite a 0.23.0+ `server.paseo` binding.
    if (explicitPaseo) paseoSource.captureLongLived(explicitPaseo);
    const paseo = servicePaseo();
    if (!paseo || bells.length === 0) return;
    if (doorbellPaused) return;
    const weights = Array.from(new Set(bells.map((bell) => bell.weight)));
    const snapshots = new Map<SchedulerWeight, HostLoadSnapshot>();
    for (const weight of weights) {
      try {
        const snapshot = await options.service.getSnapshot(paseo, { fresh: true, controllerAgentId: null, taskWeight: weight });
        if (snapshot.error === undefined) snapshots.set(weight, snapshot);
      } catch (error) {
        logError(`[doorbell] 读取主机容量失败：${describeError(error)}`);
      }
    }
    if (disposed || doorbellPaused) return;
    const primary = snapshots.values().next().value as HostLoadSnapshot | undefined;
    if (!primary) return;
    lastProbeHosts = primary.hosts.filter((host) => host.status === "ok");
    updateEdgeObservations(snapshots);
    const at = now();
    const hosts = lastProbeHosts;

    // First: baseline restored bells and classify each bell's capacity satisfaction.
    const infoByBell = new Map<InternalDoorbell, EvalInfo>();
    for (const bell of bells) {
      if (!bell.edgeInitialized) {
        bell.edgeSeen = snapshotEdgeRevisions();
        syncBellEdgeBaseline(bell, hosts);
        bell.edgeInitialized = true;
        bell.edgeReady = false;
        bell.hardwareStreak = 0;
      }
      const accepted = acceptedHostsFor(snapshots.get(bell.weight), bell);
      if (accepted.length === 0) {
        bell.hardwareStreak = 0;
        bell.edgeReady = false;
        infoByBell.set(bell, { accepted, edgeChanged: false, firable: false, cooldownReady: false });
        continue;
      }
      let edgeChanged = false;
      for (const host of accepted) {
        const rev = edgeRevisions.get(host.serverId) ?? 0;
        if (rev > (bell.edgeSeen[host.serverId] ?? 0)) edgeChanged = true;
        if (host.isLocal) {
          const localRev = edgeRevisions.get(LOCAL_EDGE_KEY) ?? 0;
          if (localRev > (bell.edgeSeen[LOCAL_EDGE_KEY] ?? 0)) edgeChanged = true;
        }
      }
      if (edgeChanged) bell.edgeReady = true;
      if (mode === "beat" && !edgeChanged) bell.hardwareStreak += 1;
      const firable = bell.edgeReady || bell.hardwareStreak >= DOORBELL_HARDWARE_RECOVERY_BEATS;
      infoByBell.set(bell, { accepted, edgeChanged, firable, cooldownReady: cooldownReadyAt(bell.controllerAgentId, bell.waitKey, at) });
    }
    // A new edge is "consumed" by this evaluation; future hardware-only recovery must earn its beats.
    for (const bell of bells) {
      for (const host of hosts) {
        bell.edgeSeen[host.serverId] = Math.max(bell.edgeSeen[host.serverId] ?? 0, edgeRevisions.get(host.serverId) ?? 0);
        if (host.isLocal) bell.edgeSeen[LOCAL_EDGE_KEY] = Math.max(bell.edgeSeen[LOCAL_EDGE_KEY] ?? 0, edgeRevisions.get(LOCAL_EDGE_KEY) ?? 0);
      }
    }

    const deliverabilityCache = new Map<string, Deliverability>();
    /** Only dead-owner silent cleanup is committed before delivery; live bells stay until success. */
    const toRemove = new Set<InternalDoorbell>();
    const deliveries: Array<{ controllerAgentId: string; title: string; kind: "capacity" | "timeout"; bells: InternalDoorbell[]; hostLabels: string[] }> = [];
    const sorted = [...bells].sort((left, right) => left.seq - right.seq || left.armedAt - right.armedAt);

    // Second: 60-minute overdue handling. Archived/disappeared owners are cleaned silently; alive
    // owners get exactly one terminal notice once they are idle >= 2s. If capacity is already
    // satisfiable the normal capacity wake wins instead of a timeout withdrawal.
    for (const bell of sorted) {
      if (at - bell.armedAt < DOORBELL_TIMEOUT_MS) continue;
      const info = infoByBell.get(bell);
      if (info?.firable && info.cooldownReady) continue;
      const state = await deliverabilityOf(bell.controllerAgentId, paseo, at, deliverabilityCache);
      if (!state.alive) {
        toRemove.add(bell);
        continue;
      }
      if (!state.deliverable) continue;
      deliveries.push({ controllerAgentId: bell.controllerAgentId, title: state.title || bell.controllerTitle, kind: "timeout", bells: [bell], hostLabels: [] });
    }

    // Third: FIFO capacity wake, one freed host slot -> one wake group; same controller's other
    // simultaneously satisfied bells merge into that one wake.
    const usedHosts = new Set<string>();
    const groups = new Map<string, { controllerAgentId: string; title: string; bells: InternalDoorbell[]; hostLabels: string[] }>();
    for (const bell of sorted) {
      if (toRemove.has(bell)) continue;
      const info = infoByBell.get(bell);
      if (!info || !info.firable || !info.cooldownReady) continue;
      const existingGroup = groups.get(bell.controllerAgentId);
      if (existingGroup) {
        existingGroup.bells.push(bell);
        for (const host of info.accepted) if (!existingGroup.hostLabels.includes(host.label)) existingGroup.hostLabels.push(host.label);
        continue;
      }
      const state = await deliverabilityOf(bell.controllerAgentId, paseo, at, deliverabilityCache);
      if (!state.alive) {
        toRemove.add(bell);
        continue;
      }
      if (!state.deliverable) break; // strict FIFO: the earliest matching controller waits for its idle window
      const freeHosts = info.accepted.filter((host) => !usedHosts.has(host.serverId));
      if (freeHosts.length === 0) continue;
      usedHosts.add(freeHosts[0].serverId);
      const hostLabels: string[] = [];
      for (const host of info.accepted) if (!hostLabels.includes(host.label)) hostLabels.push(host.label);
      groups.set(bell.controllerAgentId, { controllerAgentId: bell.controllerAgentId, title: state.title || bell.controllerTitle, bells: [bell], hostLabels });
    }
    for (const group of groups.values()) {
      deliveries.push({ controllerAgentId: group.controllerAgentId, title: group.title, kind: "capacity", bells: group.bells, hostLabels: group.hostLabels });
    }
    // Dead-owner cleanup is the only pre-delivery mutation; it never sends and never touches a
    // live owner's bells. Persist it atomically before awaiting any network work.
    if (toRemove.size > 0) {
      bells = bells.filter((bell) => !toRemove.has(bell));
      for (const controllerAgentId of Array.from(deliveryBackoff.keys())) {
        if (!bells.some((bell) => bell.controllerAgentId === controllerAgentId)) resetDeliveryFailure(controllerAgentId);
      }
      for (const controllerAgentId of Array.from(deliveryFailureLog.keys()).map((key) => key.split("\u0000")[0])) {
        if (!bells.some((bell) => bell.controllerAgentId === controllerAgentId)) clearDeliveryFailureLog(controllerAgentId);
      }
      persist();
      if (bells.length === 0) clearScheduledTimer();
    }
    if (deliveries.length === 0) {
      if (!disposed && !doorbellPaused && bells.length > 0) armTimer(nextRetryDelay(beatIntervalMs));
      return;
    }

    // r2 M-02/M-03 — reliable single-flight delivery state machine:
    //   lock group -> re-check pause -> await sendWake -> ONLY on success delete that group's
    //   bells + update cooldown + persist. A paused gate leaves every not-yet-started group
    //   untouched; any failure leaves its bells armed and schedules a bounded retry.
    for (const delivery of deliveries) {
      if (disposed || doorbellPaused) break;
      const liveBells = delivery.bells.filter((planned) =>
        bells.some((bell) => bell.controllerAgentId === planned.controllerAgentId && bell.waitKey === planned.waitKey && bell.seq === planned.seq));
      if (liveBells.length === 0) continue;
      const controllerAgentId = delivery.controllerAgentId;
      const blockedFor = deliveryBlockedUntil(controllerAgentId, now());
      if (blockedFor > 0) continue;
      const groupKey = `${controllerAgentId}\u0000${delivery.kind}\u0000${liveBells.map((bell) => bell.seq).join(",")}`;
      if (inFlightGroups.has(groupKey)) continue;
      inFlightGroups.add(groupKey);
      const messageId = `cho-doorbell-${randomId()}`;
      const text = delivery.kind === "capacity" ? capacityWakeText(liveBells, delivery.hostLabels) : timeoutWakeText(liveBells[0]);
      try {
        await sendWake({
          paseo,
          controllerAgentId,
          controllerTitle: delivery.title,
          kind: delivery.kind,
          waitKeys: liveBells.map((bell) => bell.waitKey),
          hostLabels: delivery.hostLabels,
          messageId,
          text,
          activeTurnBehavior: "queue",
        });
        if (disposed) break;
        // Success commit (even if setPaused(true) arrived during the await: the already-started
        // send is complete and must be recorded exactly once; later groups remain untouched).
        const completedAt = now();
        for (const bell of liveBells) {
          lastRangAt.set(cooldownKey(bell.controllerAgentId, bell.waitKey), completedAt);
        }
        const deliveredSeqs = new Map<string, Set<number>>();
        for (const bell of liveBells) {
          const set = deliveredSeqs.get(bell.controllerAgentId) ?? new Set<number>();
          set.add(bell.seq);
          deliveredSeqs.set(bell.controllerAgentId, set);
        }
        bells = bells.filter((bell) => !(deliveredSeqs.get(bell.controllerAgentId)?.has(bell.seq) ?? false));
        resetDeliveryFailure(controllerAgentId);
        // Prune stale cooldown entries opportunistically (kept in memory only, never persisted).
        for (const [key, last] of lastRangAt) if (completedAt - last >= DOORBELL_COOLDOWN_MS * 2) lastRangAt.delete(key);
        persist();
        if (bells.length === 0) clearScheduledTimer();
      } catch (error) {
        if (disposed) break;
        if (isTerminalOwnerDeliveryError(error)) {
          // Explicit archived/missing owner: silently clean, never retry a dead recipient.
          resetDeliveryFailure(controllerAgentId);
          const before = bells.length;
          bells = bells.filter((bell) => bell.controllerAgentId !== controllerAgentId);
          const gone = ensureRuntime(controllerAgentId);
          gone.alive = false;
          gone.archived = true;
          gone.running = false;
          gone.idleSince = null;
          gone.turnKnown = true;
          if (bells.length !== before) {
            persist();
            if (bells.length === 0) clearScheduledTimer();
          }
        } else {
          // Transient failure: keep every bell of this group (no cooldown, no deletion), record a
          // sanitized diagnostic and bounded backoff. Other groups may still proceed this round.
          const failedAt = now();
          const delay = recordDeliveryFailure(controllerAgentId, failedAt);
          noteTransientDeliveryFailure(controllerAgentId, delivery.kind, failedAt, delay, error);
          if (!bells.some((bell) => bell.controllerAgentId === controllerAgentId)) resetDeliveryFailure(controllerAgentId);
        }
      } finally {
        inFlightGroups.delete(groupKey);
      }
    }
    if (disposed) return;
    if (doorbellPaused) return;
    if (bells.length === 0) {
      clearScheduledTimer();
      return;
    }
    // If any retained bell is cooling down its retry backoff, wake at the earliest due time;
    // otherwise keep the normal beat cadence for hardware debounce/edge observation.
    armTimer(nextRetryDelay(beatIntervalMs));
  }

  async function runEvaluation(mode: "beat" | "event", explicitPaseo?: PaseoApiLike | null): Promise<void> {
    if (disposed) return;
    if (runningPromise) {
      rerunRequested = true;
      return runningPromise;
    }
    const run = evaluateInternal(mode, explicitPaseo).finally(() => {
      runningPromise = null;
      if (rerunRequested && !disposed) {
        rerunRequested = false;
        void runEvaluation("event");
      }
    });
    runningPromise = run;
    return run;
  }

  /* ------------------------------------------------------------------------------------------ */
  /* Restore validation, tool-facing mutations, control RPC mutations                           */
  /* ------------------------------------------------------------------------------------------ */

  async function restore(paseo?: PaseoApiLike | null): Promise<void> {
    if (disposed) return;
    if (paseo) paseoSource.captureLongLived(paseo);
    const activePaseo = servicePaseo();
    if (!activePaseo || bells.length === 0) return;
    const owners = Array.from(new Set(bells.map((bell) => bell.controllerAgentId)));
    let changed = false;
    for (const agentId of owners) {
      const state = runtime.get(agentId);
      if (state && state.turnKnown && state.alive && !state.archived) continue;
      const info = await inspectController(activePaseo, agentId);
      if (!info) continue;
      if (info.alive === false || info.archived === true) {
        const before = bells.length;
        bells = bells.filter((bell) => bell.controllerAgentId !== agentId);
        resetDeliveryFailure(agentId);
        if (bells.length !== before) changed = true;
        const gone = ensureRuntime(agentId, info.title);
        gone.alive = false;
        gone.archived = true;
        gone.running = false;
        gone.idleSince = null;
        gone.turnKnown = true;
        continue;
      }
      const alive = ensureRuntime(agentId, info.title);
      alive.alive = true;
      alive.archived = false;
      const status = typeof info.status === "string" ? info.status.trim().toLowerCase() : "";
      if (status === "running" || status === "initializing") {
        alive.running = true;
        alive.idleSince = null;
        alive.turnKnown = true;
      } else if (status === "idle") {
        if (!alive.turnKnown || alive.idleSince === null) {
          alive.running = false;
          alive.idleSince = now();
        }
        alive.turnKnown = true;
      }
      if (alive.title.length > 0) updatePersistedTitles(agentId, alive.title);
    }
    if (changed) persist();
    if (bells.length === 0) clearScheduledTimer();
    else armTimer(beatIntervalMs);
  }

  function toolError(code: string, message: string, extra: Partial<DoorbellToolResult> = {}): DoorbellToolResult {
    return { ok: false, action: "error", code, message, activeCount: bells.length, ...extra };
  }

  function applyToolDoorbell(request: DoorbellToolRequest): DoorbellToolResult {
    if (disposed) return toolError("DISPOSED", "调度器已停用");
    invalidateViewSnapshotCache();
    if (request.paseo) paseoSource.captureLongLived(request.paseo);
    const controllerId = typeof request.controllerAgentId === "string" ? request.controllerAgentId.trim().slice(0, 200) : "";
    const wantsWait = request.waitKey !== undefined && request.waitKey !== null;
    const wantsClear = request.clearWaitKey !== undefined && request.clearWaitKey !== null;
    if ((wantsWait || wantsClear) && controllerId.length === 0) return toolError("NO_CONTROLLER", "缺少主控会话标识 controllerAgentId，无法挂铃或取消门铃");
    let changed = false;
    let clearOutcome: DoorbellToolResult | null = null;
    if (wantsClear && controllerId.length > 0) {
      const raw = typeof request.clearWaitKey === "string" ? request.clearWaitKey.trim() : "";
      if (raw.length === 0 || raw.length > DOORBELL_WAIT_KEY_MAX_CHARS || CONTROL_CHARACTERS.test(raw)) {
        return toolError("INVALID_CLEAR_KEY", "clearWaitKey 必须是非空短键（<=64 字符）或 \"*\"");
      }
      const before = bells.length;
      if (raw === "*") {
        bells = bells.filter((bell) => bell.controllerAgentId !== controllerId);
        if (bells.length !== before) changed = true;
        clearOutcome = { ok: true, action: "cleared_all", activeCount: bells.length };
      } else {
        bells = bells.filter((bell) => !(bell.controllerAgentId === controllerId && bell.waitKey === raw));
        if (bells.length !== before) changed = true;
        clearOutcome = { ok: true, action: bells.length !== before ? "cleared" : "none", waitKey: raw, activeCount: bells.length };
      }
      if (changed) noteDoorbellCleanupFor(controllerId);
      if (!wantsWait) {
        if (changed) {
          persist();
          if (bells.length === 0) clearScheduledTimer();
        }
        return clearOutcome;
      }
    }

    if (!wantsWait) {
      if (changed) {
        persist();
        if (bells.length === 0) clearScheduledTimer();
        if (controllerId.length > 0) noteDoorbellCleanupFor(controllerId);
      }
      return { ok: true, action: changed ? "cleared" : "none", activeCount: bells.length };
    }

    const waitKey = validWaitKey(request.waitKey);
    if (!waitKey) {
      if (changed) persist();
      return toolError("INVALID_WAIT_KEY", `waitKey 必须是去首尾空白后的非空短键（1–${DOORBELL_WAIT_KEY_MAX_CHARS} 字符），且不能包含控制字符`, { max: DOORBELL_WAIT_KEY_MAX_CHARS });
    }
    const weight = normalizeWeight(request.weight);
    const policy = sanitizePolicy(request.hostPolicy);
    const requireZeroDsh = request.requireZeroDsh === true;
    const runtimeTitle = runtime.get(controllerId)?.title ?? "";
    const explicitTitle = sanitizeBoundedText(request.controllerTitle, 120);
    const title = explicitTitle || runtimeTitle || bells.find((bell) => bell.controllerAgentId === controllerId && bell.controllerTitle)?.controllerTitle || "";
    const label = sanitizeBoundedText(request.waitLabel, DOORBELL_WAIT_LABEL_MAX_CHARS, waitKey) || waitKey;
    noteControllerTurnStarted(controllerId, title || null);

    if (request.hasAcceptableHosts) {
      const before = bells.length;
      bells = bells.filter((bell) => !(bell.controllerAgentId === controllerId && bell.waitKey === waitKey));
      changed = bells.length !== before || changed;
      if (changed) persist();
      if (bells.length === 0) clearScheduledTimer();
      if (changed) noteDoorbellCleanupFor(controllerId);
      return { ok: true, action: "not_needed", waitKey, label, activeCount: bells.length, ...(clearOutcome ? { previousCleared: true } as Record<string, unknown> : {}) } as DoorbellToolResult;
    }

    const existing = bells.find((bell) => bell.controllerAgentId === controllerId && bell.waitKey === waitKey);
    const at = now();
    if (existing) {
      // Refreshing re-arms this doorbell as a fresh streak: reset its delivery failure counters.
      clearDeliveryFailureLog(controllerId);
      if (!bells.some((bell) => bell.controllerAgentId === controllerId && bell !== existing)) deliveryBackoff.delete(controllerId);
      existing.label = label;
      existing.weight = weight;
      existing.hostPolicy = policy;
      existing.requireZeroDsh = requireZeroDsh;
      existing.armedAt = at;
      if (title.length > 0) existing.controllerTitle = title;
      existing.hardwareStreak = 0;
      existing.edgeReady = false;
      existing.edgeInitialized = true;
      existing.edgeSeen = snapshotEdgeRevisions();
      persist();
      armTimer(beatIntervalMs);
      return { ok: true, action: "refreshed", waitKey, label, activeCount: bells.length };
    }
    const owned = bells.filter((bell) => bell.controllerAgentId === controllerId).length;
    if (owned >= DOORBELL_MAX_PER_CONTROLLER) {
      if (changed) persist();
      return toolError("DOORBELL_LIMIT", `每个主控最多同时挂 ${DOORBELL_MAX_PER_CONTROLLER} 个不同 waitKey 的一次性门铃（当前已有 ${owned} 个）；请先清理不需要的门铃。`, {
        waitKey,
        activeCount: bells.length,
        max: DOORBELL_MAX_PER_CONTROLLER,
      });
    }
    bells.push({
      waitKey,
      controllerAgentId: controllerId,
      controllerTitle: title,
      label,
      weight,
      hostPolicy: policy,
      requireZeroDsh,
      armedAt: at,
      seq: nextSeq++,
      hardwareStreak: 0,
      edgeReady: false,
      edgeInitialized: true,
      edgeSeen: snapshotEdgeRevisions(),
    });
    persist();
    armTimer(beatIntervalMs);
    return { ok: true, action: "armed", waitKey, label, activeCount: bells.length };
  }

  function setPaused(paused: boolean): boolean {
    if (disposed) return false;
    invalidateViewSnapshotCache();
    const next = Boolean(paused);
    const changed = next !== doorbellPaused;
    doorbellPaused = next;
    if (changed) persist();
    if (next) clearScheduledTimer();
    else if (bells.length > 0 && servicePaseo()) armTimer(0);
    return changed;
  }

  function cancelDoorbell(controllerAgentId: string, waitKey: string): boolean {
    if (disposed) return false;
    invalidateViewSnapshotCache();
    const controllerId = typeof controllerAgentId === "string" ? controllerAgentId.trim() : "";
    const key = typeof waitKey === "string" ? waitKey.trim() : "";
    if (controllerId.length === 0 || key.length === 0) return false;
    const before = bells.length;
    bells = key === "*" ? bells.filter((bell) => bell.controllerAgentId !== controllerId) : bells.filter((bell) => !(bell.controllerAgentId === controllerId && bell.waitKey === key));
    const changed = bells.length !== before;
    if (changed) {
      persist();
      if (bells.length === 0) clearScheduledTimer();
      noteDoorbellCleanupFor(controllerId);
    }
    return changed;
  }

  /* ------------------------------------------------------------------------------------------ */
  /* Authoritative view                                                                           */
  /* ------------------------------------------------------------------------------------------ */

  function hostView(entry: HostLoadEntry, role: OrchestratorRole): OrchestratorHostView {
    const isController = role === "controller" && entry.isLocal === true;
    const status = deriveOrchestratorHostStatus(entry, { isController });
    const ok = entry.status === "ok";
    const facts = ok
      ? {
          cpuReady: entry.cpuReady === true,
          cpuPercent: entry.cpuReady === true && typeof entry.cpuPercent === "number" ? entry.cpuPercent : null,
          cpuAvg60s: entry.cpuReady === true && typeof entry.cpuAvg60s === "number" ? entry.cpuAvg60s : null,
          cpuCores: typeof entry.cpuCores === "number" ? entry.cpuCores : null,
          cpuUsedCores: entry.cpuReady === true && typeof entry.cpuUsedCores === "number" ? entry.cpuUsedCores : null,
          memPercent: typeof entry.memPercent === "number" ? entry.memPercent : null,
          memUsedGB: typeof entry.memUsedMB === "number" ? Math.round((entry.memUsedMB / 1024) * 100) / 100 : null,
          memTotalGB: typeof entry.memTotalMB === "number" ? Math.round((entry.memTotalMB / 1024) * 100) / 100 : null,
          availMemMB: typeof entry.availMemMB === "number" ? entry.availMemMB : null,
          runningCount: typeof entry.runningCount === "number" ? entry.runningCount : null,
          dshRunningCount: typeof entry.dshRunningCount === "number" ? entry.dshRunningCount : null,
        }
      : {
          cpuReady: false,
          cpuPercent: null,
          cpuAvg60s: null,
          cpuCores: null,
          cpuUsedCores: null,
          memPercent: null,
          memUsedGB: null,
          memTotalGB: null,
          availMemMB: null,
          runningCount: null,
          dshRunningCount: null,
        };
    return {
      serverId: entry.serverId,
      label: entry.label,
      isLocal: entry.isLocal === true,
      isController,
      online: entry.online === true,
      ...facts,
      stale: ok ? entry.factsStale === true : true,
      error: typeof entry.error === "string" && entry.error.length > 0 ? sanitizeErrorText(entry.error) : null,
      statusText: status.statusText,
      statusTone: status.statusTone,
      ...(entry.capacity ? { capacity: entry.capacity } : {}),
    };
  }

  /**
   * R202: one expensive snapshot request at a time for read-only views. A request started with
   * explicit fresh:true (or after an invalidation) supersedes any older in-flight read: the older
   * promise still resolves for its original caller. `generation` invalidates synchronously on
   * every control/tool state mutation so later reads never join a pre-mutation request.
   */
  function startViewSnapshot(activePaseo: PaseoApiLike, fresh: boolean): Promise<HostLoadSnapshot | null> {
    const generation = viewSnapshotGeneration;
    const entry = { generation, promise: Promise.resolve<HostLoadSnapshot | null>(null) };
    const tracked = (async (): Promise<HostLoadSnapshot | null> => {
      try {
        return await options.service.getSnapshot(activePaseo, { fresh, controllerAgentId: null, taskWeight: "heavy" });
      } catch (error) {
        logError(`[doorbell] 读取权威视图失败：${describeError(error)}`);
        return null;
      }
    })().then((snapshot) => {
      if (viewSnapshotInFlight === entry) viewSnapshotInFlight = null;
      return snapshot;
    });
    entry.promise = tracked;
    viewSnapshotInFlight = entry;
    return tracked;
  }

  async function viewSnapshotFor(activePaseo: PaseoApiLike, fresh: boolean): Promise<HostLoadSnapshot | null> {
    if (fresh) return await startViewSnapshot(activePaseo, true);
    if (viewSnapshotInFlight && viewSnapshotInFlight.generation === viewSnapshotGeneration) {
      return await viewSnapshotInFlight.promise;
    }
    return await startViewSnapshot(activePaseo, false);
  }

  async function buildView(paseo?: PaseoApiLike | null, viewOptions: OrchestratorViewBuildOptions = {}): Promise<OrchestratorView> {
    if (paseo) paseoSource.captureLongLived(paseo);
    const activePaseo = servicePaseo();
    const role: OrchestratorRole = options.getRole?.() === "worker" ? "worker" : "controller";
    let snapshot: HostLoadSnapshot | null = null;
    if (activePaseo) {
      try {
        await restore(activePaseo);
      } catch {
        // Restore validation is best-effort; a stale provider never blocks the view.
      }
      snapshot = await viewSnapshotFor(activePaseo, viewOptions?.fresh === true);
    }
    const entries = snapshot?.hosts ?? [];
    const hosts = entries.map((entry) => hostView(entry, role));
    const running = entries.reduce((sum, entry) => sum + (entry.status === "ok" && typeof entry.runningCount === "number" ? Math.max(0, entry.runningCount) : 0), 0);
    const ordered = [...bells].sort((left, right) => left.seq - right.seq || left.armedAt - right.armedAt);
    const labelFor = (token: string): string => {
      const match = entries.find((host) => host.serverId === token || host.label === token);
      return match ? match.label : sanitizeBoundedText(token, 80);
    };
    const doorbells: OrchestratorDoorbellView[] = ordered.map((bell) => ({
      waitKey: bell.waitKey,
      controllerAgentId: bell.controllerAgentId,
      controllerTitle: runtime.get(bell.controllerAgentId)?.title || bell.controllerTitle || bell.label || bell.controllerAgentId,
      label: bell.label,
      filterSummary: formatDoorbellFilterSummary(bell.hostPolicy, labelFor, bell.requireZeroDsh),
      armedAt: bell.armedAt,
    }));
    const at = now();
    return {
      version: 1,
      role,
      generatedAt: new Date(Number.isFinite(at) ? at : Date.now()).toISOString(),
      doorbellPaused,
      summaryLine: formatOrchestratorSummary({ paused: doorbellPaused, waiting: ordered.length, running }),
      hosts,
      doorbells,
    };
  }

  // r217: restored/doorbell-persisted bells on a 0.23.0+ host need no hook/tool/RPC to start the
  // 1s beat — server.paseo is already fixed at construction. Legacy hosts start on first capture.
  if (servicePaseo() && bells.length > 0 && !doorbellPaused && !disposed) armTimer(beatIntervalMs);

  return {
    attachPaseo(paseo) {
      if (paseo) paseoSource.captureLongLived(paseo);
      if (servicePaseo() && bells.length > 0 && !doorbellPaused && !disposed) armTimer(beatIntervalMs);
    },
    noteControllerSeen,
    noteControllerTurnStarted,
    noteControllerTurnEnded,
    noteControllerGone,
    hasDoorbellsForOwner,
    noteTargetEdge,
    observeSnapshot,
    invalidateViewCache() {
      invalidateViewSnapshotCache();
    },
    restore,
    applyToolDoorbell,
    setPaused,
    isPaused: () => doorbellPaused,
    cancelDoorbell,
    getDoorbells() {
      return [...bells].sort((left, right) => left.seq - right.seq || left.armedAt - right.armedAt).map((bell) => cloneDoorbell(bell));
    },
    async beat(paseo) {
      await runEvaluation("beat", paseo ?? null);
    },
    async evaluateNow(paseo) {
      await runEvaluation("event", paseo ?? null);
    },
    buildView,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearScheduledTimer();
      invalidateViewSnapshotCache();
      inFlightGroups.clear();
      deliveryBackoff.clear();
      deliveryFailureLog.clear();
      runtime.clear();
      lastRunningByHost.clear();
      lastProbeHosts = [];
    },
  };
}

/** Server-side control mutation + authoritative view (used by set-scheduler-control RPC). */
export async function applySchedulerControl(
  scheduler: DoorbellScheduler,
  input: SetSchedulerControlInput,
  paseo?: PaseoApiLike | null,
): Promise<OrchestratorView> {
  if (input.action === "set_paused") {
    scheduler.setPaused(input.paused === true);
  } else if (input.action === "cancel_doorbell") {
    scheduler.cancelDoorbell(input.controllerAgentId, input.waitKey);
  }
  // Control mutations return a fresh authoritative view immediately (never a pre-mutation snapshot).
  return await scheduler.buildView(paseo ?? null, { fresh: true });
}
