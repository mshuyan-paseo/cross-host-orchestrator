import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";
import {
  QueryDeadline,
  QueryCancelled,
  QueryDeadlineExceeded,
  firstNonBlank,
  type PaseoApiLike,
} from "./target-host-client.ts";
import { sanitizeErrorText } from "./sanitize.ts";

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
  error?: string;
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
  imbalanced: boolean;
  imbalanceKind: ImbalanceKind;
  warnings: string[];
  error?: string;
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
}

export interface HostLoadSnapshotOptions {
  controllerAgentId?: string | null;
  /** Explicit tool queries bypass the warm cache (still single-flight with an in-flight live scan). */
  fresh?: boolean;
  signal?: AbortSignal;
}

export interface HostLoadService {
  getSnapshot(paseo: PaseoApiLike, options?: HostLoadSnapshotOptions): Promise<HostLoadSnapshot>;
  /** Drop the warm cache (settings changed / plugin dispose). */
  invalidate(): void;
}

export const DEFAULT_HOST_LOAD_CACHE_TTL_MS = 2500;
export const DEFAULT_HOST_LOAD_PER_HOST_TIMEOUT_MS = 2500;
export const DEFAULT_HOST_LOAD_DIRECTORY_TIMEOUT_MS = 1500;
export const DEFAULT_HOST_LOAD_OVERALL_TIMEOUT_MS = 8000;
export const DEFAULT_HOST_LOAD_MAX_CONCURRENCY = 4;
const DEFAULT_PAGE_LIMIT = 200;
const DEFAULT_MAX_PAGES = 10;

const PARENT_AGENT_LABEL = "paseo.parent-agent-id";

interface RunningAgentFact {
  parentAgentId: string | null;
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

function sanitizeLabel(rawLabel: string, serverId: string): string {
  const value = firstNonBlank(rawLabel, serverId).trim();
  const safe = sanitizeErrorText(value);
  return safe.length > 0 ? safe : sanitizeErrorText(serverId);
}

function createTimeoutError(timeoutMs: number): Error {
  return new Error(`查询超时（${timeoutMs} 毫秒）`);
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.then(undefined, () => {});
    return Promise.reject(new QueryCancelled());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new QueryCancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function raceWithDeadline<T>(deadline: QueryDeadline, factory: () => Promise<T> | T): Promise<T> {
  return deadline.race(Promise.resolve().then(factory));
}

interface MeasuredAgents {
  runningAgents: RunningAgentFact[];
  idleCount: number;
  truncated: boolean;
}

async function measureAgents(api: PaseoApiLike, deadline: QueryDeadline, pageLimit: number, maxPages: number): Promise<MeasuredAgents> {
  const runningAgents: RunningAgentFact[] = [];
  let idleCount = 0;
  let truncated = false;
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
        runningAgents.push({ parentAgentId: parent });
      } else if (status === "idle") {
        idleCount += 1;
      }
    }
    const pageInfo = result?.pageInfo;
    const hasMore = pageInfo?.hasMore === true;
    const next = typeof pageInfo?.nextCursor === "string" && pageInfo.nextCursor.length > 0 ? pageInfo.nextCursor : null;
    if (!hasMore || !next) break;
    if (seenCursors.has(next)) {
      truncated = true;
      break;
    }
    if (page === maxPages - 1) {
      truncated = true;
      break;
    }
    seenCursors.add(next);
    cursor = next;
  }
  return { runningAgents, idleCount, truncated };
}

