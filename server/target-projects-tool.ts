import { defineAgentTool, type AgentToolContext, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";

/**
 * The Paseo API surface, derived from the plugin SDK's own tool context type so this
 * module never imports `@getpaseo/client` (a transitive dependency) directly.
 */
type PaseoApiLike = AgentToolContext["paseo"];
type HostDirectoryLike = Awaited<ReturnType<PaseoApiLike["hosts"]["list"]>>;
type ProjectEntryLike = Awaited<ReturnType<PaseoApiLike["projects"]["list"]>>["projects"][number];
type SdkWorkspaceEntryLike = Awaited<ReturnType<PaseoApiLike["workspaces"]["list"]>>["entries"][number];
/**
 * Forward compatibility with versions after Paseo 0.21.6 (A-P1-1): projectless workspaces (created without a
 * project) carry `projectId: null` and may omit/null the project descriptor and root path. They
 * are a capability-gated feature of post-0.21.6 versions (not included as of 0.21.6)/nightly, NOT native 0.21.4 behavior: the 0.21.4/0.21.5
 * wire always carries a string projectId, and the daemon only sends projectless entries to
 * clients that advertise `projectless_workspaces` — a capability the plugin SDK connection does
 * not declare yet (upstream blocker). SDK 0.21.5 still types these fields as required strings,
 * so widen exactly those fields while keeping every other field's SDK shape. Older hosts keep
 * satisfying this type unchanged.
 */
type WorkspaceEntryLike = Omit<SdkWorkspaceEntryLike, "projectId" | "project" | "projectRootPath"> & {
  projectId?: string | null;
  project?: SdkWorkspaceEntryLike["project"] | null;
  projectRootPath?: string | null;
};

export interface ListTargetProjectsToolOptions {
  /** Reads the latest settings at call time so edits apply without a restart. */
  getSettings: () => CrossHostOrchestratorSettingsValues;
  /**
   * Budget for one whole call, shared by every request it makes to the local or a remote
   * host. Injected by tests; the default is chosen for a link that is slow but still working.
   */
  timeoutMs?: number;
}

/** Whole-call budget of one `list_target_projects` call. */
const defaultQueryTimeoutMs = 45_000;

interface ActiveWorkspaceSummary {
  workspaceId: string;
  title: string;
  cwd: string;
  /**
   * Present only when the workspace carries a non-null projectId that `projects.list()` did not
   * return. It is then reported with the projects-less workspaces instead of vanishing.
   */
  orphanProjectId?: string;
}

interface ProjectSummary {
  projectId: string;
  displayName: string;
  rootPath: string;
  activeWorkspaces: ActiveWorkspaceSummary[];
}

type RecommendedFallback =
  | { source: "configured"; path: string; projectId: string; displayName: string }
  | { source: "configured"; path: string; projectId: null; displayName: null; note: string }
  | { source: "registered_misc"; path: string; projectId: string; displayName: string }
  | { source: "none"; path: null; projectId: null; displayName: null; guidance: string };

/**
 * Unifies slashes and drops trailing slashes. CH-L4 (rework): case folding follows the path's OWN
 * shape, never the daemon's platform — the compared paths live on the TARGET host, which may differ
 * from the daemon host (a Linux controller can query a Windows host and vice versa). Windows-shaped
 * paths (drive letter `X:` or UNC `//server/share`) compare case-insensitively; POSIX paths keep
 * their case because `/home/A` and `/home/a` are different directories there. A Windows-shaped and
 * a POSIX-shaped path never compare equal (their prefixes differ after unification).
 */
function normalizePath(value: string): string {
  const unified = value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const windowsShaped = /^[A-Za-z]:(\/|$)/.test(unified) || unified.startsWith("//");
  return windowsShaped ? unified.toLowerCase() : unified;
}

/** Picks the first non-blank string; `??` alone would keep an empty custom name/title/label. */
function firstNonBlank(...values: (string | null | undefined)[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return "";
}

function projectDisplayName(project: ProjectEntryLike): string {
  return firstNonBlank(project.projectCustomName, project.projectDisplayName, project.projectId);
}

function workspaceCwd(entry: WorkspaceEntryLike): string {
  return entry.workspaceDirectory ?? entry.project?.checkout?.cwd ?? entry.projectRootPath ?? "";
}

/** Workspaces per page; the server defaults page.limit to 200. */
const workspacePageLimit = 200;
/** Defensive bound for a misbehaving cursor; reaching it means the listing is incomplete. */
const workspacePageCap = 1000;

interface WorkspacePageList {
  entries: WorkspaceEntryLike[];
  /** Set when paging stopped early, so the caller can report that the list may be incomplete. */
  warning?: string;
}

/**
 * Cooperative abort marker shared by the whole call and its background workspace paging
 * (A-P2-2). Once the call fails or finishes, no further page request may be issued.
 * The host's `context.signal` abort (A1) sets the same marker, so a cancelled turn
 * stops paging through the identical path.
 */
interface QueryAbort {
  aborted: boolean;
}

/**
 * Follows the workspace list cursor until the host reports no more pages, so a host with
 * more than one page of active workspaces is not truncated. A host that repeats a cursor it
 * already served is stopped at the first repeat instead of being asked for the same page again.
 * A page that has not arrived when the call's deadline passes ends the listing with the pages
 * read so far. When the shared abort marker is set (the call failed or finished elsewhere),
 * the loop stops before issuing the next page request instead of paging on outside the budget.
 */
async function listAllActiveWorkspaces(api: PaseoApiLike, deadline: QueryDeadline, abort: QueryAbort): Promise<WorkspacePageList> {
  const entries: WorkspaceEntryLike[] = [];
  const requested = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < workspacePageCap; page++) {
    if (abort.aborted) {
      return { entries, warning: `本次查询已提前结束或失败，工作区列表在第 ${page} 页后中止翻页，列表可能不完整。` };
    }
    let result;
    try {
      result = await deadline.race(api.workspaces.list({ page: { limit: workspacePageLimit, ...(cursor ? { cursor } : {}) } }));
    } catch (err) {
      if (err instanceof QueryCancelled) {
        return { entries, warning: `查询已被宿主取消，工作区列表在第 ${page} 页后中止翻页，已停止向目标主机继续请求。` };
      }
      if (err instanceof QueryDeadlineExceeded) {
        return {
          entries,
          warning: `活跃工作区列表在 ${deadline.timeoutMs} 毫秒内未完整返回，已停止等待并保留截止前已获取的 ${page} 页；各项目的 activeWorkspaces 可能为空或不完整，列表可能不完整。${retryHint(deadline.timeoutMs)}`,
        };
      }
      throw err;
    }
    entries.push(...result.entries);
    const next = result.pageInfo?.nextCursor;
    if (!result.pageInfo?.hasMore || !next) return { entries };
    if (requested.has(next)) {
      return { entries, warning: `工作区列表在第 ${page + 1} 页后返回了重复的分页游标，已停止翻页，列表可能不完整。` };
    }
    requested.add(next);
    cursor = next;
  }
  return { entries, warning: `工作区列表超过 ${workspacePageCap} 页仍未结束，已停止翻页，列表可能不完整。` };
}

/** A request that had not answered when the call's budget ran out. */
class QueryDeadlineExceeded extends Error {
  constructor(timeoutMs: number) {
    super(`the query exceeded its ${timeoutMs} ms budget`);
    this.name = "QueryDeadlineExceeded";
  }
}

/** The host cancelled the turn/session (A1): stop at once, never spend the rest of the budget. */
class QueryCancelled extends Error {
  constructor() {
    super("the query was cancelled by the host");
    this.name = "QueryCancelled";
  }
}

/**
 * One deadline for every request of a tool call. A request that has not answered when the
 * deadline passes is given up at that moment, whatever the other requests are doing. A request
 * still outstanding once the caller has moved on has its eventual rejection handled here, so
 * it cannot surface later as an unhandled rejection.
 *
 * A1: the official `context.signal` abort channel is wired into the same wait set — an abort
 * rejects every in-flight wait with `QueryCancelled` at once, so a cancelled turn never keeps
 * waiting out the 45-second budget against a remote host whose result the host will discard.
 * The budget itself stays: signal and deadline are complementary (Arch-1 C1), and a slow but
 * live link still returns partial results inside the budget.
 */
class QueryDeadline {
  readonly timeoutMs: number;
  #timer: ReturnType<typeof setTimeout>;
  #expired = false;
  #cancelled = false;
  #waiting = new Set<(error: Error) => void>();
  #signal: AbortSignal | undefined;
  readonly #onAbort = () => {
    this.#cancelled = true;
    const error = new QueryCancelled();
    for (const reject of this.#waiting) reject(error);
    this.#waiting.clear();
  };

  constructor(timeoutMs: number, signal?: AbortSignal) {
    this.timeoutMs = timeoutMs;
    this.#timer = setTimeout(() => {
      this.#expired = true;
      const error = new QueryDeadlineExceeded(timeoutMs);
      for (const reject of this.#waiting) reject(error);
      this.#waiting.clear();
    }, timeoutMs);
    // The budget only limits the call; it must not keep the daemon's process alive.
    this.#timer.unref();
    this.#signal = signal;
    if (signal) {
      if (signal.aborted) this.#cancelled = true;
      else signal.addEventListener("abort", this.#onAbort, { once: true });
    }
  }

  /** Settles with the request, or rejects with `QueryDeadlineExceeded` once the budget is spent. */
  race<T>(request: Promise<T>): Promise<T> {
    if (this.#cancelled) {
      void request.then(undefined, () => {});
      return Promise.reject(new QueryCancelled());
    }
    if (this.#expired) {
      void request.then(undefined, () => {});
      return Promise.reject(new QueryDeadlineExceeded(this.timeoutMs));
    }
    return new Promise<T>((resolve, reject) => {
      this.#waiting.add(reject);
      request.then(
        (value) => { this.#waiting.delete(reject); resolve(value); },
        (error) => { this.#waiting.delete(reject); reject(error); },
      );
    });
  }

  dispose(): void {
    clearTimeout(this.#timer);
    this.#waiting.clear();
    this.#signal?.removeEventListener("abort", this.#onAbort);
  }
}

/** What the caller is told when the host cancelled the turn/session mid-query (A1). */
function cancelledResult(): AgentToolResult {
  return {
    isError: true,
    text: "查询已被宿主取消（回合取消、会话关闭或插件停用），已停止向目标主机继续请求并释放远端连接。",
  };
}

/** What a caller is told when a step of the query had not finished when the budget ran out. */
function retryHint(timeoutMs: number): string {
  return `请先调用 list_hosts 核对目标主机是否在线，链路恢复后重试 list_target_projects（本次时间预算 ${timeoutMs} 毫秒）。`;
}

function computeRecommendedFallback(
  projects: readonly ProjectEntryLike[],
  configuredFallbackDir: string,
): RecommendedFallback {
  const configured = configuredFallbackDir.trim();
  if (configured) {
    const normalized = normalizePath(configured);
    const match = projects.find((project) => normalizePath(project.projectRootPath) === normalized);
    if (match) {
      return {
        source: "configured",
        path: match.projectRootPath,
        projectId: match.projectId,
        displayName: projectDisplayName(match),
      };
    }
    return {
      source: "configured",
      path: configured,
      projectId: null,
      displayName: null,
      note: "该配置目录尚未登记为项目（含空项目）；可按用户配置在该目录下创建工作区，或先将其登记为项目。",
    };
  }

  const misc = projects.find((project) => {
    const customName = project.projectCustomName?.trim();
    const displayName = project.projectDisplayName.trim();
    const lastSegment = normalizePath(project.projectRootPath).split("/").pop() ?? "";
    return customName === "杂项" || displayName === "杂项" || lastSegment === "杂项";
  });
  if (misc) {
    return {
      source: "registered_misc",
      path: misc.projectRootPath,
      projectId: misc.projectId,
      displayName: projectDisplayName(misc),
    };
  }

  return {
    source: "none",
    path: null,
    projectId: null,
    displayName: null,
    guidance: "未找到已登记或已配置的「杂项」项目，请向用户确认目录，切勿使用系统或临时目录。",
  };
}

/**
 * Read-only tool: lists every registered Paseo project (empty projects included) and the
 * active workspaces of the local or a registered online remote host, plus the recommended
 * 「杂项」 fallback directory derived from the current controller settings.
 */
export function createListTargetProjectsTool({ getSettings, timeoutMs = defaultQueryTimeoutMs }: ListTargetProjectsToolOptions) {
  return defineAgentTool({
    name: "list_target_projects",
    title: "列出目标主机项目与兜底目录",
    description:
      "只读列出本机或指定在线远端主机的全部已登记 Paseo 项目（含空项目）与活跃工作区，并基于当前主控配置返回推荐的「杂项」兜底目录，供跨主机派单前选址。无项目的活跃工作区单独汇总在 projectlessWorkspaces 数组中。省略 serverId 查询本机；传 serverId 查询已登记且在线的远端主机。不会修改任何数据。整次查询有时间预算（默认 45 秒）：超时会返回截止前已获取的部分结果，并在 warnings 或错误信息中说明。边界提示：无项目工作区是 Paseo 0.21.6 之后的版本（截至 0.21.6 尚未包含）的能力门控特性；若宿主启用了无项目工作区但尚未向插件 SDK 开放 projectless_workspaces 能力声明，本列表可能不包含无项目工作区（projectlessWorkspaces 可能为空），选址时请向用户确认，不要据此断定主机没有活跃工作区。",
    input: z.object({
      serverId: z.string().trim().min(1).optional(),
    }),
    async execute(input, context): Promise<AgentToolResult> {
      // A1: the official host cancellation channel. A pre-cancelled call does no
      // work at all; an abort mid-call stops paging and every in-flight wait at
      // once (QueryDeadline wires the same signal), instead of spending the rest
      // of the budget on a remote host whose result the host will discard.
      const signal = context.signal;
      if (signal?.aborted) return cancelledResult();
      // One budget for the whole call: a host whose link is flapping must not hold the
      // controller's dispatch open for minutes, so every request below shares this deadline.
      // The budget stays complementary to the signal (Arch-1 C1): a slow but live
      // link still returns partial results inside the budget.
      const deadline = new QueryDeadline(timeoutMs, signal);
      const abort: QueryAbort = { aborted: false };
      const onAbort = () => { abort.aborted = true; };
      signal?.addEventListener("abort", onAbort, { once: true });
      const background: { paging: Promise<WorkspacePageList> | null } = { paging: null };
      try {
        const result = await queryTarget(input, context, getSettings(), deadline, abort, background);
        if (signal?.aborted) return cancelledResult();
        return result;
      } catch (err) {
        if (err instanceof QueryCancelled) return cancelledResult();
        throw err;
      } finally {
        // A-P2-2: a failed or finished call must not leave background paging running outside
        // the shared budget. Stop new pages at once, let any in-flight page settle while the
        // deadline timer is still alive (so it stays bounded by the budget), and only then
        // release the timer.
        abort.aborted = true;
        signal?.removeEventListener("abort", onAbort);
        if (background.paging) await Promise.allSettled([background.paging]);
        deadline.dispose();
      }
    },
  });
}

async function queryTarget(
  input: { serverId?: string },
  context: AgentToolContext,
  settings: CrossHostOrchestratorSettingsValues,
  deadline: QueryDeadline,
  abort: QueryAbort,
  background: { paging: Promise<WorkspacePageList> | null },
): Promise<AgentToolResult> {
  const { timeoutMs } = deadline;
  if (context.signal?.aborted) throw new QueryCancelled();
  let directory: HostDirectoryLike;
  try {
    directory = await deadline.race(context.paseo.hosts.list());
  } catch (err) {
    if (err instanceof QueryCancelled) throw err;
    if (err instanceof QueryDeadlineExceeded) {
      return { isError: true, text: `读取本机主机目录在 ${timeoutMs} 毫秒内未返回，已停止等待。${retryHint(timeoutMs)}` };
    }
    return {
      isError: true,
      text: `读取主机目录失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (context.signal?.aborted) throw new QueryCancelled();
  const selfServerId = directory.self.serverId;
  const requestedServerId = input.serverId?.trim() ?? "";
  const isSelf = requestedServerId === "" || requestedServerId === selfServerId;

  let resolvedServerId: string;
  let hostLabel: string;
  let targetApi: PaseoApiLike;
  let remoteApi: PaseoApiLike | null = null;

  if (isSelf) {
    resolvedServerId = selfServerId;
    hostLabel = firstNonBlank(directory.self.label, selfServerId);
    targetApi = context.paseo;
  } else {
    const host = directory.hosts.find((item) => item.serverId === requestedServerId);
    if (!host) {
      return {
        isError: true,
        text: `目标主机 "${requestedServerId}" 未在本机主机目录中登记。请先调用 list_hosts 核对在线主机与已登记的 serverId，不要猜测目录。`,
      };
    }
    if (!host.enabled || host.status !== "online") {
      return {
        isError: true,
        text: `目标主机 "${firstNonBlank(host.label, requestedServerId)}" (${requestedServerId}) 当前不可用：enabled=${host.enabled}，status=${host.status}。请等待主机恢复在线或向用户确认，不要猜测目录。`,
      };
    }
    resolvedServerId = requestedServerId;
    hostLabel = firstNonBlank(host.label, requestedServerId);
    // The client joins `remoteApi` only once it has arrived inside the budget. One that
    // answers after the deadline is released as soon as it does, and is never released twice.
    const pendingClient = context.paseo.hosts.client(requestedServerId);
    try {
      remoteApi = await deadline.race(pendingClient);
    } catch (err) {
      if (err instanceof QueryDeadlineExceeded || err instanceof QueryCancelled) {
        void pendingClient.then((client) => client.dispose()).catch(() => {});
        if (err instanceof QueryCancelled) throw err;
        return {
          isError: true,
          text: `连接目标主机 "${hostLabel}" (${requestedServerId}) 在 ${timeoutMs} 毫秒内未建立，已停止等待。${retryHint(timeoutMs)}`,
        };
      }
      return {
        isError: true,
        text: `连接目标主机 "${hostLabel}" (${requestedServerId}) 失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    targetApi = remoteApi;
  }

  if (context.signal?.aborted) throw new QueryCancelled();
  try {
    // projects.list() returns every registered project in one response (the wire
    // ProjectListRequest has no page/cursor, so there is nothing to paginate).
    // workspaces.list() IS paginated (page.limit defaults to 200 server-side and the
    // response carries pageInfo.nextCursor/hasMore), so follow the cursor to collect
    // every active workspace instead of silently dropping the tail. The fetch filter
    // has no includeArchived flag in @getpaseo/client 0.21.5; archived workspaces are
    // already excluded server-side, and archiving ones are skipped below.
    // A request that fails outright still fails the call at once; only a request that
    // has not answered when the budget runs out is handled as "not collected".
    const paging = listAllActiveWorkspaces(targetApi, deadline, abort);
    background.paging = paging;
    const [projectsOutcome, workspacePageList] = await Promise.all([
      deadline.race(targetApi.projects.list()).then(
        (value) => ({ ok: true as const, value }),
        (error) => {
          if (error instanceof QueryDeadlineExceeded) return { ok: false as const };
          throw error;
        },
      ),
      paging,
    ]);
    if (!projectsOutcome.ok) {
      // Without the project list there is nothing to choose a location from, so an empty
      // list must not be returned as if the host had no projects.
      return {
        isError: true,
        text: `查询目标主机 "${hostLabel}" (${resolvedServerId}) 的项目列表在 ${timeoutMs} 毫秒内未返回，已停止等待。${retryHint(timeoutMs)}`,
      };
    }
    const projectsResult = projectsOutcome.value;
    const workspaceEntries = workspacePageList.entries;

    const activeByProject = new Map<string, ActiveWorkspaceSummary[]>();
    const knownProjectIds = new Set(projectsResult.projects.map((project) => project.projectId));
    // Projectless workspaces (a capability-gated feature of versions after Paseo 0.21.6, not included as of 0.21.6; see WorkspaceEntryLike)
    // have no projectId to group by; report them separately instead of keying a Map by
    // null/undefined or silently dropping them. A non-null projectId that projects.list() does
    // not return (a project removed while its workspaces keep the stale id) would be grouped
    // under a project that is never rendered, so it is reported with the projects-less
    // workspaces and tagged with the id instead of vanishing from this read-only listing.
    const projectlessWorkspaces: ActiveWorkspaceSummary[] = [];
    for (const entry of workspaceEntries) {
      if (entry.internal === true || entry.archivingAt) continue;
      const summary: ActiveWorkspaceSummary = {
        workspaceId: entry.id,
        title: firstNonBlank(entry.title, entry.name, entry.id),
        cwd: workspaceCwd(entry),
      };
      if (entry.projectId == null) {
        projectlessWorkspaces.push(summary);
        continue;
      }
      if (!knownProjectIds.has(entry.projectId)) {
        projectlessWorkspaces.push({ ...summary, orphanProjectId: entry.projectId });
        continue;
      }
      const list = activeByProject.get(entry.projectId) ?? [];
      list.push(summary);
      activeByProject.set(entry.projectId, list);
    }

    const projects: ProjectSummary[] = projectsResult.projects.map((project) => ({
      projectId: project.projectId,
      displayName: projectDisplayName(project),
      rootPath: project.projectRootPath,
      activeWorkspaces: activeByProject.get(project.projectId) ?? [],
    }));

    const configuredFallbackDir =
      resolvedServerId === selfServerId
        ? settings.controllerFallbackProjectDir
        : (settings.targetHosts.find((host) => host.serverId === resolvedServerId)?.fallbackProjectDir ?? "");

    const warnings: string[] = [];
    if (workspacePageList.warning) warnings.push(workspacePageList.warning);
    if (projects.length === 0 && projectlessWorkspaces.length === 0) {
      // A-P1-1 mitigation: an empty listing is not proof that the host has no active work.
      warnings.push("本次未返回任何项目或无项目工作区。若目标宿主已启用无项目工作区（Paseo 0.21.6 之后的版本〔截至 0.21.6 尚未包含〕的能力门控特性）而插件 SDK 尚未声明 projectless_workspaces 能力，列表可能不含无项目工作区；请调用 list_hosts 核对主机状态并向用户确认，不要据此断定主机没有活跃工作区。");
    }
    const payload = {
      serverId: resolvedServerId,
      hostLabel,
      isSelf: resolvedServerId === selfServerId,
      projects,
      projectlessWorkspaces,
      recommendedFallback: computeRecommendedFallback(projectsResult.projects, configuredFallbackDir),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
  } catch (err) {
    // A1: a host cancellation propagates to execute, which reports it and releases
    // the remote client in the finally below — never a partial payload.
    if (err instanceof QueryCancelled) throw err;
    // A-P2-2: projects.list (or a page request) failed outright; stop the background paging
    // before it can issue another request outside the shared budget. execute's finally then
    // waits for the in-flight page to settle under the still-live deadline.
    abort.aborted = true;
    return {
      isError: true,
      text: `查询目标主机 "${hostLabel}" (${resolvedServerId}) 的项目失败：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (remoteApi) {
      await remoteApi.dispose();
    }
  }
}
