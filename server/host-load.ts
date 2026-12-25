import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";
import {
  QueryDeadline,
  QueryCancelled,
  QueryDeadlineExceeded,
  firstNonBlank,
  type PaseoApiLike,
} from "./target-host-client.ts";
import { sanitizeErrorText } from "./sanitize.ts";
import type { HostTelemetrySignal } from "./host-telemetry.ts";
import { createWorkspaceMetadataTelemetryTransport, type HostTelemetryTransport } from "./telemetry-transport.ts";
import {
  applyHostFeedback,
  evaluateElasticSchedule,
  inferTaskWeightFromLabels,
  recordElasticDispatch,
  type ElasticHostEvaluation,
  type ElasticScheduleResult,
  type HostBackoffTable,
  type HostFeedbackEvent,
  type HostPacingLockTable,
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
 *  - 非 fresh 读取共享短 TTL 缓存与单飞扫描；显式 fresh（工具）绕过缓存拿实时数据；
 *  - 缓存保存的是与主控无关的原始事实（在跑会话的 parent 标签），`controllerRunningCount`
 *    每次按调用主控 id 现算，避免多主控串数。
 */

export type HostLoadStatus = "ok" | "offline" | "error";
export type ImbalanceKind = "idle_vs_busy" | "load_spread" | null;

export interface HostLoadEntry {
  label: string;
  serverId: string;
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
  netFreeMemGB?: number;
  elasticScore?: number;
  admitted?: boolean;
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
  /** Least-loaded reachable online registered hosts (runningCount === min), all tied min hosts listed. */
  recommendedTargets: RecommendedTarget[];
  /** Reachable online registered hosts with runningCount === 0. */
  idleTargets: RecommendedTarget[];
  /**
   * Low-load hosts that can take over waiting work, not only idle ones. Threshold is
   * min(maxRunning - 1, minRunning + 1): least-loaded hosts and hosts clearly below the busiest
   * host (at most one above the minimum). Empty when all reachable hosts are equally loaded.
   */
  lowLoadTargets: RecommendedTarget[];
  /** Union of idleTargets and lowLoadTargets: every host with relative slack that can accept work. */
  canAcceptTargets: RecommendedTarget[];
  /** Any relative slack among >=2 reachable hosts: the least-loaded host is below the busiest. */
  hasSlack: boolean;
  /** maxRunningCount - minRunningCount among reachable hosts (0 when fewer than 2). */
  loadGap: number;
  /**
   * Stable signature of this controller's own running sub-sessions (serverId:agentId sorted).
   * Used by the reminder state machine to detect "reminder-woken turn ended empty" without being
   * fooled by other controllers changing total host counts.
   */
  controllerRunningSignature: string;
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
}

export interface HostLoadServiceOptions {
  /** Ready saved settings only; `null` while loading/invalid. */
  getSettings: () => CrossHostOrchestratorSettingsValues | null;
  now?: () => number;
  /** Short dedupe cache for non-fresh reads (tool explicit queries pass fresh:true). */
  cacheTtlMs?: number;
  perHostTimeoutMs?: number;
  directoryTimeoutMs?: number;
  overallTimeoutMs?: number;
  maxConcurrency?: number;
  pageLimit?: number;
  maxPages?: number;
  /** R123: telemetry transport (defaults to the workspace-metadata implementation; injectable for tests/future RPC). */
  telemetryTransport?: HostTelemetryTransport;
  /** R123: optional latest local scheduling tables; when omitted the service keeps its own. */
  getSchedulerState?: () => { pacingLocks?: HostPacingLockTable | null; feedback?: HostBackoffTable | null };
  pacingLocks?: HostPacingLockTable;
  feedback?: HostBackoffTable;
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
}

export interface HostLoadService {
  getSnapshot(paseo: PaseoApiLike, options?: HostLoadSnapshotOptions): Promise<HostLoadSnapshot>;
  /** Drop the warm cache (settings changed / plugin dispose). */
  invalidate(): void;
  /** Abort any in-flight shared scan (plugin dispose) and drop the warm cache. */
  dispose(): void;
  /** R123 explicit local observation: record one dispatch into the 45s pacing lock (and half-open probe). */
  recordDispatch?(serverId: string, at?: number): void;
  /** R123 feedback report: startup duration / dispatch failure / 429 / normal completion. */
  reportFeedback?(serverId: string, event: HostFeedbackEvent, at?: number): void;
  /** R123 inspect the local pacing/feedback tables (copies). */
  getSchedulerState?(): { pacingLocks: HostPacingLockTable; feedback: HostBackoffTable };
}

export const DEFAULT_HOST_LOAD_CACHE_TTL_MS = 2500;
export const DEFAULT_HOST_LOAD_PER_HOST_TIMEOUT_MS = 2500;
export const DEFAULT_HOST_LOAD_DIRECTORY_TIMEOUT_MS = 1500;
export const DEFAULT_HOST_LOAD_OVERALL_TIMEOUT_MS = 8000;
export const DEFAULT_HOST_LOAD_MAX_CONCURRENCY = 4;
export const HOST_LOAD_REMINDER_CHAR_BUDGET = 400;
const DEFAULT_PAGE_LIMIT = 200;
const DEFAULT_MAX_PAGES = 10;

const PARENT_AGENT_LABEL = "paseo.parent-agent-id";

interface RunningAgentFact {
  id: string;
  parentAgentId: string | null;
  weight: TaskWeight;
}

type RawHostResult =
  | {
      label: string;
      serverId: string;
      online: boolean;
      status: "ok";
      runningAgents: RunningAgentFact[];
      idleCount: number;
      truncated: boolean;
      telemetry?: HostTelemetrySignal | null;
    }
  | {
      label: string;
      serverId: string;
      online: boolean;
      status: "offline" | "error";
      error?: string;
    };

interface RawScan {
  hosts: RawHostResult[];
  warnings: string[];
  error?: string;
}

interface InflightScan {
  key: string;
  epoch: number;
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
  idleCount: number;
  truncated: boolean;
  truncationReason: "page_cap" | "missing_cursor" | "cursor_loop" | null;
  telemetry?: HostTelemetrySignal | null;
}

async function measureAgents(api: PaseoApiLike, deadline: QueryDeadline, pageLimit: number, maxPages: number): Promise<MeasuredAgents> {
  const runningAgents: RunningAgentFact[] = [];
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
      const status = agent.status;
      if (status === "running" || status === "initializing") {
        const rawParent = agent.labels?.[PARENT_AGENT_LABEL];
        const parent = typeof rawParent === "string" && rawParent.trim().length > 0 ? rawParent.trim() : null;
        const id = typeof agent.id === "string" && agent.id.length > 0 ? agent.id : `anonymous-${runningAgents.length}`;
        runningAgents.push({ id, parentAgentId: parent, weight: inferTaskWeightFromLabels(agent.labels as Readonly<Record<string, unknown>> | null | undefined) });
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
  return { runningAgents, idleCount, truncated, truncationReason };
}

async function readHostTelemetry(
  api: PaseoApiLike,
  transport: HostTelemetryTransport | undefined,
  deadline: QueryDeadline,
  signal?: AbortSignal,
): Promise<HostTelemetrySignal | null> {
  if (!transport) return null;
  try {
    const signalValue = await transport.read(api, { deadline, signal });
    return signalValue ?? null;
  } catch {
    // Telemetry is best-effort feed-forward input; a read failure only degrades to unavailable.
    return null;
  }
}

async function measureSelf(
  paseo: PaseoApiLike,
  budgetMs: number,
  pageLimit: number,
  maxPages: number,
  signal?: AbortSignal,
  telemetryTransport?: HostTelemetryTransport,
): Promise<MeasuredAgents> {
  const deadline = new QueryDeadline(Math.max(1, budgetMs), signal);
  try {
    const measured = await measureAgents(paseo, deadline, pageLimit, maxPages);
    measured.telemetry = await readHostTelemetry(paseo, telemetryTransport, deadline, signal);
    if (signal?.aborted) throw new QueryCancelled();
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
  signal?: AbortSignal,
  telemetryTransport?: HostTelemetryTransport,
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
        throw createTimeoutError(timeoutMs);
      }
      throw error;
    }
    const measured = await measureAgents(client, deadline, pageLimit, maxPages);
    measured.telemetry = await readHostTelemetry(client, telemetryTransport, deadline, signal);
    if (signal?.aborted) throw new QueryCancelled();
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
    telemetryTransport?: HostTelemetryTransport;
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
      results[index] = { label, serverId, online: false, status: "offline" };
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
      const remaining = overallDeadlineAt - Date.now();
      if (remaining <= 0) {
        results[index] = { label, serverId, online: true, status: "error", error: "总查询预算已用完（毫秒预算内未轮到该主机）" };
        continue;
      }
      const budget = Math.max(1, Math.min(config.perHostTimeoutMs, remaining));
      try {
        const measured = isSelf
          ? await measureSelf(paseo, budget, config.pageLimit, config.maxPages, signal, config.telemetryTransport)
          : await measureRemote(paseo, serverId, budget, config.pageLimit, config.maxPages, signal, config.telemetryTransport);
        if (measured.truncated) {
          const reason =
            measured.truncationReason === "missing_cursor"
              ? "分页信息异常（hasMore=true 但缺少 nextCursor）"
              : measured.truncationReason === "cursor_loop"
                ? "分页游标回环"
                : "超过分页上限";
          warnings.push(`主机 "${label}" 的会话列表${reason}，计数不完整，已排除出推荐与可承接判定。`);
        }
        results[index] = {
          label,
          serverId,
          online: true,
          status: "ok",
          runningAgents: measured.runningAgents,
          idleCount: measured.idleCount,
          truncated: measured.truncated,
          telemetry: measured.telemetry ?? null,
        };
      } catch (error) {
        if (error instanceof QueryCancelled) {
          if (signal?.aborted) return;
          results[index] = { label, serverId, online: true, status: "error", error: "查询已取消" };
          continue;
        }
        const message =
          error instanceof QueryDeadlineExceeded
            ? createTimeoutError(budget).message
            : sanitizeErrorText(error);
        results[index] = { label, serverId, online: true, status: "error", error: message };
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
        },
    ),
    warnings,
  };
}

