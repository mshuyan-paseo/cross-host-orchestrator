import { defineAgentTool, type AgentToolContext, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  QueryDeadline,
  QueryCancelled,
  QueryDeadlineExceeded,
  firstNonBlank,
  resolveTargetHost,
  cancelledResult,
  retryHintFor,
  type PaseoApiLike,
} from "./target-host-client.ts";
import { sanitizeArchiveWarning, sanitizeErrorText } from "./sanitize.ts";

/**
 * Native cross-host soft-archive tools (dispatch 106-B).
 *
 * Paseo's built-in MCP `archive_agent` / `archive_workspace` only act on the local host.
 * The public Paseo 0.22.2 SDK (`context.paseo.hosts.client(serverId)`) DOES expose
 * `agents.ref(id).refresh()/archive()` and `workspaces.ref(id).refresh()` /
 * `workspaces.archive(id, { force })`, so these tools archive remote sessions/workspaces
 * natively — replacing the measured double-failure workaround where a remote executor
 * self-archived through a `Start-Process` delayed background script (restricted sandboxes
 * block the named pipe with `connect EPERM`, and the parent pwsh exit kills the child).
 *
 * Single public contract: `cancelAgent` lives only on the internal DaemonClientCore, NOT
 * on the public PaseoApi, so it is never used here. Soft archive only — never hard delete.
 * Every call shares ONE budget (default 25s, strictly below the host's 30s RPC cap),
 * consumes the official `context.signal` cancellation channel, and releases the remote
 * client in a finally (exactly once, including a client that answers after the deadline).
 */

/** Whole-call budget of one archive call; strictly below the host's 30s RPC limit. */
const defaultArchiveTimeoutMs = 25_000;

export interface RemoteArchiveToolOptions {
  /**
   * Budget for one whole call, shared by every request it makes to the local or a remote
   * host. Injected by tests; the default stays strictly below the host's 30s RPC cap.
   */
  timeoutMs?: number;
}

type AgentHandleLike = ReturnType<PaseoApiLike["agents"]["ref"]>;
type AgentRefetchLike = Awaited<ReturnType<AgentHandleLike["refresh"]>>;
type AgentListEntryLike = Awaited<ReturnType<PaseoApiLike["agents"]["list"]>>["entries"][number];
type WorkspaceHandleLike = ReturnType<PaseoApiLike["workspaces"]["ref"]>;
/**
 * CHO-02: real Paseo 0.22.4 `workspaces.ref(id).refresh()` looks the id up in
 * the ACTIVE workspace list only and returns `PaseoWorkspace | null`. An
 * archived workspace therefore returns null, and the protocol descriptor
 * (`WorkspaceDescriptorPayload`) has no `archivedAt` field (only `archivingAt`).
 * There is no observable "already archived" snapshot to branch on: null means
 * "not in the active list" (missing OR already archived — indistinguishable).
 */
type WorkspaceSnapshotLike = NonNullable<Awaited<ReturnType<WorkspaceHandleLike["refresh"]>>>;

interface ActiveAgentSummary {
  id: string;
  title: string;
  status: AgentListEntryLike["agent"]["status"];
}

/** Agents per page; mirrors the server-side default page.limit of 200. */
const agentPageLimit = 200;
/** Defensive bound for a misbehaving cursor; reaching it means the listing is incomplete. */
const agentPageCap = 1000;

interface ArchiveTarget {
  targetApi: PaseoApiLike;
  resolvedServerId: string;
  hostLabel: string;
  isSelf: boolean;
}

/**
 * Shared scaffolding of both archive tools: pre-cancel check, one deadline wired to the
 * official signal, host resolution through the shared authority, and exactly-once remote
 * release in a finally. Cancellation and budget exhaustion never leave a connection open.
 */
