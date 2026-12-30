import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";
import {
  QueryDeadline,
  QueryCancelled,
  QueryDeadlineExceeded,
  firstNonBlank,
  type PaseoApiLike,
} from "./target-host-client.ts";
import { sanitizeErrorText } from "./sanitize.ts";
import { hostResourcesSnapshotSchema, type HostResourcesSnapshot } from "../shared/host-resources.ts";
import type { CapacityHostView } from "../shared/capacity-verdict.ts";
import { buildHostTelemetrySignal, getHostRoleProfile, type HostTelemetrySignal } from "./capacity-signal.ts";
import { buildCapacityHostView, toCapacityEvaluationView } from "./capacity-build.ts";
import { createHostFactsReader, type HostFactsReader } from "./host-facts-client.ts";
import {
  advanceObservationMemory,
  cloneHostObservationMemory,
  createHostObservationMemory,
  evaluateElasticSchedule,
  formatElasticScheduleLine,
  getActiveHostReservations,
  inferTaskWeightFromLabels,
  HOST_RESERVATION_TTL_MS,
  TASK_CPU_CORES_BUFFER,
  TASK_MEMORY_BUFFER_MB,
  type ElasticHostInput,
  type ElasticHostEvaluation,
  type ElasticScheduleResult,
  type HostDispatchClaimResult,
  type HostDispatchReservation,
  type HostObservationMemory,
  type ObservedSessionSummary,
  type TaskWeight,
  type TelemetryStatus,
} from "./elastic-scheduler.ts";

/**
 * R115 — 跨主机实时负载聚合核心（只读）。
 *
 * 公开契约（@getpaseo/plugin 0.22.4 / @getpaseo/client 0.22.4）：
 *  - `paseo.hosts.list()` 给出实时主机目录（self + hosts[].status/enabled）；
 *  - `paseo.hosts.client(serverId)` 取得远端 PaseoApi（用完必须 dispose 恰好一次）；
 *  - `api.agents.list({ includeBackground, page })` 返回活动会话条目 `entries[].agent`
 *    （`status: running | initializing | idle | error | closed`，`labels` 内含派单来源）。
 *
 * 设计约束：
 *  - 仅统计设置里登记的目标主机（`settings.targetHosts`），绝不写死主机名；
 *  - 离线 / 未登记 / 被禁用 / 查询失败的目标一律不进入排序、推荐与倾斜判定（绝不把不可达误报为 0 在跑）；
 *  - 目录查询与单机查询都走 `QueryDeadline` 有界超时；整次扫描另有总预算；并发有界；
 *  - 单机失败/超时只降级该主机，其它主机照常返回；所有错误与主机标签都经共享脱敏门面；
 *  - 非 fresh 读取共享短 TTL 原始扫描缓存与单飞扫描；每次调用仍按当前预留/时间重新派生容量视图
 *    （R202：只读 get-orchestrator-view 复用 4 秒原始扫描缓存，绝不复用带旧预留的派生快照）；
 *    显式 fresh（工具/控制）绕过缓存拿实时数据；
 *  - 缓存保存的是与主控无关的原始事实（在跑会话的 parent 标签），`controllerRunningCount`
 *    每次按调用主控 id 现算，避免多主控串数。
 */

export type HostLoadStatus = "ok" | "offline" | "error";
export type ImbalanceKind = "idle_vs_busy" | "load_spread" | null;

export interface HostLoadEntry {
  label: string;
  serverId: string;
  /** R151: true when this registered target is the controller's own host (pure local facts read). */
  isLocal: boolean;
  /** Directory says enabled+online (self target is always online). */
  online: boolean;
  /** The host answered the live session query inside the budget. */
  reachable: boolean;
  status: HostLoadStatus;
  /** running + initializing; null when not measured (offline/error) — never 0 by default. */
  runningCount: number | null;
  idleCount: number | null;
  /** Every running/initializing session on the host (alias of runningCount, explicit for tool readers). */
  totalRunningCount: number | null;
  /** Running/initializing sessions whose `paseo.parent-agent-id` equals the calling controller id. */
  controllerRunningCount: number | null;
  /** R151: running/initializing dsh-managed sessions from the pure facts layer. */
  dshRunningCount: number | null;
  /** True when pagination was truncated or malformed: the numeric counts are incomplete lower bounds. */
  truncated?: boolean;
  error?: string;
  /** R123: effective closed-loop elastic state of this host for the requested task hint. */
  elasticState: string;
  /** R123: "valid" (fresh signal), "stale" (expired) or "unavailable" (missing/invalid). */
  telemetryStatus: TelemetryStatus;
  /** R123 target hardware/capacity fields; undefined when no valid signal could be read (never null holes). */
  cpuCores?: number;
  cpuAvg60s?: number;
  availMemMB?: number;
  memHeadroomMB?: number;
  netFreeCores?: number;
  /** R123: one-line Chinese explanation for this host. */
  reason: string;
  elasticStateDetail?: string;
  baseReserveMB?: number;
  runningBufferMB?: number;
  pendingBufferMB?: number;
  pendingTaskBufferMB?: number;
  requiredMemMB?: number;
  /** R178 Part 3 projected virtual ledger, alert gate and short-window facts (pure engine output). */
  cpuShortRatio?: number;
  virtualMemMB?: number;
  virtualCores?: number;
  projectedMemAvailMB?: number;
  projectedCpu60s?: number;
  projectedCpuPeak?: number;
  inAlertZone?: boolean;
  needCooldown?: boolean;
  netFreeMemGB?: number;
  elasticScore?: number;
  admitted?: boolean;
  taskWeight?: TaskWeight;
  /** R151 physical fields mirrored from the pure in-memory facts snapshot for the view builder. */
  cpuReady?: boolean;
  cpuPercent?: number | null;
  cpuUsedCores?: number | null;
  memTotalMB?: number;
  memUsedMB?: number;
  memPercent?: number;
  /** True when the latest facts read failed and the host is inside its error backoff window. */
  backoff?: boolean;
  /** True when the facts snapshot could not be trusted as fresh. */
  factsStale?: boolean;
  /** R188: same-source capacity verdict + metrics + raw three-weight evaluations. */
  capacity?: CapacityHostView;
}

export interface RecommendedTarget {
  label: string;
  serverId: string;
  runningCount: number;
}

export interface HostLoadSnapshot {
  generatedAt: string;
  source: "live" | "cache";
  onlineRegisteredCount: number;
  reachableRegisteredCount: number;
  hosts: HostLoadEntry[];
  /** Number of reachable online hosts whose counts are complete (status ok and not truncated). */
  completeRegisteredCount: number;
  /** R123 r2 M-01: admitted hosts in new-engine recommendedOrder order (legacy shape). */
  recommendedTargets: RecommendedTarget[];
  /** Pure session-count observation: reachable complete hosts with runningCount === 0 (may be non-admissible, e.g. full). */
  idleTargets: RecommendedTarget[];
  /** R123 r2 M-01: admitted hosts in new-engine recommendedOrder order (legacy shape). */
  lowLoadTargets: RecommendedTarget[];
  /** R123 r2 M-01: admitted hosts in new-engine recommendedOrder order (legacy shape). */
  canAcceptTargets: RecommendedTarget[];
  /** Derived only from admitted hosts: relative running-count slack among >=2 admitted hosts. */
  hasSlack: boolean;
  /** maxRunningCount - minRunningCount among admitted hosts (0 when fewer than 2 admitted). */
  loadGap: number;
  /**
   * Stable signature of this controller's own running sub-sessions (serverId:agentId sorted).
   * Used by the reminder state machine to detect "reminder-woken turn ended empty" without being
   * fooled by other controllers changing total host counts.
   */
  controllerRunningSignature: string;
  /**
   * R124: per-controller own running sub-session signatures (serverId:agentId sorted, joined by |)
   * for every parent id observed in this scan. Lets the local wake planner compare each managed
   * controller's own children without extra RPCs/scans.
   */
  controllerSignatures: Record<string, string>;
  imbalanced: boolean;
  imbalanceKind: ImbalanceKind;
  warnings: string[];
  error?: string;
  /** R123: hosts ranked by the deterministic double-loop elastic scheduler (admitted only). */
  recommendedOrder: ElasticHostEvaluation[];
  /** Alias of recommendedOrder for callers that read a dispatch order. */
  dispatchOrder: ElasticHostEvaluation[];
  /** R123: human-readable one-line elastic summary (legacy formatHostLoadLine remains unchanged). */
  elasticSummary: string;
  /** R123: full pure scheduler result backing the fields above. */
  elasticSchedule: ElasticScheduleResult;
  /** R123 r2 M-03: present only when list_host_load was asked to claim a dispatch slot. */
  claim?: HostDispatchClaimResult;
}