function settingsKey(targets: CrossHostOrchestratorSettingsValues["targetHosts"]): string {
  return targets.map((target) => `${target.serverId}\u0000${target.label}`).join("\u0001");
}

export interface HostLoadDerivationMeta {
  generatedAt: string;
  source: "live" | "cache";
  nowMs?: number;
  preferredServerId?: string;
  taskWeight?: TaskWeight;
  requireLocal?: boolean;
  pacingLocks?: HostPacingLockTable | null;
  feedback?: HostBackoffTable | null;
}

/** Pure derivation of the public snapshot from the cached controller-independent facts. */
export function deriveHostLoadSnapshot(raw: RawScan, controllerAgentId: string | null | undefined, meta: HostLoadDerivationMeta): HostLoadSnapshot {
  const controllerId = typeof controllerAgentId === "string" && controllerAgentId.trim().length > 0 ? controllerAgentId.trim() : null;
  const ownSignatures: string[] = [];
  const hosts: HostLoadEntry[] = raw.hosts.map((entry) => {
    if (entry.status !== "ok") {
      return {
        label: entry.label,
        serverId: entry.serverId,
        online: entry.online,
        reachable: false,
        status: entry.status,
        runningCount: null,
        idleCount: null,
        totalRunningCount: null,
        controllerRunningCount: null,
        truncated: false,
        elasticState: "offline",
        telemetryStatus: "unavailable",
        reason: entry.status === "offline" ? "离线" : "不可用(查询失败)",
        ...(entry.error !== undefined ? { error: sanitizeErrorText(entry.error) } : {}),
      };
    }
    const totalRunning = entry.runningAgents.length;
    const controllerRunning = controllerId === null ? 0 : entry.runningAgents.filter((agent) => agent.parentAgentId === controllerId).length;
    if (controllerId !== null) {
      for (const agent of entry.runningAgents) {
        if (agent.parentAgentId === controllerId) ownSignatures.push(`${entry.serverId}:${agent.id}`);
      }
    }
    return {
      label: entry.label,
      serverId: entry.serverId,
      online: true,
      reachable: true,
      status: "ok",
      runningCount: totalRunning,
      idleCount: entry.idleCount,
      totalRunningCount: totalRunning,
      controllerRunningCount: controllerRunning,
      truncated: entry.truncated,
      elasticState: "open",
      telemetryStatus: "unavailable",
      reason: "",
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
  const counts = complete.map((host) => host.runningCount ?? 0);
  const minRunning = counts.length > 0 ? Math.min(...counts) : 0;
  const maxRunning = counts.length > 0 ? Math.max(...counts) : 0;
  const recommendedTargets: RecommendedTarget[] = complete
    .filter((host) => host.runningCount === minRunning)
    .map((host) => ({ label: host.label, serverId: host.serverId, runningCount: host.runningCount ?? 0 }));
  const hasRelativeSlack = complete.length >= 2 && maxRunning > minRunning;
  // Low-load / can-take-over threshold: the least-loaded hosts plus hosts at most one task above
  // the minimum, capped at one below the busiest host. Examples: [0,2,3] -> {0}; [0,1,3] -> {0,1};
  // [1,2,2] -> {1}; [2,3,3] -> {2}; [2,2,2] -> {} (evenly loaded, no relative slack).
  const lowLoadThreshold = hasRelativeSlack ? Math.min(maxRunning - 1, minRunning + 1) : -1;
  const toTarget = (host: HostLoadEntry): RecommendedTarget => ({ label: host.label, serverId: host.serverId, runningCount: host.runningCount ?? 0 });
  const idleTargets: RecommendedTarget[] = complete.filter((host) => host.runningCount === 0).map(toTarget);
  const lowLoadTargets: RecommendedTarget[] = lowLoadThreshold >= 0 ? complete.filter((host) => (host.runningCount ?? 0) <= lowLoadThreshold).map(toTarget) : [];
  const canAcceptTargets: RecommendedTarget[] = complete
    .filter((host) => host.runningCount === 0 || (lowLoadThreshold >= 0 && (host.runningCount ?? 0) <= lowLoadThreshold))
    .map(toTarget);
  const hasIdleHost = complete.some((host) => host.runningCount === 0);
  const hasBusyHost = complete.some((host) => (host.runningCount ?? 0) >= 2);
  const idleVsBusy = complete.length >= 2 && hasIdleHost && hasBusyHost;
  const spread = complete.length >= 2 && maxRunning >= 2 && maxRunning - minRunning >= 2;
  const imbalanced = idleVsBusy || spread;
  const imbalanceKind: ImbalanceKind = idleVsBusy ? "idle_vs_busy" : spread ? "load_spread" : null;
  // R123 double-loop pure scheduling. Legacy R115 fields above keep their original semantics/order;
  // the new engine output lives in recommendedOrder / elasticSummary and the per-host fields.
  const nowMs = typeof meta.nowMs === "number" && Number.isFinite(meta.nowMs) ? meta.nowMs : Number.isFinite(Date.parse(meta.generatedAt)) ? Date.parse(meta.generatedAt) : 0;
  const elasticInputs = raw.hosts.map((entry) => ({
    serverId: entry.serverId,
    label: entry.label,
    online: entry.online,
    reachable: entry.status === "ok",
    status: entry.status === "ok" ? "ok" : entry.status,
    runningCount: entry.status === "ok" ? entry.runningAgents.length : null,
    truncated: entry.status === "ok" ? entry.truncated : false,
    running: entry.status === "ok" ? entry.runningAgents.map((agent) => ({ id: agent.id, weight: agent.weight })) : [],
    telemetry: entry.status === "ok" ? entry.telemetry ?? null : null,
  }));
  const schedule = evaluateElasticSchedule({
    hosts: elasticInputs,
    now: nowMs,
    preferredServerId: meta.preferredServerId,
    taskWeight: meta.taskWeight ?? "heavy",
    requireLocal: meta.requireLocal === true,
    pacingLocks: meta.pacingLocks ?? null,
    feedback: meta.feedback ?? null,
  });
  const evaluationByServerId = new Map(schedule.hosts.map((evaluation) => [evaluation.serverId, evaluation]));
  for (const host of hosts) {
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
    host.netFreeMemGB = evaluation.netFreeMemGB;
    host.elasticScore = evaluation.score;
    host.admitted = evaluation.admitted;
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
    loadGap: complete.length >= 2 ? maxRunning - minRunning : 0,
    controllerRunningSignature: controllerId === null ? "" : ownSignatures.sort().join("|"),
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
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_HOST_LOAD_CACHE_TTL_MS;
  const config = {
    perHostTimeoutMs: options.perHostTimeoutMs ?? DEFAULT_HOST_LOAD_PER_HOST_TIMEOUT_MS,
    directoryTimeoutMs: options.directoryTimeoutMs ?? DEFAULT_HOST_LOAD_DIRECTORY_TIMEOUT_MS,
    overallTimeoutMs: options.overallTimeoutMs ?? DEFAULT_HOST_LOAD_OVERALL_TIMEOUT_MS,
    maxConcurrency: Math.max(1, options.maxConcurrency ?? DEFAULT_HOST_LOAD_MAX_CONCURRENCY),
    pageLimit: Math.max(1, options.pageLimit ?? DEFAULT_PAGE_LIMIT),
    maxPages: Math.max(1, options.maxPages ?? DEFAULT_MAX_PAGES),
    telemetryTransport: options.telemetryTransport ?? createWorkspaceMetadataTelemetryTransport(),
  };

  let epoch = 0;
  let currentKey: string | null = null;
  let cache: { key: string; at: number; scan: RawScan } | null = null;
  let inflight: InflightScan | null = null;
  let disposed = false;
  let pacingLocks: HostPacingLockTable = { ...(options.pacingLocks ?? {}) };
  let feedback: HostBackoffTable = { ...(options.feedback ?? {}) };
  const schedulerTables = (): { pacingLocks: HostPacingLockTable; feedback: HostBackoffTable } => {
    if (options.getSchedulerState) {
      const supplied = options.getSchedulerState();
      return { pacingLocks: supplied?.pacingLocks ?? {}, feedback: supplied?.feedback ?? {} };
    }
    return { pacingLocks, feedback };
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
      const nowMs = now();
      const generatedAt = new Date(nowMs).toISOString();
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
      const tables = schedulerTables();
      const meta: HostLoadDerivationMeta = {
        generatedAt,
        source: "live",
        nowMs,
        preferredServerId,
        taskWeight: snapshotOptions.taskWeight ?? "heavy",
        requireLocal: snapshotOptions.requireLocal === true,
        pacingLocks: tables.pacingLocks,
        feedback: tables.feedback,
      };
      if (targets.length === 0) {
        const raw: RawScan = { hosts: [], warnings: [] };
        return deriveHostLoadSnapshot(raw, snapshotOptions.controllerAgentId, meta);
      }
      const key = settingsKey(targets);
      ensureKey(key);
      const { signal, fresh } = snapshotOptions;
      if (signal?.aborted) throw new QueryCancelled();

      let raw: RawScan;
      let source: "live" | "cache" = "live";
      if (!fresh && cache && cache.key === key && now() - cache.at < cacheTtlMs) {
        raw = cache.scan;
        source = "cache";
      } else if (inflight && !inflight.controller.signal.aborted && inflight.key === key && inflight.epoch === epoch) {
        raw = await subscribeToInflight(inflight, signal);
      } else {
        const myEpoch = epoch;
        const controller = new AbortController();
        const target: InflightScan = {
          key,
          epoch: myEpoch,
          promise: Promise.resolve({ hosts: [], warnings: [] }),
          controller,
          subscribers: 0,
        };
        const tracked: Promise<RawScan> = scanRegisteredTargets(paseo, targets, config, controller.signal)
          .then((scan) => {
            if (epoch === myEpoch && !controller.signal.aborted) cache = { key, at: now(), scan };
            return scan;
          })
          .finally(() => {
            if (inflight === target) inflight = null;
          });
        target.promise = tracked;
        inflight = target;
        raw = await subscribeToInflight(target, signal);
      }
      return deriveHostLoadSnapshot(raw, snapshotOptions.controllerAgentId, { ...meta, source });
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
      if (inflight) {
        if (!inflight.controller.signal.aborted) inflight.controller.abort();
        inflight = null;
      }
    },
    recordDispatch(serverId, at) {
      const next = recordElasticDispatch({ pacingLocks, feedback }, serverId, typeof at === "number" && Number.isFinite(at) ? at : now());
      pacingLocks = next.pacingLocks;
      feedback = next.feedback;
    },
    reportFeedback(serverId, event, at) {
      feedback = applyHostFeedback(feedback, serverId, event, typeof at === "number" && Number.isFinite(at) ? at : now());
    },
    getSchedulerState() {
      const tablesNow = schedulerTables();
      return { pacingLocks: { ...tablesNow.pacingLocks }, feedback: { ...tablesNow.feedback } };
    },
  };
}

function shortenLabel(label: string, maxChars: number): string {
  const chars = Array.from(label);
  if (chars.length <= maxChars) return label;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

/**
 * One-line snapshot for the `list_host_load` tool text (and docs). Shows offline/error targets
 * explicitly so an unavailable host never looks idle, always names the recommended host(s), and
 * whenever idle/low-load hosts have relative slack points them out as ready to take waiting work.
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
      return `${label}: ${count}在跑${count === 0 ? "(空闲)" : ""}`;
    }
    if (host.status === "offline") return `${label}: 离线`;
    return `${label}: 不可用(查询失败)`;
  });
  let line = `[跨主机实时负载] ${parts.join(" | ")}`;
  const complete = snapshot.hosts.filter((host) => host.status === "ok" && host.truncated !== true);
  const hasTruncated = snapshot.hosts.some((host) => host.status === "ok" && host.truncated === true);
  const truncatedTail = hasTruncated && snapshot.warnings.length > 0 ? `；截断告警：${snapshot.warnings.map((warning) => sanitizeErrorText(warning)).join("；")}` : "";
  if (complete.length === 0) {
    if (hasTruncated) return `${line}；主机会话计数被截断/不完整，暂无可用于推荐的完整实时数据${truncatedTail}`;
    return line;
  }
  const hasUnreachableOnline = snapshot.hosts.some((host) => host.online === true && host.reachable === false);
  const describe = (target: RecommendedTarget) =>
    `${shortenLabel(target.label, maxChars)}(${target.runningCount}在跑${target.runningCount === 0 ? "，空闲" : ""})`;
  const recommended = snapshot.recommendedTargets.map(describe).join("、");
  if (snapshot.hasSlack) {
    const lowLoad = snapshot.lowLoadTargets.map(describe).join("、");
    line += `；【可承接主机】推荐立即派给：${recommended}；低负载可承接：${lowLoad}`;
    line += "；若有未开工、可拆分或原本在等忙机而可改派的任务，当轮立即派出，勿让任务空等、主机空转。";
  } else if (snapshot.idleTargets.length === complete.length) {
    const allIdleWording = hasTruncated ? "当前全部计数完整的可达主机空闲" : hasUnreachableOnline ? "当前全部可达主机空闲" : "当前全部在线主机空闲";
    line += `；${allIdleWording}，新任务可立即派给：${recommended}。`;
  } else {
    line += `；当前无相对低负载主机（单机或各机负载均衡），新任务可选：${recommended}。`;
  }
  return `${line}${truncatedTail}`;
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

const REMINDER_ACTION_TAIL =
  "。请检查未开工、可拆分或原本在等忙机而可改派的任务，能跑就当轮立即派出，勿让任务空等、主机空转；若无待派任务可忽略本提醒。";

/**
 * The idle/low-load host reminder text. Deliberately very short and hard-capped at
 * HOST_LOAD_REMINDER_CHAR_BUDGET characters even for 20 hosts with 80-character labels: when the
 * full per-host detail does not fit, it degrades to a compact count summary plus up to two
 * recommended and two low-load hosts per list followed by `等N台`, always preserving the core
 * recommendation and the immediate-dispatch instruction.
 */
export function buildLoadReminderText(snapshot: HostLoadSnapshot): string {
  const complete = snapshot.hosts.filter((host) => host.status === "ok" && host.truncated !== true);
  if (complete.length === 0) {
    return capReminderText("[跨主机实时负载] 暂无可用的完整主机计数。", HOST_LOAD_REMINDER_CHAR_BUDGET);
  }
  const parts = complete.map((host) => {
    const label = shortenLabel(host.label, 24);
    const count = host.runningCount ?? 0;
    return `${label}: ${count}在跑${count === 0 ? "(空闲)" : ""}`;
  });
  const base = `[跨主机实时负载] ${parts.join(" | ")}`;
  if (!snapshot.hasSlack || snapshot.lowLoadTargets.length === 0) {
    if (base.length <= HOST_LOAD_REMINDER_CHAR_BUDGET) return base;
    const counts = complete.map((host) => host.runningCount ?? 0);
    const idleCount = counts.filter((count) => count === 0).length;
    return capReminderText(
      `[跨主机实时负载] 共${complete.length}台可达在线主机：空闲${idleCount}台、最少${Math.min(...counts)}在跑、最多${Math.max(...counts)}在跑。`,
      HOST_LOAD_REMINDER_CHAR_BUDGET,
    );
  }
  const describe = (target: RecommendedTarget) => `${shortenLabel(target.label, 24)}(${target.runningCount}在跑${target.runningCount === 0 ? "，空闲" : ""})`;
  const recommended = snapshot.recommendedTargets.map(describe).join("、");
  const lowLoad = snapshot.lowLoadTargets.map(describe).join("、");
  const full = `${base}；【可承接主机提醒】空闲/低负载主机可直接承接任务，推荐立即派给：${recommended}；低负载可承接：${lowLoad}${REMINDER_ACTION_TAIL}`;
  if (full.length <= HOST_LOAD_REMINDER_CHAR_BUDGET) return full;

  const counts = complete.map((host) => host.runningCount ?? 0);
  const idleCount = counts.filter((count) => count === 0).length;
  const minRunning = Math.min(...counts);
  const maxRunning = Math.max(...counts);
  let compact = "";
  for (let labelChars = 16; labelChars >= 2; labelChars -= 1) {
    const compactTarget = (target: RecommendedTarget) =>
      `${shortenLabel(target.label, labelChars)}(${target.runningCount}在跑${target.runningCount === 0 ? "，空闲" : ""})`;
    const recTotal = snapshot.recommendedTargets.length;
    const lowTotal = snapshot.lowLoadTargets.length;
    const recList = snapshot.recommendedTargets.slice(0, 2).map(compactTarget).join("、") + (recTotal > 2 ? `等${recTotal}台` : "");
    const lowList = snapshot.lowLoadTargets.slice(0, 2).map(compactTarget).join("、") + (lowTotal > 2 ? `等${lowTotal}台` : "");
    compact =
      `[跨主机实时负载] 共${complete.length}台可达在线主机：空闲${idleCount}台、最少${minRunning}在跑、最多${maxRunning}在跑；` +
      `【可承接主机提醒】空闲/低负载主机可直接承接任务，推荐立即派给：${recList}；低负载可承接：${lowList}${REMINDER_ACTION_TAIL}`;
    if (compact.length <= HOST_LOAD_REMINDER_CHAR_BUDGET) break;
  }
  return capReminderText(compact, HOST_LOAD_REMINDER_CHAR_BUDGET);
}

/**
 * True whenever there is relative slack among >=2 measured hosts (an idle host, or a low-load host
 * strictly below the busiest host — not limited to 0-vs-2+ skew) AND this controller still owns
 * running sub-sessions so the reminder cannot wake an idle session with no work in flight.
 */
export function isLoadReminderEligible(snapshot: HostLoadSnapshot): boolean {
  if (snapshot.error !== undefined) return false;
  // M-07/S-01: truncated hosts only provide incomplete lower bounds and never participate in the
  // exact min/max comparison that could wake the controller.
  const measured = snapshot.hosts.filter((host) => host.status === "ok" && host.truncated !== true);
  if (measured.length < 2) return false;
  const counts = measured.map((host) => host.runningCount ?? 0);
  const minRunning = Math.min(...counts);
  const maxRunning = Math.max(...counts);
  if (maxRunning <= minRunning) return false;
  const lowLoadThreshold = Math.min(maxRunning - 1, minRunning + 1);
  const hasIdleOrLowLoad = measured.some((host) => (host.runningCount ?? 0) <= lowLoadThreshold || host.runningCount === 0);
  if (!hasIdleOrLowLoad) return false;
  const ownRunning = measured.reduce((sum, host) => sum + (host.controllerRunningCount ?? 0), 0);
  return ownRunning > 0;
}

/** Stable fact fingerprint for anti-storm dedupe: measured host loads + this controller's share. */
export function buildLoadFingerprint(snapshot: Pick<HostLoadSnapshot, "hosts">): string {
  return snapshot.hosts
    .filter((host) => host.status === "ok" && host.truncated !== true)
    .map((host) => `${host.serverId}:${host.runningCount ?? 0}:${host.controllerRunningCount ?? 0}`)
    .sort()
    .join("|");
}