async function runArchiveCall(
  serverId: string | undefined,
  context: AgentToolContext,
  timeoutMs: number,
  toolName: string,
  run: (target: ArchiveTarget, deadline: QueryDeadline) => Promise<AgentToolResult>,
): Promise<AgentToolResult> {
  const signal = context.signal;
  if (signal?.aborted) return cancelledResult();
  const deadline = new QueryDeadline(timeoutMs, signal);
  try {
    const outcome = await resolveTargetHost({ serverId, context, deadline, retryHint: retryHintFor(toolName, timeoutMs) });
    if (!outcome.ok) return outcome.result;
    const { isSelf, resolvedServerId, hostLabel, targetApi, release } = outcome.connection;
    try {
      const result = await run({ targetApi, resolvedServerId, hostLabel, isSelf }, deadline);
      if (signal?.aborted) return cancelledResult();
      return result;
    } finally {
      await release();
    }
  } catch (err) {
    if (err instanceof QueryCancelled) return cancelledResult();
    if (err instanceof QueryDeadlineExceeded) {
      return {
        isError: true,
        text: `归档操作在 ${timeoutMs} 毫秒预算内未完成，已停止等待并释放远端连接。${retryHintFor(toolName, timeoutMs)}`,
      };
    }
    return { isError: true, text: `归档操作失败：${sanitizeErrorText(err)}` };
  } finally {
    deadline.dispose();
  }
}

/**
 * Full-cursor active-agent listing for the zero-active guard. FAIL-CLOSED: any repeated
 * cursor, page-cap exhaustion, timeout or request error refuses the archive — an incomplete
 * listing is never treated as "no active sessions".
 */
async function listActiveAgentsFailClosed(
  api: PaseoApiLike,
  workspaceId: string,
  deadline: QueryDeadline,
  timeoutMs: number,
  toolName: string,
): Promise<{ ok: true; agents: ActiveAgentSummary[] } | { ok: false; result: AgentToolResult }> {
  const agents: ActiveAgentSummary[] = [];
  const requested = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < agentPageCap; page++) {
    let result;
    try {
      result = await deadline.race(api.agents.list({
        filter: { workspaceId, includeArchived: false, includeBackground: true },
        page: { limit: agentPageLimit, ...(cursor ? { cursor } : {}) },
      }));
    } catch (err) {
      if (err instanceof QueryCancelled) throw err;
      if (err instanceof QueryDeadlineExceeded) {
        return {
          ok: false,
          result: {
            isError: true,
            text: `核查工作区 "${workspaceId}" 活跃会话的分页列表在 ${timeoutMs} 毫秒内未完整返回，已放弃归档（fail-closed：列表不完整时绝不归档）。${retryHintFor(toolName, timeoutMs)}`,
          },
        };
      }
      return {
        ok: false,
        result: {
          isError: true,
          text: `核查工作区 "${workspaceId}" 活跃会话失败：${sanitizeErrorText(err)}。未完成完整核查前不归档（fail-closed）。`,
        },
      };
    }
    for (const entry of result.entries) {
      agents.push({
        id: entry.agent.id,
        title: firstNonBlank(entry.agent.title, entry.agent.id),
        status: entry.agent.status,
      });
    }
    const next = result.pageInfo?.nextCursor;
    if (!result.pageInfo?.hasMore || !next) return { ok: true, agents };
    if (requested.has(next)) {
      return {
        ok: false,
        result: {
          isError: true,
          text: `核查工作区 "${workspaceId}" 活跃会话时，第 ${page + 1} 页后返回了重复的分页游标，列表可能不完整，已放弃归档（fail-closed）。`,
        },
      };
    }
    requested.add(next);
    cursor = next;
  }
  return {
    ok: false,
    result: {
      isError: true,
      text: `核查工作区 "${workspaceId}" 活跃会话的分页超过 ${agentPageCap} 页仍未结束，列表可能不完整，已放弃归档（fail-closed）。`,
    },
  };
}

/**
 * Soft-archive one agent on the local or a registered online remote host through the
 * public SDK. Guards: never self-archive the calling controller; idempotent on an
 * already-archived agent; running/initializing refused unless allowRunning:true.
 */