export interface HostLoadServiceOptions {
  /** Ready saved settings only; `null` while loading/invalid. */
  getSettings: () => CrossHostOrchestratorSettingsValues | null;
  now?: () => number;
  /** Optional monotonic clock (ms, e.g. performance.now). Defaults to performance.now() only when `now` is not overridden. */
  monotonicNow?: () => number;
  /** Short raw-scan dedupe cache for non-fresh reads (default 4s; tool explicit queries pass fresh:true). */
  cacheTtlMs?: number;
  perHostTimeoutMs?: number;
  directoryTimeoutMs?: number;
  overallTimeoutMs?: number;
  maxConcurrency?: number;
  pageLimit?: number;
  maxPages?: number;
  /**
   * R151: the ONLY physical facts source. Local host is read directly from hostResourcesService;
   * remote hosts are read through the bounded get-host-resources plugin RPC. Injectable for tests.
   */
  readHostFacts?: (input: { serverId: string; api: PaseoApiLike; isSelf: boolean; label: string; timeoutMs: number; signal: AbortSignal }) => Promise<HostResourcesSnapshot | unknown>;
  /**
   * R151 r2 M-01: real DaemonClient-backed facts reader used when no explicit readHostFacts
   * callback is injected. Production wires the same reader for remote hosts.
   */
  hostFactsReader?: Pick<HostFactsReader, "read">;
  /** Bounded per-host error backoff for the facts RPC (defaults to 5s/15s/30s/60s). */
  factsBackoffScheduleMs?: readonly number[];
  /** R123 r2: local reservation TTL (defaults to 20s = HOST_RESERVATION_TTL_MS; tests may shorten). */
  reservationTtlMs?: number;
  /** R188: orchestration role of this installation; decides whether the local row is 主控机. */
  getRole?: () => "controller" | "worker" | string | null | undefined;
}

export interface HostLoadSnapshotOptions {
  controllerAgentId?: string | null;
  /** Explicit tool queries bypass the warm cache (still single-flight with an in-flight live scan). */
  fresh?: boolean;
  signal?: AbortSignal;
  /** R123 pending task weight hint; defaults to "heavy". */
  taskWeight?: TaskWeight;
  /** R123 when true only the preferred host may be recommended. */
  requireLocal?: boolean;
  /** R123 overrides settings.preferredTargetHost for this read. */
  preferredServerId?: string;
  /** R151 top-level unified filters (also used by claim and the doorbell binding). */
  hostPolicy?: { include?: readonly string[]; exclude?: readonly string[] } | null;
  requireZeroDsh?: boolean;
}

export interface HostLoadService {
  getSnapshot(paseo: PaseoApiLike, options?: HostLoadSnapshotOptions): Promise<HostLoadSnapshot>;
  /** Drop the warm cache (settings changed / plugin dispose). */
  invalidate(): void;
  /** Abort any in-flight shared scan (plugin dispose) and drop the warm cache. */
  dispose(): void;
  /**
   * R123 r2 M-03: synchronous atomic claim. Re-evaluates the host with the latest observation
   * plus all local reservations, then records a 20s pending reservation on success. Accepts a
   * serverId (uses the latest scan facts) or a full ElasticHostInput. Never awaits inside.
   */
  tryClaimDispatch(host: string | ElasticHostInput | ElasticHostEvaluation, taskWeight?: TaskWeight): HostDispatchClaimResult;
  /** Active local reservations after pure TTL-expiry/observed-conversion filtering. */
  getActiveReservations(): HostDispatchReservation[];
  /** Read-only copy of the bounded local first-observed/stable/slow-start memory (diagnostics/tests). */
  getObservationMemory(): HostObservationMemory;
}

/** R202: short raw-facts cache for read-only views; derived reservations/capacity stay per-call fresh. */
export const DEFAULT_HOST_LOAD_CACHE_TTL_MS = 4_000;
export const DEFAULT_HOST_LOAD_PER_HOST_TIMEOUT_MS = 4500;
export const DEFAULT_HOST_LOAD_DIRECTORY_TIMEOUT_MS = 1500;
export const DEFAULT_HOST_LOAD_OVERALL_TIMEOUT_MS = 9000;
export const DEFAULT_HOST_LOAD_MAX_CONCURRENCY = 4;
/** R151: bounded error backoff for a remote facts RPC failure; success resets the streak. */
export const DEFAULT_HOST_FACTS_BACKOFF_MS: readonly number[] = Object.freeze([5_000, 15_000, 30_000, 60_000]);
const FACTS_SIGNAL_TTL_MS = 30_000;
const DEFAULT_PAGE_LIMIT = 200;
const DEFAULT_MAX_PAGES = 10;

const PARENT_AGENT_LABEL = "paseo.parent-agent-id";

interface RunningAgentFact {
  id: string;
  parentAgentId: string | null;
  weight: TaskWeight;
  /** Provider is dsh-managed (diagnostic weight only; missing R151 counters are never inferred). */
  dsh: boolean;
}

/** Public Paseo AgentSnapshot fields retained from one observed session (no private/internal fields). */
interface ObservedSessionFact extends ObservedSessionSummary {
  id: string;
  status: string;
  weight: TaskWeight;
}

type RawHostResult =
  | {
      label: string;
      serverId: string;
      online: boolean;
      status: "ok";
      runningAgents: RunningAgentFact[];
      observedSessions: ObservedSessionFact[];
      idleCount: number;
      truncated: boolean;
      isLocal: boolean;
      facts: HostResourcesSnapshot | null;
      factsStale: boolean;
      runningFromFacts: number | null;
      dshRunningCount: number | null;
    }
  | {
      label: string;
      serverId: string;
      online: boolean;
      status: "offline" | "error";
      error?: string;
      isLocal: boolean;
      /** True when the failure is the facts RPC and the host is now inside its backoff window. */
      backoff?: boolean;
      stale?: boolean;
    };

interface RawScan {
  hosts: RawHostResult[];
  warnings: string[];
  error?: string;
}

interface InflightScan {
  key: string;
  epoch: number;
  /** Rework #1 S5: monotonic scan order; only the newest started scan may publish shared state. */
  scanSeq: number;
  promise: Promise<RawScan>;
  controller: AbortController;
  subscribers: number;
}

function sanitizeLabel(rawLabel: string, serverId: string): string {
  const value = firstNonBlank(rawLabel, serverId).trim();
  const safe = sanitizeErrorText(value);
  return safe.length > 0 ? safe : sanitizeErrorText(serverId);
}

function createTimeoutError(timeoutMs: number): Error {
  return new Error(`查询超时（${timeoutMs} 毫秒）`);
}

async function raceWithDeadline<T>(deadline: QueryDeadline, factory: () => Promise<T> | T): Promise<T> {
  return deadline.race(Promise.resolve().then(factory));
}

interface MeasuredAgents {
  runningAgents: RunningAgentFact[];
  observedSessions: ObservedSessionFact[];
  idleCount: number;
  truncated: boolean;
  truncationReason: "page_cap" | "missing_cursor" | "cursor_loop" | null;
  facts?: HostResourcesSnapshot;
}

/** Internal marker: the agents scan succeeded but the physical facts RPC failed/invalidated. */
class HostFactsReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostFactsReadError";
  }
}

/** R250: prefer cancellation, then the facts failure (it owns backoff accounting), then agents. */
function throwConcurrentMeasurementFailure(
  agents: PromiseSettledResult<MeasuredAgents>,
  facts: PromiseSettledResult<HostResourcesSnapshot>,
): never {
  const reasons: unknown[] = [];
  if (agents.status === "rejected") reasons.push(agents.reason);
  if (facts.status === "rejected") reasons.push(facts.reason);
  for (const reason of reasons) {
    if (reason instanceof QueryCancelled) throw reason;
  }
  if (facts.status === "rejected" && facts.reason instanceof HostFactsReadError) throw facts.reason;
  if (agents.status === "rejected") throw agents.reason;
  if (facts.status === "rejected") throw facts.reason;
  throw new Error("并发采集失败但未记录原因");
}

type FactsReader = (input: { serverId: string; api: PaseoApiLike; isSelf: boolean; label: string; timeoutMs: number; signal: AbortSignal }) => Promise<HostResourcesSnapshot | unknown>;

/** R250-R2 M-4: facts-owned backoff accounting, independent from the agents listing outcome. */
interface FactsBackoffSink {
  recordFailure(serverId: string): void;
  recordSuccess(serverId: string): void;
}

/** Bound how long a timed-out/cancelled call may take to finish cooperative transport cleanup. */
const READER_CANCEL_SETTLE_GRACE_MS = 250;

