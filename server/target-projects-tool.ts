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
type WorkspaceEntryLike = Awaited<ReturnType<PaseoApiLike["workspaces"]["list"]>>["entries"][number];

export interface ListTargetProjectsToolOptions {
  /** Reads the latest settings at call time so edits apply without a restart. */
  getSettings: () => CrossHostOrchestratorSettingsValues;
}

interface ActiveWorkspaceSummary {
  workspaceId: string;
  title: string;
  cwd: string;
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

/** Unifies slashes, drops trailing slashes, and compares case-insensitively (drive letters included). */
function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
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
  return entry.workspaceDirectory ?? entry.project?.checkout?.cwd ?? entry.projectRootPath;
}

/**
 * Follows the workspace list cursor until the host reports no more pages, so a host with
 * more than one page of active workspaces is not truncated. The server defaults page.limit
 * to 200; the defensive page cap (1000 pages) only guards against a misbehaving cursor.
 */
async function listAllActiveWorkspaces(api: PaseoApiLike): Promise<WorkspaceEntryLike[]> {
  const entries: WorkspaceEntryLike[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const result = await api.workspaces.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    entries.push(...result.entries);
    const next = result.pageInfo?.nextCursor;
    if (!result.pageInfo?.hasMore || !next) break;
    cursor = next;
  }
  return entries;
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
export function createListTargetProjectsTool({ getSettings }: ListTargetProjectsToolOptions) {
  return defineAgentTool({
    name: "list_target_projects",
    title: "列出目标主机项目与兜底目录",
    description:
      "只读列出本机或指定在线远端主机的全部已登记 Paseo 项目（含空项目）与活跃工作区，并基于当前主控配置返回推荐的「杂项」兜底目录，供跨主机派单前选址。省略 serverId 查询本机；传 serverId 查询已登记且在线的远端主机。不会修改任何数据。",
    input: z.object({
      serverId: z.string().trim().min(1).optional(),
    }),
    async execute(input, context): Promise<AgentToolResult> {
      const settings = getSettings();
      let directory: HostDirectoryLike;
      try {
        directory = await context.paseo.hosts.list();
      } catch (err) {
        return {
          isError: true,
          text: `读取主机目录失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }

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
        try {
          remoteApi = await context.paseo.hosts.client(requestedServerId);
        } catch (err) {
          return {
            isError: true,
            text: `连接目标主机 "${hostLabel}" (${requestedServerId}) 失败：${err instanceof Error ? err.message : String(err)}`,
          };
        }
        targetApi = remoteApi;
      }

      try {
        // projects.list() returns every registered project in one response (the wire
        // ProjectListRequest has no page/cursor, so there is nothing to paginate).
        // workspaces.list() IS paginated (page.limit defaults to 200 server-side and the
        // response carries pageInfo.nextCursor/hasMore), so follow the cursor to collect
        // every active workspace instead of silently dropping the tail. The fetch filter
        // has no includeArchived flag in @getpaseo/client 0.20.3; archived workspaces are
        // already excluded server-side, and archiving ones are skipped below.
        const [projectsResult, workspaceEntries] = await Promise.all([
          targetApi.projects.list(),
          listAllActiveWorkspaces(targetApi),
        ]);

        const activeByProject = new Map<string, ActiveWorkspaceSummary[]>();
        for (const entry of workspaceEntries) {
          if (entry.internal === true || entry.archivingAt) continue;
          const list = activeByProject.get(entry.projectId) ?? [];
          list.push({
            workspaceId: entry.id,
            title: firstNonBlank(entry.title, entry.name, entry.id),
            cwd: workspaceCwd(entry),
          });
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

        const payload = {
          serverId: resolvedServerId,
          hostLabel,
          isSelf: resolvedServerId === selfServerId,
          projects,
          recommendedFallback: computeRecommendedFallback(projectsResult.projects, configuredFallbackDir),
        };
        return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
      } catch (err) {
        return {
          isError: true,
          text: `查询目标主机 "${hostLabel}" (${resolvedServerId}) 的项目失败：${err instanceof Error ? err.message : String(err)}`,
        };
      } finally {
        if (remoteApi) {
          await remoteApi.dispose();
        }
      }
    },
  });
}