async function measureSelf(paseo: PaseoApiLike, budgetMs: number, pageLimit: number, maxPages: number): Promise<MeasuredAgents> {
  const deadline = new QueryDeadline(Math.max(1, budgetMs));
  try {
    return await measureAgents(paseo, deadline, pageLimit, maxPages);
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
): Promise<MeasuredAgents> {
  const timeoutMs = Math.max(1, budgetMs);
  const deadline = new QueryDeadline(timeoutMs);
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
      if (error instanceof QueryDeadlineExceeded) {
        // The client may still arrive later: release it on arrival, never leave it dangling.
        void pendingClient.then((late) => release(late), () => {});
        throw createTimeoutError(timeoutMs);
      }
      throw error;
    }
    return await measureAgents(client, deadline, pageLimit, maxPages);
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
  },
): Promise<RawScan> {
  if (targets.length === 0) {
    return { hosts: [], warnings: [] };
  }
  const scanStart = Date.now();
  const overallDeadlineAt = scanStart + Math.max(1, config.overallTimeoutMs);
  const directoryBudget = Math.max(1, Math.min(config.directoryTimeoutMs, overallDeadlineAt - Date.now()));
  const directoryDeadline = new QueryDeadline(directoryBudget);
  let directory: Awaited<ReturnType<PaseoApiLike["hosts"]["list"]>>;
  try {
    directory = await raceWithDeadline(directoryDeadline, () => paseo.hosts.list());
  } catch (error) {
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
          ? await measureSelf(paseo, budget, config.pageLimit, config.maxPages)
          : await measureRemote(paseo, serverId, budget, config.pageLimit, config.maxPages);
        if (measured.truncated) {
          warnings.push(`主机 "${label}" 的会话列表超过分页上限，计数可能不完整。`);
        }
        results[index] = {
          label,
          serverId,
          online: true,
          status: "ok",
          runningAgents: measured.runningAgents,
          idleCount: measured.idleCount,
          truncated: measured.truncated,
        };
      } catch (error) {
        const message =
          error instanceof QueryDeadlineExceeded || error instanceof QueryCancelled
            ? createTimeoutError(budget).message
            : sanitizeErrorText(error);
        results[index] = { label, serverId, online: true, status: "error", error: message };
      }
    }
  };
  const workerCount = Math.max(1, Math.min(config.maxConcurrency, pending.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return { hosts: results.map((entry, index) => entry ?? { label: sanitizeLabel(targets[index].label, targets[index].serverId), serverId: targets[index].serverId, online: false, status: "offline" as const }), warnings };
}

function settingsKey(targets: CrossHostOrchestratorSettingsValues["targetHosts"]): string {
  return targets.map((target) => `${target.serverId}\u0000${target.label}`).join("\u0001");
}

/** Pure derivation of the public snapshot from the cached controller-independent facts. */
export function deriveHostLoadSnapshot(raw: RawScan, controllerAgentId: string | null | undefined, meta: { generatedAt: string; source: "live" | "cache" }): HostLoadSnapshot {
  const controllerId = typeof controllerAgentId === "string" && controllerAgentId.trim().length > 0 ? controllerAgentId.trim() : null;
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
        ...(entry.error !== undefined ? { error: sanitizeErrorText(entry.error) } : {}),
      };
    }
    const totalRunning = entry.runningAgents.length;
    const controllerRunning = controllerId === null ? 0 : entry.runningAgents.filter((agent) => agent.parentAgentId === controllerId).length;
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
  const counts = reachable.map((host) => host.runningCount ?? 0);
  const minRunning = counts.length > 0 ? Math.min(...counts) : 0;
  const maxRunning = counts.length > 0 ? Math.max(...counts) : 0;
  const recommendedTargets: RecommendedTarget[] = reachable
    .filter((host) => host.runningCount === minRunning)
    .map((host) => ({ label: host.label, serverId: host.serverId, runningCount: host.runningCount ?? 0 }));
  const hasRelativeSlack = reachable.length >= 2 && maxRunning > minRunning;
  // Low-load / can-take-over threshold: the least-loaded hosts plus hosts at most one task above
  // the minimum, capped at one below the busiest host. Examples: [0,2,3] -> {0}; [0,1,3] -> {0,1};
  // [1,2,2] -> {1}; [2,3,3] -> {2}; [2,2,2] -> {} (evenly loaded, no relative slack).
  const lowLoadThreshold = hasRelativeSlack ? Math.min(maxRunning - 1, minRunning + 1) : -1;
  const toTarget = (host: HostLoadEntry): RecommendedTarget => ({ label: host.label, serverId: host.serverId, runningCount: host.runningCount ?? 0 });
  const idleTargets: RecommendedTarget[] = reachable.filter((host) => host.runningCount === 0).map(toTarget);
  const lowLoadTargets: RecommendedTarget[] = lowLoadThreshold >= 0 ? reachable.filter((host) => (host.runningCount ?? 0) <= lowLoadThreshold).map(toTarget) : [];
  const canAcceptTargets: RecommendedTarget[] = reachable
    .filter((host) => host.runningCount === 0 || (lowLoadThreshold >= 0 && (host.runningCount ?? 0) <= lowLoadThreshold))
    .map(toTarget);
  const hasIdleHost = reachable.some((host) => host.runningCount === 0);
  const hasBusyHost = reachable.some((host) => (host.runningCount ?? 0) >= 2);
  const idleVsBusy = reachable.length >= 2 && hasIdleHost && hasBusyHost;
  const spread = reachable.length >= 2 && maxRunning >= 2 && maxRunning - minRunning >= 2;
  const imbalanced = idleVsBusy || spread;
  const imbalanceKind: ImbalanceKind = idleVsBusy ? "idle_vs_busy" : spread ? "load_spread" : null;
  return {
    generatedAt: meta.generatedAt,
    source: meta.source,
    onlineRegisteredCount: hosts.filter((host) => host.online).length,
    reachableRegisteredCount: reachable.length,
    hosts,
    recommendedTargets,
    idleTargets,
    lowLoadTargets,
    canAcceptTargets,
    hasSlack: hasRelativeSlack,
    loadGap: reachable.length >= 2 ? maxRunning - minRunning : 0,
    imbalanced,
    imbalanceKind,
    warnings: [...raw.warnings],
    ...(raw.error !== undefined ? { error: raw.error } : {}),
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
  };

  let epoch = 0;
  let currentKey: string | null = null;
  let cache: { key: string; at: number; scan: RawScan } | null = null;
  let inflight: { key: string; epoch: number; promise: Promise<RawScan> } | null = null;

  const ensureKey = (key: string) => {
    if (currentKey !== key) {
      currentKey = key;
      cache = null;
      epoch += 1;
    }
  };

  return {
    async getSnapshot(paseo, snapshotOptions = {}) {
      const generatedAt = new Date(now()).toISOString();
      const settings = options.getSettings();
      if (!settings) {
        return notReadySnapshot("设置尚未就绪，无法读取跨主机实时负载，请稍后重试。", generatedAt);
      }
      const targets = settings.targetHosts ?? [];
      if (targets.length === 0) {
        const raw: RawScan = { hosts: [], warnings: [] };
        return deriveHostLoadSnapshot(raw, snapshotOptions.controllerAgentId, { generatedAt, source: "live" });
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
      } else if (inflight && inflight.key === key && inflight.epoch === epoch) {
        raw = await awaitWithSignal(inflight.promise, signal);
      } else {
        const myEpoch = epoch;
        const scanPromise = scanRegisteredTargets(paseo, targets, config);
        const tracked: Promise<RawScan> = scanPromise
          .then((scan) => {
            if (epoch === myEpoch) cache = { key, at: now(), scan };
            return scan;
          })
          .finally(() => {
            if (inflight?.promise === tracked) inflight = null;
          });
        inflight = { key, epoch: myEpoch, promise: tracked };
        raw = await awaitWithSignal(tracked, signal);
      }
      return deriveHostLoadSnapshot(raw, snapshotOptions.controllerAgentId, { generatedAt, source });
    },
    invalidate() {
      cache = null;
      epoch += 1;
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
      return `${label}: ${count}在跑${count === 0 ? "(空闲)" : ""}`;
    }
    if (host.status === "offline") return `${label}: 离线`;
    return `${label}: 不可用(查询失败)`;
  });
  let line = `[跨主机实时负载] ${parts.join(" | ")}`;
  const measured = snapshot.hosts.filter((host) => host.status === "ok");
  if (measured.length === 0) return line;
  const describe = (target: RecommendedTarget) =>
    `${shortenLabel(target.label, maxChars)}(${target.runningCount}在跑${target.runningCount === 0 ? "，空闲" : ""})`;
  const recommended = snapshot.recommendedTargets.map(describe).join("、");
  if (snapshot.hasSlack) {
    const lowLoad = snapshot.lowLoadTargets.map(describe).join("、");
    line += `；【可承接主机】推荐立即派给：${recommended}；低负载可承接：${lowLoad}`;
    line += "；若有未开工、可拆分或原本在等忙机而可改派的任务，当轮立即派出，勿让任务空等、主机空转。";
  } else if (snapshot.idleTargets.length === measured.length) {
    line += `；当前全部在线主机空闲，新任务可立即派给：${recommended}。`;
  } else {
    line += `；当前无相对低负载主机（单机或各机负载均衡），新任务可选：${recommended}。`;
  }
  return line;
}