async function settleReaderCleanup(task: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      task.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, READER_CANCEL_SETTLE_GRACE_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readValidatedFacts(
  reader: FactsReader,
  deadline: QueryDeadline,
  input: { serverId: string; api: PaseoApiLike; isSelf: boolean; label: string },
): Promise<HostResourcesSnapshot> {
  let raw: unknown;
  // r3 F-02: propagate the remaining per-host budget and cooperative cancellation into the
  // real reader. Its exclusive routed client/route must be closed even if the SDK's own RPC
  // timeout is much longer (60s). The outer deadline remains the hard upper bound.
  const task = Promise.resolve().then(() =>
    reader({ ...input, timeoutMs: Math.max(1, deadline.remainingMs()), signal: deadline.signal }),
  );
  task.catch(() => undefined);
  try {
    raw = await deadline.race(task);
  } catch (error) {
    if (error instanceof QueryDeadlineExceeded || error instanceof QueryCancelled) {
      // The abort signal has already fired synchronously. Give a cooperative reader a short,
      // bounded window to complete its route/socket teardown before the per-host result returns.
      await settleReaderCleanup(task);
    }
    if (error instanceof QueryCancelled) throw error;
    if (error instanceof QueryDeadlineExceeded) throw new HostFactsReadError(createTimeoutError(deadline.timeoutMs).message);
    throw new HostFactsReadError(sanitizeErrorText(error));
  }
  const parsed = hostResourcesSnapshotSchema.safeParse(raw);
  if (!parsed.success) throw new HostFactsReadError("主机资源事实响应无效");
  if (parsed.data.serverId !== input.serverId) throw new HostFactsReadError("主机资源事实身份不匹配");
  return parsed.data;
}

/**
 * r3 F-03: explicit, user-readable reason why a facts snapshot cannot authorize admission.
 * Legacy plugins predating R151 omit cpuAvg60s/runningCount/dshRunningCount; those absences are
 * hard "unreported/old plugin" conditions, never zeros and never short-window CPU fallbacks.
 */
export function hostFactsTelemetryIssue(facts: HostResourcesSnapshot): string | null {
  if (facts.cpuReady !== true) return "CPU 指标尚未就绪（不可承接）";
  const avg = facts.cpuAvg60s;
  if (avg === undefined || avg === null) return "目标主机未上报 60 秒 CPU 均线（插件尚未升级，不可承接）";
  if (typeof avg !== "number" || !Number.isFinite(avg) || avg < 0 || avg > 1) return "目标主机上报的 60 秒 CPU 均线无效（不可承接）";
  if (typeof facts.runningCount !== "number" || !Number.isFinite(facts.runningCount) || facts.runningCount < 0) return "目标主机未上报运行会话计数（插件尚未升级，不可承接）";
  if (typeof facts.dshRunningCount !== "number" || !Number.isFinite(facts.dshRunningCount) || facts.dshRunningCount < 0) return "目标主机未上报 DSH 运行计数（插件尚未升级，不可承接）";
  return null;
}

/**
 * R151/R178 Part 3: project the pure in-memory physical facts into the scheduler's validated
 * capacity document. This layer carries ONLY objective facts (60s mean, 5s short ratio, usage,
 * role); it never pre-judges cruise/full. evaluateHost is the single judge. Missing CPU/warm-up
 * yields null (never a fabricated zero), and the caller keeps the host non-admissible.
 */
export function capacitySignalFromFacts(facts: HostResourcesSnapshot, serverId: string): HostTelemetrySignal | null {
  if (facts.cpuReady !== true) return null;
  // r3 F-03: ONLY the explicit 60s sliding average from the R151 pure facts layer is admissible.
  // A missing/null/non-finite average means the target is an older plugin (or still warming up);
  // never masquerade the short-window cpuUsageRatio as the long-window admission signal.
  const avg = facts.cpuAvg60s;
  if (typeof avg !== "number" || !Number.isFinite(avg) || avg < 0 || avg > 1) return null;
  // R178: facts publish the local hostRole additively; legacy snapshots without it fall back to interactive.
  const role = getHostRoleProfile(facts.hostRole).role;
  // R196: keep full raw 60s precision and forward totalMemMB so evaluateHost and display agree identically.
  const state: "open" | "paused" = facts.capacityState === "paused" ? "paused" : "open";
  try {
    return buildHostTelemetrySignal({
      serverId,
      state,
      role,
      cpuCores: facts.cpuCores,
      cpuAvg60s: avg,
      ...(typeof facts.cpuUsageRatio === "number" && Number.isFinite(facts.cpuUsageRatio) ? { cpuShortRatio: facts.cpuUsageRatio } : {}),
      availMemMB: facts.availMemMB,
      ...(typeof facts.totalMemMB === "number" && Number.isFinite(facts.totalMemMB) && facts.totalMemMB > 0
        ? { totalMemMB: facts.totalMemMB }
        : {}),
      sampledAt: facts.sampledAt,
      ttlMs: FACTS_SIGNAL_TTL_MS,
    });
  } catch {
    return null;
  }
}

async function measureAgents(api: PaseoApiLike, deadline: QueryDeadline, pageLimit: number, maxPages: number): Promise<MeasuredAgents> {
  const runningAgents: RunningAgentFact[] = [];
  const observedSessions: ObservedSessionFact[] = [];
  let idleCount = 0;
  let truncated = false;
  let truncationReason: MeasuredAgents["truncationReason"] = null;
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const requestCursor = cursor;
    const result = await raceWithDeadline(deadline, () =>
      api.agents.list({
        includeBackground: true,
        page: { limit: pageLimit, ...(requestCursor ? { cursor: requestCursor } : {}) },
      }),
    );
    const entries = Array.isArray(result?.entries) ? result.entries : [];
    for (const entry of entries) {
      const agent = entry?.agent;
      if (!agent) continue;
      const status = typeof agent.status === "string" ? agent.status : "";
      const observedId = typeof agent.id === "string" && agent.id.length > 0 ? agent.id : `anonymous-${observedSessions.length}`;
      const weight = inferTaskWeightFromLabels(agent.labels as Readonly<Record<string, unknown>> | null | undefined);
      // Snapshot the PUBLIC summary fields needed for observation-derived pacing/feedback.
      // Only `createdAt`/`updatedAt`/`status`/optional `lastError` are retained; nothing private.
      observedSessions.push({
        id: observedId,
        status,
        weight,
        ...(typeof agent.createdAt === "string" || (typeof agent.createdAt === "number" && Number.isFinite(agent.createdAt)) ? { createdAt: agent.createdAt } : {}),
        ...(typeof agent.updatedAt === "string" || (typeof agent.updatedAt === "number" && Number.isFinite(agent.updatedAt)) ? { updatedAt: agent.updatedAt } : {}),
        ...(typeof agent.lastError === "string" ? { lastError: agent.lastError } : {}),
      });
      if (status === "running" || status === "initializing") {
        const rawParent = agent.labels?.[PARENT_AGENT_LABEL];
        const parent = typeof rawParent === "string" && rawParent.trim().length > 0 ? rawParent.trim() : null;
        const providerRaw = (agent as { provider?: unknown }).provider;
        const provider = typeof providerRaw === "string" ? providerRaw.trim().toLowerCase() : "";
        runningAgents.push({ id: observedId, parentAgentId: parent, weight, dsh: provider === "dsh-managed" || provider.startsWith("dsh-managed/") });
      } else if (status === "idle") {
        idleCount += 1;
      }
    }
    const pageInfo = result?.pageInfo;
    const hasMore = pageInfo?.hasMore === true;
    const next = typeof pageInfo?.nextCursor === "string" && pageInfo.nextCursor.length > 0 ? pageInfo.nextCursor : null;
    if (!hasMore) break;
    if (!next) {
      truncated = true;
      truncationReason = "missing_cursor";
      break;
    }
    if (seenCursors.has(next)) {
      truncated = true;
      truncationReason = "cursor_loop";
      break;
    }
    if (page === maxPages - 1) {
      truncated = true;
      truncationReason = "page_cap";
      break;
    }
    seenCursors.add(next);
    cursor = next;
  }
  return { runningAgents, observedSessions, idleCount, truncated, truncationReason };
}

async function measureSelf(
  paseo: PaseoApiLike,
  serverId: string,
  label: string,
  budgetMs: number,
  pageLimit: number,
  maxPages: number,
  readFacts: FactsReader,
  signal?: AbortSignal,
  factsBackoff?: FactsBackoffSink,
): Promise<MeasuredAgents> {
  const deadline = new QueryDeadline(Math.max(1, budgetMs), signal);
  try {
    // R250: the agents listing and physical facts RPC share the same deadline and run in
    // parallel, so a slow agents page never consumes the facts budget (and vice versa).
    const agentsTask = measureAgents(paseo, deadline, pageLimit, maxPages);
    const factsTask = readValidatedFacts(readFacts, deadline, { serverId, api: paseo, isSelf: true, label });
    const [agentsResult, factsResult] = await Promise.allSettled([agentsTask, factsTask]);
    // R250-R2 M-4: a valid facts snapshot is a facts-layer success even if the independent agents
    // listing fails; clear the backoff ladder immediately and never record a facts failure for it.
    if (factsResult.status === "fulfilled") factsBackoff?.recordSuccess(serverId);
    if (signal?.aborted) throw new QueryCancelled();
    if (agentsResult.status === "rejected" || factsResult.status === "rejected") {
      throwConcurrentMeasurementFailure(agentsResult, factsResult);
    }
    const measured = agentsResult.value;
    measured.facts = factsResult.value;
    return measured;
  } finally {
    deadline.dispose();
  }
}