export function createArchiveRemoteAgentTool({ timeoutMs = defaultArchiveTimeoutMs }: RemoteArchiveToolOptions = {}) {
  return defineAgentTool({
    name: "archive_remote_agent",
    title: "软归档本机或远端执行会话",
    description:
      "软归档本机或指定在线远端主机上的一个执行会话（仅软删除、绝不硬删，历史记录保留；服务端自动取消在途回合）。省略 serverId 作用于本机；传 serverId 须为已登记且在线的远端主机。先 refresh 核查目标：已归档幂等返回；状态为 running/initializing 时默认拒绝，确认该会话不再需要后传 allowRunning: true；禁止归档主控自身会话。会话不存在、主机未登记或离线均返回清晰中文错误。整次调用共享一个时间预算（默认 25 秒，严格低于宿主 30 秒 RPC 上限），超时或宿主取消即止并释放远端连接。",
    input: z.object({
      serverId: z.string().trim().min(1).optional(),
      agentId: z.string().trim().min(1),
      allowRunning: z.boolean().optional(),
    }).strict(),
    async execute(input, context): Promise<AgentToolResult> {
      return runArchiveCall(input.serverId, context, timeoutMs, "archive_remote_agent", async ({ targetApi, resolvedServerId, hostLabel, isSelf }, deadline) => {
        // Fail-closed self guard: archiving the calling controller would cut off its own
        // turn and report path. Checked before any request to the target.
        if (isSelf && input.agentId === context.agent.id) {
          return {
            isError: true,
            text: "禁止归档主控自身会话（自归档会中断当前任务且无法回报结果）。请只归档本任务派出的执行会话；本会话的回收由上层主控或用户处理。",
          };
        }
        const handle = targetApi.agents.ref(input.agentId);
        const refetched: AgentRefetchLike = await deadline.race(handle.refresh());
        if (!refetched) {
          return {
            isError: true,
            text: `目标会话 "${input.agentId}" 在主机 "${hostLabel}" (${resolvedServerId}) 上不存在或已被删除。请用 list_agents 核对 agentId，不要猜测。`,
          };
        }
        const agent = refetched.agent;
        if (agent.archivedAt != null) {
          const payload = {
            ok: true,
            alreadyArchived: true,
            archivedAt: agent.archivedAt,
            serverId: resolvedServerId,
            hostLabel,
            agentId: input.agentId,
          };
          return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
        }
        if ((agent.status === "running" || agent.status === "initializing") && input.allowRunning !== true) {
          return {
            isError: true,
            text: `目标会话 "${input.agentId}" 当前状态为 ${agent.status}，默认拒绝归档以免中断在途任务。确认该会话不再需要后，传 allowRunning: true 重试。`,
          };
        }
        // Soft archive only: the public SDK archive() cancels any in-flight turn server-side
        // and keeps the history. Never a hard delete (kill_agent / agent delete).
        const archived = await deadline.race(handle.archive());
        const payload = {
          ok: true,
          alreadyArchived: false,
          archivedAt: archived.archivedAt,
          serverId: resolvedServerId,
          hostLabel,
          agentId: input.agentId,
          previousStatus: agent.status,
        };
        return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
      });
    },
  });
}

/**
 * Soft-archive one workspace on the local or a registered online remote host through the
 * public SDK. The full active-agent listing is checked first (fail-closed on any anomaly);
 * any active session forces refusal regardless of force; warnings/error block without an
 * automatic force retry; force:true is passed through only when the caller opts in.
 */