/**
 * The idle/low-load host reminder text. Deliberately very short: only measured online hosts, only
 * when there is relative slack (an idle or low-load host below the busiest host). The caller
 * (host-load-reminder.ts) has already checked the controller still owns running sub-sessions and
 * the anti-storm limits.
 */
export function buildLoadReminderText(snapshot: HostLoadSnapshot): string {
  const measured = snapshot.hosts.filter((host) => host.status === "ok");
  const parts = measured.map((host) => {
    const label = shortenLabel(host.label, 24);
    const count = host.runningCount ?? 0;
    return `${label}: ${count}在跑${count === 0 ? "(空闲)" : ""}`;
  });
  const base = `[跨主机实时负载] ${parts.join(" | ")}`;
  if (!snapshot.hasSlack || snapshot.lowLoadTargets.length === 0) return base;
  const describe = (target: RecommendedTarget) => `${shortenLabel(target.label, 24)}(${target.runningCount}在跑${target.runningCount === 0 ? "，空闲" : ""})`;
  const recommended = snapshot.recommendedTargets.map(describe).join("、");
  const lowLoad = snapshot.lowLoadTargets.map(describe).join("、");
  return (
    `${base}；【可承接主机提醒】空闲/低负载主机可直接承接任务，推荐立即派给：${recommended}；低负载可承接：${lowLoad}。` +
    "请检查未开工、可拆分或原本在等忙机而可改派的任务，能跑就当轮立即派出，勿让任务空等、主机空转；若无待派任务可忽略本提醒。"
  );
}

/**
 * True whenever there is relative slack among >=2 measured hosts (an idle host, or a low-load host
 * strictly below the busiest host — not limited to 0-vs-2+ skew) AND this controller still owns
 * running sub-sessions so the reminder cannot wake an idle session with no work in flight.
 */
export function isLoadReminderEligible(snapshot: HostLoadSnapshot): boolean {
  if (snapshot.error !== undefined) return false;
  const measured = snapshot.hosts.filter((host) => host.status === "ok");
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
    .filter((host) => host.status === "ok")
    .map((host) => `${host.serverId}:${host.runningCount ?? 0}:${host.controllerRunningCount ?? 0}`)
    .sort()
    .join("|");
}