async function measureRemote(
  paseo: PaseoApiLike,
  serverId: string,
  budgetMs: number,
  pageLimit: number,
  maxPages: number,
  readFacts: FactsReader,
  selfServerId: string,
  label: string,
  signal?: AbortSignal,
  factsBackoff?: FactsBackoffSink,
): Promise<MeasuredAgents> {
  const timeoutMs = Math.max(1, budgetMs);
  if (signal?.aborted) throw new QueryCancelled();
  const deadline = new QueryDeadline(timeoutMs, signal);
  const pendingClient = Promise.resolve().then(() => paseo.hosts.client(serverId));
  let client: PaseoApiLike | null = null;
  let released = false;
  const release = async (target: PaseoApiLike | null) => {
    if (!target || released) return;
    released = true;
    try {
      await target.dispose();
    } catch {
      // Exactly-once best-effort release; a dispose failure must not mask the measurement.
    }
  };
  try {
    try {
      client = await deadline.race(pendingClient);
    } catch (error) {
      if (error instanceof QueryDeadlineExceeded || error instanceof QueryCancelled) {
        // The client may still arrive later: release it on arrival, never leave it dangling.
        void pendingClient.then((late) => release(late), () => {});
        if (error instanceof QueryCancelled) throw error;
        // R250-R2 M-4: overall timeout before any facts could be read is a facts-layer failure.
        factsBackoff?.recordFailure(serverId);
        throw createTimeoutError(timeoutMs);
      }
      if (error instanceof QueryCancelled) throw error;
      // Connection failure before the facts RPC could start arms the facts backoff ladder.
      factsBackoff?.recordFailure(serverId);
      throw error;
    }
    // R250: run both independent RPC families concurrently inside the one per-host deadline.
    // Promise.allSettled handles a rejection from either branch, and the finally block below
    // still disposes the remote client exactly once on every success/failure/cancellation path.
    const agentsTask = measureAgents(client, deadline, pageLimit, maxPages);
    const factsTask = readValidatedFacts(readFacts, deadline, { serverId, api: client, isSelf: serverId === selfServerId, label });
    const [agentsResult, factsResult] = await Promise.allSettled([agentsTask, factsTask]);
    // R250-R2 M-4: clear any stale facts failure streak as soon as the facts branch succeeds,
    // even when the concurrent agents listing fails and the host result stays an error.
    if (factsResult.status === "fulfilled") factsBackoff?.recordSuccess(serverId);
    if (signal?.aborted) throw new QueryCancelled();
    if (agentsResult.status === "rejected" || factsResult.status === "rejected") {
      throwConcurrentMeasurementFailure(agentsResult, factsResult);
    }
    const measured = agentsResult.value;
    measured.facts = factsResult.value;
    return measured;
  } finally {
    deadline.dispose();
    if (client) await release(client);
  }
}

function hostDirectoryTimeoutError(timeoutMs: number): Error {
  return new Error(`读取主机目录超时（${timeoutMs} 毫秒）`);
}

/**
 * Bounded live scan of every registered target. Offline targets never consume a connection;
 * online targets run through a fixed-size worker pool with one deadline per host and an overall
 * wall-clock budget for the whole scan.
 */