export function createArchiveRemoteWorkspaceTool({ timeoutMs = defaultArchiveTimeoutMs }: RemoteArchiveToolOptions = {}) {
  return defineAgentTool({
    name: "archive_remote_workspace",
    title: "软归档本机或远端工作区",
    description:
      "软归档本机或指定在线远端主机上的一个工作区（仅软删除，local 隔离不删本地磁盘目录）。归档前先全分页实时核查该工作区活跃会话数（includeArchived: false、includeBackground: true）：活跃会话数 > 0 一律拒绝并附会话清单，无论 force 为何值均不可绕过；任何分页截断、重复游标、超时或请求报错一律 fail-closed 放弃归档。默认 force: false：worktree 有未提交改动等 warnings 阻断或返回 error 时如实回报完整结构化结果，绝不自动改用 force: true 重试；force: true 仅在调用方显式传入时透传。真实 Paseo 0.22.4 公开 SDK 的 workspaces.ref().refresh() 只查活跃工作区列表：返回空表示目标不在活跃列表（不存在或已被归档，两者无法区分），工具以 ok:false / reason:missing_or_archived 的结构化错误清晰回报，绝不误报已归档成功、也不自动重发归档。整次调用共享一个时间预算（默认 25 秒，严格低于宿主 30 秒 RPC 上限），超时或宿主取消即止并释放远端连接。",
    input: z.object({
      serverId: z.string().trim().min(1).optional(),
      workspaceId: z.string().trim().min(1),
      force: z.boolean().optional(),
    }).strict(),
    async execute(input, context): Promise<AgentToolResult> {
      return runArchiveCall(input.serverId, context, timeoutMs, "archive_remote_workspace", async ({ targetApi, resolvedServerId, hostLabel }, deadline) => {
        const listing = await listActiveAgentsFailClosed(targetApi, input.workspaceId, deadline, timeoutMs, "archive_remote_workspace");
        if (!listing.ok) return listing.result;
        if (listing.agents.length > 0) {
          const payload = {
            ok: false,
            serverId: resolvedServerId,
            hostLabel,
            workspaceId: input.workspaceId,
            activeAgents: listing.agents,
          };
          return {
            isError: true,
            text: `工作区 "${input.workspaceId}" 在主机 "${hostLabel}" (${resolvedServerId}) 仍有 ${listing.agents.length} 个活跃会话，禁止归档（无论 force 为何值均不可绕过）。请先归档或迁移这些会话：${JSON.stringify(listing.agents)}。`,
            structuredContent: payload,
          };
        }
        const workspace: WorkspaceSnapshotLike | null = await deadline.race(targetApi.workspaces.ref(input.workspaceId).refresh());
        if (!workspace) {
          // CHO-02: real 0.22.4 refresh() returns null for archived workspaces too
          // (active-only lookup; the protocol has no archivedAt and the descriptor
          // cannot distinguish archived from missing). Report the honest structured
          // not-active error; never promise an unreachable alreadyArchived success.
          const payload = {
            ok: false,
            reason: "missing_or_archived",
            serverId: resolvedServerId,
            hostLabel,
            workspaceId: input.workspaceId,
          };
          return {
            isError: true,
            text: `目标工作区 "${input.workspaceId}" 不在主机 "${hostLabel}" (${resolvedServerId}) 的活跃工作区列表中，可能不存在或已被归档（公开 SDK 的 refresh 只查询活跃工作区，两者无法区分）。请用 list_workspaces 核实该 workspaceId 与归档状态，不要猜测或盲目重试归档。`,
            structuredContent: payload,
          };
        }
        const forced = input.force === true;
        const outcome = await deadline.race(targetApi.workspaces.archive(input.workspaceId, { force: forced }));
        if (outcome.archivedAt === null) {
          // Blocked (warnings) or failed (error): report the FULL structured result and
          // never retry with force on our own — forcing past uncommitted worktree changes
          // is a user decision, not a tool decision.
          // Dispatch 109-B (F1): structuredContent is a host-facing exit too — error and
          // every warning string go through the same redaction authority as the text exit
          // BEFORE they reach the payload; code/plugin/numeric/boolean structure stays intact.
          const safeError = outcome.error ? sanitizeErrorText(outcome.error) : outcome.error;
          const safeWarnings = (outcome.warnings ?? []).map(sanitizeArchiveWarning);
          const payload = {
            ok: false,
            serverId: resolvedServerId,
            hostLabel,
            workspaceId: input.workspaceId,
            archivedAt: null,
            error: safeError,
            warnings: safeWarnings,
            forced,
          };
          const detail = outcome.error
            ? safeError
            : `存在 ${safeWarnings.length} 条阻断警告（详见 structuredContent.warnings）`;
          return {
            isError: true,
            text: `归档工作区 "${input.workspaceId}" 未执行：${detail}。严禁自动改用 force: true 重试；如确需强制归档，须向用户说明风险并由用户显式决定。`,
            structuredContent: payload,
          };
        }
        const payload = {
          ok: true,
          serverId: resolvedServerId,
          hostLabel,
          workspaceId: input.workspaceId,
          archivedAt: outcome.archivedAt,
          forced,
        };
        return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
      });
    },
  });
}