async function scanRegisteredTargets(
  paseo: PaseoApiLike,
  targets: CrossHostOrchestratorSettingsValues["targetHosts"],
  config: {
    perHostTimeoutMs: number;
    directoryTimeoutMs: number;
    overallTimeoutMs: number;
    maxConcurrency: number;
    pageLimit: number;
    maxPages: number;
    readFacts: FactsReader;
    factsBackoff: {
      isBlocked(serverId: string): boolean;
      recordFailure(serverId: string): void;
      recordSuccess(serverId: string): void;
    };
  },
  signal?: AbortSignal,
): Promise<RawScan> {
  if (signal?.aborted) throw new QueryCancelled();
  if (targets.length === 0) {
    return { hosts: [], warnings: [] };
  }
  const scanStart = Date.now();
  const overallDeadlineAt = scanStart + Math.max(1, config.overallTimeoutMs);
  const directoryBudget = Math.max(1, Math.min(config.directoryTimeoutMs, overallDeadlineAt - Date.now()));
  const directoryDeadline = new QueryDeadline(directoryBudget, signal);
  let directory: Awaited<ReturnType<PaseoApiLike["hosts"]["list"]>>;
  try {
    directory = await raceWithDeadline(directoryDeadline, () => paseo.hosts.list());
  } catch (error) {
    if (error instanceof QueryCancelled) {
      throw new QueryCancelled();
    }
    const detail = error instanceof QueryDeadlineExceeded ? createTimeoutError(directoryBudget).message : sanitizeErrorText(error);
    return { hosts: [], warnings: [], error: `读取主机目录失败：${detail}` };
  } finally {
    directoryDeadline.dispose();
  }

  const selfServerId = directory.self?.serverId ?? "";
  const onlineById = new Map<string, { online: boolean }>();
  for (const item of directory.hosts ?? []) {
    if (typeof item?.serverId !== "string" || item.serverId.length === 0) continue;
    onlineById.set(item.serverId, { online: item.enabled === true && item.status === "online" });
  }

  const results: Array<RawHostResult | undefined> = new Array(targets.length);
  const pending: number[] = [];
  for (let index = 0; index < targets.length; index++) {
    const target = targets[index];
    const serverId = target.serverId;
    const label = sanitizeLabel(target.label, serverId);
    const isSelf = serverId === selfServerId;
    const online = isSelf ? true : (onlineById.get(serverId)?.online ?? false);
    if (!online) {
      results[index] = { label, serverId, online: false, status: "offline", isLocal: isSelf };
    } else {
      pending.push(index);
    }
  }

  const warnings: string[] = [];
  let next = 0;
  const worker = async () => {
    for (;;) {
      if (signal?.aborted) return;
      const slot = next++;
      if (slot >= pending.length) return;
      const index = pending[slot];
      const target = targets[index];
      const serverId = target.serverId;
      const label = results[index]?.label ?? sanitizeLabel(target.label, serverId);
      const isSelf = serverId === selfServerId;
      if (config.factsBackoff.isBlocked(serverId)) {
        results[index] = { label, serverId, online: true, status: "error", error: "主机资源事实读取退避中", isLocal: isSelf, backoff: true, stale: true };
        continue;
      }
      const remaining = overallDeadlineAt - Date.now();
      if (remaining <= 0) {
        results[index] = { label, serverId, online: true, status: "error", error: "总查询预算已用完（毫秒预算内未轮到该主机）", isLocal: isSelf };
        continue;
      }
      const budget = Math.max(1, Math.min(config.perHostTimeoutMs, remaining));
      try {
        const measured = isSelf
          ? await measureSelf(paseo, serverId, label, budget, config.pageLimit, config.maxPages, config.readFacts, signal, config.factsBackoff)
          : await measureRemote(paseo, serverId, budget, config.pageLimit, config.maxPages, config.readFacts, selfServerId, label, signal, config.factsBackoff);
        if (measured.truncated) {
          const reason =
            measured.truncationReason === "missing_cursor"
              ? "分页信息异常（hasMore=true 但缺少 nextCursor）"
              : measured.truncationReason === "cursor_loop"
                ? "分页游标回环"
                : "超过分页上限";
          warnings.push(`主机 "${label}" 的会话列表${reason}，计数不完整，已排除出推荐与可承接判定。`);
        }
        const facts = measured.facts as HostResourcesSnapshot;
        config.factsBackoff.recordSuccess(serverId);
        const runningFromFacts = typeof facts.runningCount === "number" && Number.isFinite(facts.runningCount) && facts.runningCount >= 0 ? facts.runningCount : null;
        const dshFromFacts = typeof facts.dshRunningCount === "number" && Number.isFinite(facts.dshRunningCount) && facts.dshRunningCount >= 0 ? facts.dshRunningCount : null;
        results[index] = {
          label,
          serverId,
          online: true,
          status: "ok",
          runningAgents: measured.runningAgents,
          observedSessions: measured.observedSessions,
          idleCount: measured.idleCount,
          truncated: measured.truncated,
          isLocal: isSelf,
          facts,
          factsStale: runningFromFacts === null || dshFromFacts === null,
          runningFromFacts,
          // r3 F-03: a legacy snapshot lacking the R151 DSH counter is unreported (null), never
          // synthesized as zero or from a different carrier; requireZeroDsh must reject it.
          dshRunningCount: dshFromFacts,
        };
      } catch (error) {
        if (error instanceof QueryCancelled) {
          if (signal?.aborted) return;
          results[index] = { label, serverId, online: true, status: "error", error: "查询已取消", isLocal: isSelf };
          continue;
        }
        if (error instanceof HostFactsReadError) {
          config.factsBackoff.recordFailure(serverId);
          results[index] = { label, serverId, online: true, status: "error", error: sanitizeErrorText(`主机资源事实读取失败：${error.message}`), isLocal: isSelf, backoff: true, stale: true };
          continue;
        }
        const message =
          error instanceof QueryDeadlineExceeded
            ? createTimeoutError(budget).message
            : sanitizeErrorText(error);
        results[index] = { label, serverId, online: true, status: "error", error: message, isLocal: isSelf };
      }
    }
  };
  const workerCount = Math.max(1, Math.min(config.maxConcurrency, pending.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  // Defensive fail-closed: an aborted scan must never be returned (even as an error snapshot) to
  // deriveHostLoadSnapshot. Its caller already received QueryCancelled; the shared tracker rejects.
  if (signal?.aborted) throw new QueryCancelled();
  // Array.from visits every index (unlike sparse Array.prototype.map), so the normal result is
  // always a dense RawHostResult[] with no holes that could surface as null in the public snapshot.
  return {
    hosts: Array.from(
      { length: targets.length },
      (_, index): RawHostResult =>
        results[index] ?? {
          label: sanitizeLabel(targets[index].label, targets[index].serverId),
          serverId: targets[index].serverId,
          online: false,
          status: "offline",
          isLocal: targets[index].serverId === selfServerId,
        },
    ),
    warnings,
  };
}

function settingsKey(targets: CrossHostOrchestratorSettingsValues["targetHosts"]): string {
  return targets.map((target) => `${target.serverId}\u0000${target.label}`).join("\u0001");
}

/** R151: normalize a top-level hostPolicy (trimmed, deduplicated, blanks dropped). */
export function normalizeHostPolicy(policy: { include?: readonly string[]; exclude?: readonly string[] } | null | undefined): { include: string[]; exclude: string[] } {
  const clean = (values: readonly string[] | undefined): string[] => {
    const out: string[] = [];
    for (const value of Array.isArray(values) ? values : []) {
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed);
    }
    return out;
  };
  return { include: clean(policy?.include), exclude: clean(policy?.exclude) };
}

/** R151: a host matches by serverId OR its registered label; exclude always wins over include. */
export function hostMatchesPolicy(host: { serverId: string; label: string }, policy: { include?: readonly string[]; exclude?: readonly string[] } | null | undefined): boolean {
  const normalized = normalizeHostPolicy(policy);
  const names = [host.serverId, host.label];
  if (normalized.include.length > 0 && !normalized.include.some((token) => names.includes(token))) return false;
  if (normalized.exclude.length > 0 && normalized.exclude.some((token) => names.includes(token))) return false;
  return true;
}

function filterRawScan(raw: RawScan, policy: { include?: readonly string[]; exclude?: readonly string[] } | null | undefined): RawScan {
  const normalized = normalizeHostPolicy(policy);
  if (normalized.include.length === 0 && normalized.exclude.length === 0) return raw;
  return { ...raw, hosts: raw.hosts.filter((host) => hostMatchesPolicy(host, normalized)) };
}

export interface HostLoadDerivationMeta {
  generatedAt: string;
  source: "live" | "cache";
  nowMs?: number;
  monotonicNow?: number;
  preferredServerId?: string;
  taskWeight?: TaskWeight;
  requireLocal?: boolean;
  /** Local pending reservations only; observation-derived pacing/backoff comes from sessions. */
  reservations?: readonly HostDispatchReservation[] | null;
  /** Explicit bounded local observation memory (r3 R2-01/S2-01); pure input, never mutated here. */
  observationMemory?: HostObservationMemory | null;
  /** R151 top-level zero-DSH gate applied inside the pure scheduler. */
  requireZeroDsh?: boolean;
  /** R188: when true this installation is the controller and its local row is the 主控机 row. */
  isControllerLocal?: boolean;
}

/** Map raw controller-independent scan facts to the pure scheduler input (public fields only). */
export function toElasticHostInputs(raw: RawScan): ElasticHostInput[] {
  return raw.hosts.map((entry) => {
    const issue = entry.status === "ok" && entry.facts ? hostFactsTelemetryIssue(entry.facts) : null;
    return {
      serverId: entry.serverId,
      label: entry.label,
      online: entry.online,
      reachable: entry.status === "ok",
      status: entry.status === "ok" ? "ok" : entry.status,
      // r3 F-03: counts are authoritative only when the R151 facts layer actually reported them.
      // Missing legacy counts stay null and are rejected by the engine gates (never coerced to 0).
      runningCount: entry.status === "ok" ? entry.runningFromFacts : null,
      truncated: entry.status === "ok" ? entry.truncated : false,
      running: entry.status === "ok" ? entry.runningAgents.map((agent) => ({ id: agent.id, weight: agent.weight })) : [],
      sessions: entry.status === "ok" && Array.isArray(entry.observedSessions) ? entry.observedSessions : [],
      dshRunningCount: entry.status === "ok" ? entry.dshRunningCount : null,
      requireAuthoritativeTelemetry: true,
      telemetry: entry.status === "ok" && entry.facts ? capacitySignalFromFacts(entry.facts, entry.serverId) : null,
      ...(issue ? { telemetryIssue: issue } : {}),
    };
  });
}

/** Pure derivation of the public snapshot from the cached controller-independent facts. */
export function deriveHostLoadSnapshot(raw: RawScan, controllerAgentId: string | null | undefined, meta: HostLoadDerivationMeta): HostLoadSnapshot {
  const controllerId = typeof controllerAgentId === "string" && controllerAgentId.trim().length > 0 ? controllerAgentId.trim() : null;
  const signatureLists = new Map<string, string[]>();
  const hosts: HostLoadEntry[] = raw.hosts.map((entry) => {
    if (entry.status !== "ok") {
      return {
        label: entry.label,
        serverId: entry.serverId,
        isLocal: entry.isLocal,
        online: entry.online,
        reachable: false,
        status: entry.status,
        runningCount: null,
        idleCount: null,
        totalRunningCount: null,
        controllerRunningCount: null,
        dshRunningCount: null,
        truncated: false,
        elasticState: entry.status === "offline" ? "offline" : "error",
        telemetryStatus: "unavailable",
        reason: entry.status === "offline" ? "离线" : "不可用(查询失败)",
        ...(entry.error !== undefined ? { error: sanitizeErrorText(entry.error) } : {}),
        ...(entry.backoff === true ? { backoff: true, factsStale: true } : {}),
      };
    }
    // r3 F-03: never present a legacy snapshot's missing R151 counter as an observed zero/count.
    const totalRunning = entry.runningFromFacts;
    const controllerRunning = controllerId === null ? 0 : entry.runningAgents.filter((agent) => agent.parentAgentId === controllerId).length;
    for (const agent of entry.runningAgents) {
      const parent = agent.parentAgentId;
      if (typeof parent === "string" && parent.length > 0) {
        const list = signatureLists.get(parent) ?? [];
        list.push(`${entry.serverId}:${agent.id}`);
        signatureLists.set(parent, list);
      }
    }
    return {
      label: entry.label,
      serverId: entry.serverId,
      isLocal: entry.isLocal,
      online: true,
      reachable: true,
      status: "ok",
      runningCount: totalRunning,
      idleCount: entry.idleCount,
      totalRunningCount: totalRunning,
      controllerRunningCount: controllerRunning,
      dshRunningCount: entry.dshRunningCount,
      truncated: entry.truncated,
      elasticState: "open",
      telemetryStatus: "unavailable",
      reason: "",
      cpuReady: entry.facts?.cpuReady === true,
      ...(entry.facts
        ? {
            cpuPercent: entry.facts.cpuPercent,
            cpuUsedCores: entry.facts.cpuUsedCores,
            memTotalMB: entry.facts.totalMemMB,
            memUsedMB: entry.facts.usedMemMB,
            memPercent: entry.facts.memPercent,
          }
        : {}),
      ...(entry.factsStale === true ? { factsStale: true } : {}),
    };
  });
  hosts.sort((left, right) => {
    const leftOk = left.status === "ok";
    const rightOk = right.status === "ok";
    if (leftOk !== rightOk) return leftOk ? -1 : 1;
    if (leftOk && rightOk) {
      const delta = (left.runningCount ?? 0) - (right.runningCount ?? 0);
      if (delta !== 0) return delta;
    }
    const byLabel = left.label.localeCompare(right.label);
    return byLabel !== 0 ? byLabel : left.serverId.localeCompare(right.serverId);
  });
  const reachable = hosts.filter((host) => host.status === "ok");
  // Truncated/malformed pagination gives only an incomplete lower bound: such hosts are shown in
  // `hosts` with truncated:true, but never used as exact numbers for recommendations or reminders.
  const complete = reachable.filter((host) => host.truncated !== true);
  const toTarget = (host: HostLoadEntry): RecommendedTarget => ({ label: host.label, serverId: host.serverId, runningCount: host.runningCount ?? 0 });
  // idleTargets/runningCount are pure session-count observation. They may include hosts that the
  // new engine rejects (e.g. a zero-running but full/CPU-saturated target).
  const idleTargets: RecommendedTarget[] = complete.filter((host) => host.runningCount === 0).map(toTarget);
  // R123 r2 M-01: the new engine is the ONLY dispatch authority. Legacy recommendation fields
  // below are derived exclusively from admitted recommendedOrder hosts (same order); they never
  // recommend a full/cruise/warming/backoff/paused host just because its session count is low.
  const nowMs = typeof meta.nowMs === "number" ? meta.nowMs : Date.parse(meta.generatedAt);
  const elasticInputs = toElasticHostInputs(raw);
  const scheduleForWeight = (taskWeight: TaskWeight, objectiveCapacityOnly = false) => evaluateElasticSchedule({
    hosts: elasticInputs,
    now: nowMs,
    ...(meta.monotonicNow !== undefined ? { monotonicNow: meta.monotonicNow } : {}),
    preferredServerId: meta.preferredServerId,
    taskWeight,
    // R188 r2 R-03: requireLocal / requireZeroDsh are per-query dispatch filters. They may gate
    // this query's admitted/eligible/recommendedOrder, but must never reach the objective
    // three-weight evaluations that build each host's capacity record.
    requireLocal: objectiveCapacityOnly ? false : meta.requireLocal === true,
    reservations: meta.reservations ?? null,
    observationMemory: meta.observationMemory ?? null,
    requireZeroDsh: objectiveCapacityOnly ? false : meta.requireZeroDsh === true,
  });
  const primaryWeight: TaskWeight = meta.taskWeight ?? "heavy";
  const schedule = scheduleForWeight(primaryWeight);
  // R188: evaluate the SAME facts and virtual ledger for every task size once. Pure, read-only,
  // never creates a reservation and never changes thresholds; the requested weight reuses the
  // identical schedule object so list_host_load and the UI view share one result. When the query
  // carries a dispatch filter, the primary schedule above is filtered while these three capacity
  // evaluations stay objective/unfiltered — exactly the evaluations get-orchestrator-view uses.
  // hostPolicy scopes which hosts are visible; a returned host's own capacity is still objective.
  const hasQueryDispatchFilter = meta.requireLocal === true || meta.requireZeroDsh === true;
  const capacitySchedules: Record<TaskWeight, ElasticScheduleResult> = {
    heavy: primaryWeight === "heavy" && !hasQueryDispatchFilter ? schedule : scheduleForWeight("heavy", true),
    normal: primaryWeight === "normal" && !hasQueryDispatchFilter ? schedule : scheduleForWeight("normal", true),
    light: primaryWeight === "light" && !hasQueryDispatchFilter ? schedule : scheduleForWeight("light", true),
  };
  const capacityEvaluationMaps: Record<TaskWeight, Map<string, ElasticHostEvaluation>> = {
    heavy: new Map(capacitySchedules.heavy.hosts.map((evaluation) => [evaluation.serverId, evaluation])),
    normal: new Map(capacitySchedules.normal.hosts.map((evaluation) => [evaluation.serverId, evaluation])),
    light: new Map(capacitySchedules.light.hosts.map((evaluation) => [evaluation.serverId, evaluation])),
  };
  const capacityForEntry = (entry: RawScan["hosts"][number]): CapacityHostView => {
    if (entry.status !== "ok" || !entry.facts) {
      return buildCapacityHostView({
        offline: entry.status === "offline",
        unknown: entry.status !== "offline",
        facts: {},
      });
    }
    const heavy = capacityEvaluationMaps.heavy.get(entry.serverId) ?? null;
    const normal = capacityEvaluationMaps.normal.get(entry.serverId) ?? null;
    const light = capacityEvaluationMaps.light.get(entry.serverId) ?? null;
    const facts = entry.facts;
    const role = (heavy as { hostRole?: "interactive" | "worker" } | null)?.hostRole ?? facts.hostRole ?? "interactive";
    return buildCapacityHostView({
      evaluations: { heavy, normal, light },
      isController: meta.isControllerLocal === true && entry.isLocal === true,
      facts: {
        role,
        totalMemMB: heavy?.totalMemMB ?? facts.totalMemMB,
        availMemMB: heavy?.availMemMB ?? facts.availMemMB,
        memPercent: facts.memPercent,
        baseReserveMB: heavy?.baseReserveMB ?? getHostRoleProfile(role).baseReserveMB,
        cpuCores: heavy?.cpuCores ?? facts.cpuCores,
        cpuAvg60s: heavy?.cpuAvg60s ?? facts.cpuAvg60s ?? null,
        cpuUsageRatio: facts.cpuUsageRatio ?? null,
        cpuShortRatio: heavy?.cpuShortRatio ?? facts.cpuUsageRatio ?? null,
        cpuAvg60sSpanMs: facts.cpuAvg60sSpanMs ?? null,
      },
    });
  };
  const admittedTargets: RecommendedTarget[] = schedule.recommendedOrder.map((evaluation) => ({
    label: evaluation.label,
    serverId: evaluation.serverId,
    runningCount: evaluation.runningCount ?? 0,
  }));
  const recommendedTargets: RecommendedTarget[] = admittedTargets;
  const lowLoadTargets: RecommendedTarget[] = admittedTargets.map((target) => ({ ...target }));
  const canAcceptTargets: RecommendedTarget[] = admittedTargets.map((target) => ({ ...target }));
  const admittedCounts = schedule.recommendedOrder.map((evaluation) => evaluation.runningCount ?? 0);
  const minAdmitted = admittedCounts.length > 0 ? Math.min(...admittedCounts) : 0;
  const maxAdmitted = admittedCounts.length > 0 ? Math.max(...admittedCounts) : 0;
  const hasRelativeSlack = admittedCounts.length >= 2 && maxAdmitted > minAdmitted;
  const hasIdleHost = admittedCounts.some((count) => count === 0);
  const hasBusyHost = admittedCounts.some((count) => count >= 2);
  const idleVsBusy = admittedCounts.length >= 2 && hasIdleHost && hasBusyHost;
  const spread = admittedCounts.length >= 2 && maxAdmitted >= 2 && maxAdmitted - minAdmitted >= 2;
  const imbalanced = idleVsBusy || spread;
  const imbalanceKind: ImbalanceKind = idleVsBusy ? "idle_vs_busy" : spread ? "load_spread" : null;
  const evaluationByServerId = new Map(schedule.hosts.map((evaluation) => [evaluation.serverId, evaluation]));
  const rawEntryByServerId = new Map(raw.hosts.map((entry) => [entry.serverId, entry]));
  const controllerSignatures: Record<string, string> = {};
  for (const [parentId, list] of signatureLists) controllerSignatures[parentId] = list.sort().join("|");
  for (const host of hosts) {
    const rawEntry = rawEntryByServerId.get(host.serverId);
    if (rawEntry) host.capacity = capacityForEntry(rawEntry);
    const evaluation = evaluationByServerId.get(host.serverId);
    if (!evaluation) continue;
    host.elasticState = evaluation.elasticState;
    host.telemetryStatus = evaluation.telemetryStatus;
    host.reason = evaluation.reason;
    host.cpuCores = evaluation.cpuCores;
    host.cpuAvg60s = evaluation.cpuAvg60s;
    host.availMemMB = evaluation.availMemMB;
    host.memHeadroomMB = evaluation.memHeadroomMB;
    host.netFreeCores = evaluation.netFreeCores;
    host.baseReserveMB = evaluation.baseReserveMB;
    host.runningBufferMB = evaluation.runningBufferMB;
    host.pendingBufferMB = evaluation.pendingBufferMB;
    host.pendingTaskBufferMB = evaluation.pendingTaskBufferMB;
    host.requiredMemMB = evaluation.requiredMemMB;
    host.cpuShortRatio = evaluation.cpuShortRatio;
    host.virtualMemMB = evaluation.virtualMemMB;
    host.virtualCores = evaluation.virtualCores;
    host.projectedMemAvailMB = evaluation.projectedMemAvailMB;
    host.projectedCpu60s = evaluation.projectedCpu60s;
    host.projectedCpuPeak = evaluation.projectedCpuPeak;
    host.inAlertZone = evaluation.inAlertZone;
    host.needCooldown = evaluation.needCooldown;
    host.netFreeMemGB = evaluation.netFreeMemGB;
    host.elasticScore = evaluation.score;
    host.admitted = evaluation.admitted;
    host.taskWeight = evaluation.taskWeight;
    if (evaluation.telemetryStatus !== "valid") host.factsStale = true;
  }
  return {
    generatedAt: meta.generatedAt,
    source: meta.source,
    onlineRegisteredCount: hosts.filter((host) => host.online).length,
    reachableRegisteredCount: reachable.length,
    completeRegisteredCount: complete.length,
    hosts,
    recommendedTargets,
    idleTargets,
    lowLoadTargets,
    canAcceptTargets,
    hasSlack: hasRelativeSlack,
    loadGap: admittedCounts.length >= 2 ? maxAdmitted - minAdmitted : 0,
    controllerRunningSignature: controllerId === null ? "" : controllerSignatures[controllerId] ?? "",
    controllerSignatures,
    imbalanced,
    imbalanceKind,
    warnings: [...raw.warnings],
    ...(raw.error !== undefined ? { error: raw.error } : {}),
    recommendedOrder: schedule.recommendedOrder,
    dispatchOrder: schedule.recommendedOrder,
    elasticSummary: schedule.summary,
    elasticSchedule: schedule,
  };
}

function notReadySnapshot(reason: string, generatedAt: string): HostLoadSnapshot {
  return deriveHostLoadSnapshot({ hosts: [], warnings: [], error: reason }, null, { generatedAt, source: "live" });
}

export function createHostLoadService(options: HostLoadServiceOptions): HostLoadService {
  const now = options.now ?? (() => Date.now());
  // Production (no custom `now`) uses real monotonic performance.now(); fake-clock tests that
  // override `now` without `monotonicNow` omit monotonicNow and use lastWallClockAt forward deltas.
  const readMonotonicNow: (() => number) | undefined =
    options.monotonicNow ?? (options.now === undefined ? () => Math.trunc(performance.now()) : undefined);
  const currentMonotonicNow = (): number | undefined => {
    if (!readMonotonicNow) return undefined;
    const value = readMonotonicNow();
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  };
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_HOST_LOAD_CACHE_TTL_MS;
  const factsBackoffSchedule = Array.isArray(options.factsBackoffScheduleMs) && options.factsBackoffScheduleMs.length > 0 ? options.factsBackoffScheduleMs : DEFAULT_HOST_FACTS_BACKOFF_MS;
  const factsFailureState = new Map<string, { failures: number; until: number }>();
  const factsBackoff = {
    isBlocked(serverId: string): boolean {
      const state = factsFailureState.get(serverId);
      return Boolean(state && now() < state.until);
    },
    recordFailure(serverId: string): void {
      const failures = (factsFailureState.get(serverId)?.failures ?? 0) + 1;
      const delay = factsBackoffSchedule[Math.min(failures - 1, factsBackoffSchedule.length - 1)] ?? 0;
      factsFailureState.set(serverId, { failures, until: now() + Math.max(0, delay) });
    },
    recordSuccess(serverId: string): void {
      factsFailureState.delete(serverId);
    },
  };
  // M-01: remote facts travel through a real DaemonClient.invokePluginRpc (never through the
  // high-level createPaseoApi facade, which has no such method in @getpaseo/client 0.22.4).
  const ownedFactsReader = !options.readHostFacts && !options.hostFactsReader ? createHostFactsReader() : null;
  const factsReader = options.hostFactsReader ?? ownedFactsReader;
  const readFacts: FactsReader = options.readHostFacts
    ? async (input) => await options.readHostFacts!(input)
    : async (input) => {
        if (!factsReader) throw new Error("主机资源事实读取器不可用");
        return await factsReader.read(input.serverId, { timeoutMs: input.timeoutMs, signal: input.signal });
      };
  const config = {
    perHostTimeoutMs: options.perHostTimeoutMs ?? DEFAULT_HOST_LOAD_PER_HOST_TIMEOUT_MS,
    directoryTimeoutMs: options.directoryTimeoutMs ?? DEFAULT_HOST_LOAD_DIRECTORY_TIMEOUT_MS,
    overallTimeoutMs: options.overallTimeoutMs ?? DEFAULT_HOST_LOAD_OVERALL_TIMEOUT_MS,
    maxConcurrency: Math.max(1, options.maxConcurrency ?? DEFAULT_HOST_LOAD_MAX_CONCURRENCY),
    pageLimit: Math.max(1, options.pageLimit ?? DEFAULT_PAGE_LIMIT),
    maxPages: Math.max(1, options.maxPages ?? DEFAULT_MAX_PAGES),
    readFacts,
    factsBackoff,
  };

  let epoch = 0;
  let currentKey: string | null = null;
  let cache: { key: string; at: number; scan: RawScan } | null = null;
  let inflight: InflightScan | null = null;
  let scanSequence = 0;
  let latestScanSequence = 0;
  /** Every scan still running (fresh scans are independent from an older non-fresh inflight). */
  const activeScans = new Set<InflightScan>();
  let disposed = false;
  const reservationTtlMs = typeof options.reservationTtlMs === "number" && Number.isFinite(options.reservationTtlMs) && options.reservationTtlMs > 0 ? options.reservationTtlMs : HOST_RESERVATION_TTL_MS;
  /** Local reservations from this plugin instance only (pending buffers/pacing, never a global lock). */
  let reservations: HostDispatchReservation[] = [];
  let claimCounter = 0;
  let lastRaw: RawScan | null = null;
  /** r3 R2-01/S2-01: bounded local first-observed/stable/slow-start facts; explicit pure input to the scheduler. */
  let observationMemory: HostObservationMemory = createHostObservationMemory();

  const activeReservationsAt = (at: number, monoMs?: number): HostDispatchReservation[] => {
    if (!Number.isFinite(at) || reservations.length === 0) return [];
    const hasMono = typeof monoMs === "number" && Number.isFinite(monoMs);
    const inputsById = new Map((lastRaw ? toElasticHostInputs(lastRaw) : []).map((input) => [input.serverId, input]));
    const active: HostDispatchReservation[] = [];
    const observedHosts = new Set<string>();
    // R178 Part 3: strict 1-to-1 claimedAt-ordered retirement uses the same pure reconciler and
    // observation memory as evaluateHost. Remaining reservations stay fully charged at w=1.0.
    for (const [serverId, input] of inputsById) {
      observedHosts.add(serverId);
      active.push(...getActiveHostReservations(reservations, input, at, monoMs, observationMemory.hosts[serverId] ?? null));
    }
    for (const reservation of reservations) {
      if (observedHosts.has(reservation.serverId)) continue;
      const expired =
        hasMono && typeof reservation.expiresMonotonicAt === "number" && Number.isFinite(reservation.expiresMonotonicAt)
          ? monoMs >= reservation.expiresMonotonicAt
          : at >= reservation.expiresAt;
      if (expired) continue;
      active.push(reservation);
    }
    return active.sort((left, right) => left.claimedAt - right.claimedAt);
  };

  const ensureKey = (key: string) => {
    if (currentKey !== key) {
      currentKey = key;
      cache = null;
      epoch += 1;
    }
  };

  /**
   * M-06: every caller subscribes to the shared live scan with its own AbortSignal. A cancelled
   * caller rejects immediately; the scan's internal AbortController is aborted only when the last
   * subscriber has gone away (or the plugin disposes), so a still-waiting caller keeps its result.
   */
  const subscribeToInflight = (target: InflightScan, signal?: AbortSignal): Promise<RawScan> => {
    return new Promise<RawScan>((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        target.subscribers = Math.max(0, target.subscribers - 1);
        if (target.subscribers === 0) {
          if (!target.controller.signal.aborted) target.controller.abort();
          // R-02: detach synchronously in the same abort tick so an immediate retry can never join
          // an aborted target whose worker pool has already stopped.
          if (inflight === target) inflight = null;
        }
        reject(new QueryCancelled());
      };
      target.subscribers += 1;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      target.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
  };

  return {
    async getSnapshot(paseo, snapshotOptions = {}) {
      const rawNow = now();
      // M-04: never coerce a non-finite clock to zero and keep trusting future samples. The
      // generatedAt label falls back to the epoch for a printable timestamp, but `nowMs` stays
      // NaN so the scheduler conservatively degrades every telemetry signal.
      const nowMs = typeof rawNow === "number" && Number.isFinite(rawNow) ? rawNow : Number.NaN;
      const generatedAt = Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : new Date(0).toISOString();
      if (disposed) {
        return notReadySnapshot("插件已停用，无法读取跨主机实时负载。", generatedAt);
      }
      const settings = options.getSettings();
      if (!settings) {
        return notReadySnapshot("设置尚未就绪，无法读取跨主机实时负载，请稍后重试。", generatedAt);
      }
      const targets = settings.targetHosts ?? [];
      const preferredRaw = snapshotOptions.preferredServerId ?? settings.preferredTargetHost ?? "";
      const preferredServerId = typeof preferredRaw === "string" && preferredRaw.trim().length > 0 ? preferredRaw.trim() : undefined;
      const metaFor = (source: "live" | "cache", monoMs?: number): HostLoadDerivationMeta => ({
        generatedAt,
        source,
        nowMs,
        ...(monoMs !== undefined ? { monotonicNow: monoMs } : {}),
        preferredServerId,
        taskWeight: snapshotOptions.taskWeight ?? "heavy",
        requireLocal: snapshotOptions.requireLocal === true,
        reservations: activeReservationsAt(nowMs, monoMs),
        observationMemory,
        requireZeroDsh: snapshotOptions.requireZeroDsh === true,
        isControllerLocal: options.getRole?.() === "controller",
      });
      if (targets.length === 0) {
        const raw: RawScan = { hosts: [], warnings: [] };
        lastRaw = raw;
        return deriveHostLoadSnapshot(raw, snapshotOptions.controllerAgentId, metaFor("live", currentMonotonicNow()));
      }
      const key = settingsKey(targets);
      ensureKey(key);
      // Rework #1 M4: capture the caller's settings epoch before any await so a late scan can
      // derive its own return value without committing shared state after invalidate()/dispose().
      const callerEpoch = epoch;
      const { signal, fresh } = snapshotOptions;
      if (signal?.aborted) throw new QueryCancelled();

      let raw: RawScan;
      let source: "live" | "cache" = "live";
      let rawInflight: InflightScan | null = null;
      if (!fresh && cache && cache.key === key && now() - cache.at < cacheTtlMs) {
        raw = cache.scan;
        source = "cache";
      } else if (!fresh && inflight && !inflight.controller.signal.aborted && inflight.key === key && inflight.epoch === epoch) {
        // Rework #1 S5: only non-fresh reads may join an existing in-flight scan. Explicit
        // fresh:true (control paths, list_host_load) always starts its own independent scan below.
        rawInflight = inflight;
        raw = await subscribeToInflight(inflight, signal);
      } else {
        const scanEpoch = epoch;
        const myScanSeq = ++scanSequence;
        latestScanSequence = myScanSeq;
        const controller = new AbortController();
        const target: InflightScan = {
          key,
          epoch: scanEpoch,
          scanSeq: myScanSeq,
          promise: Promise.resolve({ hosts: [], warnings: [] }),
          controller,
          subscribers: 0,
        };
        activeScans.add(target);
        const tracked: Promise<RawScan> = scanRegisteredTargets(paseo, targets, config, controller.signal)
          .then((scan) => {
            const stillCurrent = epoch === scanEpoch && !disposed && !controller.signal.aborted && myScanSeq === latestScanSequence;
            if (stillCurrent) cache = { key, at: now(), scan };
            return scan;
          })
          .finally(() => {
            activeScans.delete(target);
            if (inflight === target) inflight = null;
          });
        target.promise = tracked;
        inflight = target;
        rawInflight = target;
        raw = await subscribeToInflight(target, signal);
      }
      const monoMs = currentMonotonicNow();
      // Rework #1 M4 + S5: cache, lastRaw and observationMemory are shared mutable state. Commit
      // only when the caller's epoch is still current, the service is live, neither the caller nor
      // the scan was aborted, and this is still the newest started scan. A late/invalidated caller
      // still derives its own return value from the raw result it received, but never pollutes
      // shared state for the next caller / tryClaimDispatch.
      const rawControllerAborted = rawInflight !== null && rawInflight.controller.signal.aborted;
      const rawScanIsLatest = rawInflight === null || rawInflight.scanSeq === latestScanSequence;
      const canCommitShared = epoch === callerEpoch && !disposed && !rawControllerAborted && !signal?.aborted && rawScanIsLatest;
      if (canCommitShared) {
        lastRaw = raw;
        if (Number.isFinite(nowMs)) {
          observationMemory = advanceObservationMemory(observationMemory, toElasticHostInputs(raw), nowMs, reservations, monoMs);
        }
      }
      const visibleRaw = filterRawScan(raw, snapshotOptions.hostPolicy);
      return deriveHostLoadSnapshot(visibleRaw, snapshotOptions.controllerAgentId, metaFor(source, monoMs));
    },
    invalidate() {
      cache = null;
      epoch += 1;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cache = null;
      epoch += 1;
      for (const target of activeScans) {
        if (!target.controller.signal.aborted) target.controller.abort();
      }
      activeScans.clear();
      inflight = null;
      reservations = [];
      lastRaw = null;
      observationMemory = createHostObservationMemory();
      factsFailureState.clear();
      if (ownedFactsReader) void ownedFactsReader.dispose().catch(() => undefined);
    },
    tryClaimDispatch(host, taskWeight) {
      const claimTime = now();
      const normalizedWeight = typeof taskWeight === "string" ? taskWeight.trim().toLowerCase() : "";
      const weight: TaskWeight = normalizedWeight === "light" || normalizedWeight === "normal" ? normalizedWeight : "heavy";
      if (!Number.isFinite(claimTime)) {
        return { granted: false, ...(typeof host === "string" && host.length > 0 ? { serverId: host } : {}), taskWeight: weight, reason: "时钟异常，无法预派" };
      }
      const resolveInput = (): ElasticHostInput | undefined => {
        if (typeof host === "string") {
          if (!lastRaw) return undefined;
          return toElasticHostInputs(lastRaw).find((input) => input.serverId === host);
        }
        if (!host || typeof host !== "object") return undefined;
        const candidate = host as ElasticHostInput & { telemetryStatus?: unknown; elasticState?: unknown };
        if ("telemetry" in candidate || "sessions" in candidate || Array.isArray(candidate.running)) {
          if (typeof candidate.serverId === "string" && candidate.serverId.length > 0) return candidate;
        }
        if (typeof candidate.serverId === "string" && lastRaw) {
          return toElasticHostInputs(lastRaw).find((input) => input.serverId === candidate.serverId);
        }
        return undefined;
      };
      const input = resolveInput();
      if (!input) {
        return { granted: false, ...(typeof host === "string" && host.length > 0 ? { serverId: host } : {}), taskWeight: weight, reason: "未知主机或尚无观测" };
      }
      // Synchronous critical section begins here: no await until the reservation is recorded.
      // Re-evaluate from the latest observation plus ALL currently active local reservations.
      const monoMs = currentMonotonicNow();
      const activeBefore = activeReservationsAt(claimTime, monoMs);
      const check = evaluateElasticSchedule({
        hosts: [input],
        now: claimTime,
        ...(monoMs !== undefined ? { monotonicNow: monoMs } : {}),
        taskWeight: weight,
        requireLocal: false,
        reservations: activeBefore,
        observationMemory,
      }).hosts[0];
      if (!check || !check.admitted) {
        return {
          granted: false,
          serverId: input.serverId,
          hostLabel: check?.label ?? input.serverId,
          taskWeight: weight,
          reason: check?.reason ?? "不可承接",
          ...(check ? { elasticState: check.elasticState } : {}),
        };
      }
      claimCounter += 1;
      const id = `claim-${claimTime}-${claimCounter}`;
      const probe = check.elasticState === "half_open";
      const reservation: HostDispatchReservation = {
        id,
        serverId: input.serverId,
        taskWeight: weight,
        claimedAt: claimTime,
        expiresAt: claimTime + reservationTtlMs,
        ...(monoMs !== undefined ? { claimedMonotonicAt: monoMs, expiresMonotonicAt: monoMs + reservationTtlMs } : {}),
        probe,
        knownSessionIds: Array.isArray(input.sessions) ? input.sessions.map((session) => session.id).filter((value): value is string => typeof value === "string" && value.length > 0) : [],
      };
      reservations = [...activeBefore, reservation];
      const claimMemoryMB = TASK_MEMORY_BUFFER_MB[weight];
      const claimCores = TASK_CPU_CORES_BUFFER[weight];
      const claimWindowSeconds = reservationTtlMs / 1000;
      // R196: success copy reports the real 20s virtual reservation ledger without old alert-zone jargon.
      const claimReason = probe
        ? `已预约半开试探(单路试探锁，已记虚拟账本：内存+${claimMemoryMB}MB/CPU+${claimCores}核，${claimWindowSeconds}s内核销衰减或到期)`
        : check.verdictCode === "small_only"
          ? `已预约小任务(已记虚拟扣账：内存+${claimMemoryMB}MB/CPU+${claimCores}核，${claimWindowSeconds}s内核销按热身线性衰减或到期)`
          : `已预约(已记虚拟扣账：内存+${claimMemoryMB}MB/CPU+${claimCores}核，${claimWindowSeconds}s内核销按热身线性衰减或到期)`;
      return {
        granted: true,
        serverId: input.serverId,
        hostLabel: check.label,
        taskWeight: weight,
        reason: claimReason,
        elasticState: check.elasticState,
        claim: {
          id,
          serverId: input.serverId,
          hostLabel: check.label,
          taskWeight: weight,
          claimedAt: claimTime,
          expiresAt: claimTime + reservationTtlMs,
          probe,
        },
      };
    },
    getActiveReservations() {
      return activeReservationsAt(now(), currentMonotonicNow());
    },
    getObservationMemory() {
      return cloneHostObservationMemory(observationMemory);
    },
  };
}

function shortenLabel(label: string, maxChars: number): string {
  const chars = Array.from(label);
  if (chars.length <= maxChars) return label;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

/**
 * Human-readable tool text (R123 r2 M-01): an observation-only session-count line followed by the
 * single canonical recommendation line from the pure elastic engine. Session counts are pure
 * observation and never presented as dispatch advice (e.g. a zero-running host may be full).
 */
export function formatHostLoadLine(snapshot: HostLoadSnapshot, options: { maxLabelChars?: number } = {}): string {
  if (snapshot.error !== undefined && snapshot.hosts.length === 0) {
    return `[跨主机实时负载] 读取失败：${sanitizeErrorText(snapshot.error)}`;
  }
  if (snapshot.hosts.length === 0) {
    return "[跨主机实时负载] 未登记目标主机";
  }
  const maxChars = options.maxLabelChars ?? 80;
  const parts = snapshot.hosts.map((host) => {
    const label = shortenLabel(host.label, maxChars);
    if (host.status === "ok") {
      const count = host.runningCount ?? 0;
      if (host.truncated === true) return `${label}: ${count}在跑(计数截断)`;
      return `${label}: ${count}在跑${count === 0 ? "(仅会话数观测)" : ""}`;
    }
    if (host.status === "offline") return `${label}: 离线`;
    return `${label}: 不可用(查询失败)`;
  });
  const line = `[跨主机实时负载]（仅会话数观测，不代表可派）${parts.join(" | ")}`;
  const hasTruncated = snapshot.hosts.some((host) => host.status === "ok" && host.truncated === true);
  const truncatedTail = hasTruncated && snapshot.warnings.length > 0 ? `；截断告警：${snapshot.warnings.map((warning) => sanitizeErrorText(warning)).join("；")}` : "";
  const engineLine = snapshot.elasticSummary || snapshot.elasticSchedule?.summary || formatElasticScheduleLine({
    taskWeight: snapshot.elasticSchedule?.taskWeight ?? "heavy",
    requireLocal: snapshot.elasticSchedule?.requireLocal ?? false,
    recommendedOrder: snapshot.recommendedOrder ?? [],
    hosts: snapshot.elasticSchedule?.hosts ?? [],
  });
  return `${line}${truncatedTail}\n${engineLine}`;
}

/** Hard JS-string-length character cap used by both the builder and the default sender. */
export function capReminderText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  let cut = text.slice(0, maxChars - 1);
  const lastUnit = cut.charCodeAt(cut.length - 1);
  // Do not leave a lone high surrogate when a cut lands inside an astral character.
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}
