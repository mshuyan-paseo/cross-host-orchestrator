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
 * The public Paseo 0.22.4 SDK (`context.paseo.hosts.client(serverId)`) exposes
 * `agents.ref(id).refresh()/archive()` and `workspaces.ref(id).refresh()` /
 * `workspaces.archive(id, { force })`, so these tools archive remote sessions/workspaces
 * natively — replacing the measured double-failure workaround where a remote executor
 * self-archived through a `Start-Process` delayed background script (restricted sandboxes
 * block the named pipe with `connect EPERM`, and the parent pwsh exit kills the child).
 *
 * Single public contract: `cancelAgent` lives only on the internal DaemonClientCore, NOT
 * on the public PaseoApi, so it is never used here. Soft archive only — never hard delete.
 * Dispatch 240-L: session archive resolves the caller's id/prefix/title to the canonical
 * `agent.id` first and uses that id for the post-resolution self guard, the archive call and
 * every report; an archive error (never cancellation/timeout) is reconciled by exactly one
 * authoritative refresh within the remaining budget and never by retrying the archive.
 * Workspace archive no longer accepts `force`: it always calls the host with `force: false`
 * so the host re-checks at archive time; blocking results are reported for the user to decide.
 *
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
        // R239 follow-up (P-1): immutable created_at ascending sort keeps the fail-closed active
        // session guard from drifting under 0.23.1's default updated_at DESC keyset.
        sort: [{ key: "created_at", direction: "asc" }],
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

const SELF_ARCHIVE_REFUSAL =
  "禁止归档主控自身会话（自归档会中断当前任务且无法回报结果）。请只归档本任务派出的执行会话；本会话的回收由上层主控或用户处理。";

/**
 * Soft-archive one agent on the local or a registered online remote host through the
 * public SDK. Guards: never self-archive the calling controller (checked on the raw exact
 * id before any request AND again on the canonical id returned by refresh); idempotent on an
 * already-archived agent; running/initializing refused unless allowRunning:true.
 */
export function createArchiveRemoteAgentTool({ timeoutMs = defaultArchiveTimeoutMs }: RemoteArchiveToolOptions = {}) {
  return defineAgentTool({
    name: "archive_remote_agent",
    title: "软归档本机或远端执行会话",
    description:
      "软归档本机或指定在线远端主机上的一个执行会话（仅软删除、绝不硬删，历史记录保留；服务端自动取消在途回合）。省略 serverId 作用于本机；传 serverId 须为已登记且在线的远端主机。输入 agentId 可为完整 id、唯一短前缀或唯一标题：先 refresh 由宿主解析为规范完整 id，之后的自归档判定、归档调用与全部回报一律使用该规范 id（绝不用原始输入归档或回报）。已归档幂等返回；状态为 running/initializing 时默认拒绝，确认该会话不再需要后传 allowRunning: true；解析后的规范 id 若为主控自身一律拒绝归档。上游限制：状态检查与归档之间仍有时间窗口，公开 SDK 没有条件归档接口，无法保证原子性。归档调用抛出非取消、非超时的错误时，在剩余预算内 refresh 复查一次：若复查快照的 archivedAt 已写入（非空字符串）则按成功返回，并附经脱敏的 hostWarning（说明宿主清理阶段报过错、进程是否残留未经核实）；若复查仍返回 live 会话但 archivedAt 为 null，绝不据此断言未归档——运行时仍在且持久化归档状态可能已提交（状态未知/不一致），工具仍报失败、保留原始脱敏错误且不自动重试，请核实后再决定后续操作；复查无快照、失败或超时同样报失败并说明状态未知。绝不自动重试归档。会话不存在、主机未登记或离线均返回清晰中文错误。整次调用共享一个时间预算（默认 25 秒，严格低于宿主 30 秒 RPC 上限），超时或宿主取消即止并释放远端连接。",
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
          return { isError: true, text: SELF_ARCHIVE_REFUSAL };
        }
        const resolutionHandle = targetApi.agents.ref(input.agentId);
        const refetched: AgentRefetchLike = await deadline.race(resolutionHandle.refresh());
        if (!refetched?.agent) {
          return {
            isError: true,
            text: `目标会话 "${input.agentId}" 在主机 "${hostLabel}" (${resolvedServerId}) 上不存在或已被删除。请用 list_agents 核对 agentId，不要猜测。`,
          };
        }
        const agent = refetched.agent;
        // The host resolves a full id, a unique short prefix or a unique title in refresh().
        // Everything after resolution is keyed by the authoritative canonical id returned there:
        // a raw prefix/title can never bypass the self guard and can never address archive().
        const canonicalAgentId = agent.id;
        if (isSelf && canonicalAgentId === context.agent.id) {
          return { isError: true, text: SELF_ARCHIVE_REFUSAL };
        }
        if (agent.archivedAt != null) {
          const payload = {
            ok: true,
            alreadyArchived: true,
            archivedAt: agent.archivedAt,
            serverId: resolvedServerId,
            hostLabel,
            agentId: canonicalAgentId,
          };
          return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
        }
        if ((agent.status === "running" || agent.status === "initializing") && input.allowRunning !== true) {
          return {
            isError: true,
            text: `目标会话 "${canonicalAgentId}" 当前状态为 ${agent.status}，默认拒绝归档以免中断在途任务。确认该会话不再需要后，传 allowRunning: true 重试。`,
          };
        }
        // Paseo 0.22.4 agents.ref(id) binds the id on the handle; archiveAgentForClient does
        // not resolve prefixes/titles. Reuse the resolving handle only when it already is canonical.
        const handle = canonicalAgentId === input.agentId ? resolutionHandle : targetApi.agents.ref(canonicalAgentId);
        // Soft archive only: the public SDK archive() cancels any in-flight turn server-side
        // and keeps the history. Never a hard delete (kill_agent / agent delete).
        let archived: Awaited<ReturnType<typeof handle.archive>>;
        try {
          archived = await deadline.race(handle.archive());
        } catch (archiveError) {
          // Cancellation and budget exhaustion keep their own contract: no reconciliation.
          if (archiveError instanceof QueryCancelled || archiveError instanceof QueryDeadlineExceeded) throw archiveError;
          const originalError = sanitizeErrorText(archiveError);
          // Host order (agent-manager 0.22.4): archivedAt is persisted BEFORE closeAgentRuntime.
          // A cleanup-stage throw can therefore leave the archive committed. Ask the authority
          // exactly once within the remaining shared budget; never retry archive() itself.
          let rechecked: AgentRefetchLike;
          try {
            rechecked = await deadline.race(handle.refresh());
          } catch (recheckError) {
            if (recheckError instanceof QueryCancelled) throw recheckError;
            const recheckNote =
              recheckError instanceof QueryDeadlineExceeded
                ? "复查在剩余预算内未返回"
                : `复查失败：${sanitizeErrorText(recheckError)}`;
            return {
              isError: true,
              text: `归档会话 "${canonicalAgentId}" 失败：${originalError}。随后${recheckNote}，无法确认 archivedAt 是否已写入，归档结果未知；未自动重试归档，请先用 list_agents 或 get_agent_status 核实后再决定是否重试。`,
            };
          }
          const recheckedAgent = rechecked?.agent;
          const recheckedArchivedAt = recheckedAgent?.archivedAt;
          if (typeof recheckedArchivedAt !== "string" || recheckedArchivedAt.length === 0) {
            // A live projection still showing archivedAt=null does NOT prove the archive was not
            // persisted: host 0.22.4 persists archivedAt BEFORE closing the runtime, and if close
            // throws before the live entry is removed the projection stays stale while the
            // persisted archive may already be committed. Report the honest unknown/inconsistent
            // state instead of asserting "not written / not effective".
            const stateNote = recheckedAgent
              ? "复查仍返回该 live 会话且 archivedAt 为 null：归档调用报错，运行时仍在且持久化归档状态可能已提交（状态未知/不一致）"
              : "复查未能读到会话快照，无法确认运行时是否仍在或持久化归档状态是否已写入（状态未知）";
            return {
              isError: true,
              text: `归档会话 "${canonicalAgentId}" 失败：${originalError}。${stateNote}；工具未自动重试归档，请核实后再决定后续操作。`,
            };
          }
          const hostWarning = `宿主在归档后的清理阶段报错：${originalError}。随后复查确认 archivedAt 已写入，归档已生效；工具没有自动重试归档。进程是否仍有残留未经核实，请在目标主机上按需确认。`;
          const payload = {
            ok: true,
            alreadyArchived: false,
            archivedAt: recheckedArchivedAt,
            serverId: resolvedServerId,
            hostLabel,
            agentId: canonicalAgentId,
            previousStatus: agent.status,
            hostWarning,
          };
          return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
        }
        const payload = {
          ok: true,
          alreadyArchived: false,
          archivedAt: archived.archivedAt,
          serverId: resolvedServerId,
          hostLabel,
          agentId: canonicalAgentId,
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
 * any active session is refused before calling the host. The tool accepts no `force` input
 * and always calls `workspaces.archive(id, { force: false })`, so the host performs its own
 * archive-time re-check; blocking warnings/errors are returned honestly with no automatic
 * retry, and any force decision belongs to the user in the Paseo UI.
 */
export function createArchiveRemoteWorkspaceTool({ timeoutMs = defaultArchiveTimeoutMs }: RemoteArchiveToolOptions = {}) {
  return defineAgentTool({
    name: "archive_remote_workspace",
    title: "软归档本机或远端工作区",
    description:
      "软归档本机或指定在线远端主机上的一个工作区（仅软删除，local 隔离不删本地磁盘目录）。本工具不接受 `force` 参数，始终以 `force: false`（非强制）调用宿主，不提供强制归档。归档前先全分页实时核查该工作区活跃会话数（includeArchived: false、includeBackground: true）：活跃会话数 > 0 一律拒绝并附会话清单；任何分页截断、重复游标、超时或请求报错一律 fail-closed 放弃归档。宿主在真正归档时还会自行复核：运行中会话（lifecycle 为 running、有在途回合或待认领回合）、Paseo 管理 worktree 的未提交改动、受管非空目录以及检查本身失败等都会阻断；初查之后才出现的运行中会话即由宿主在此拦下，工具把宿主的 warnings/error 脱敏后如实返回完整结构化结果，绝不自动重试，也绝不强制。两道核查并非原子、之间仍有窗口：初查通过后新出现且宿主复核时已空闲的会话不会触发运行中检查，会随工作区一起被归档；宿主复核通过后到实际回收之间新启动的运行中会话也不保证拦住，本工具不宣称原子性。如确有阻断、确需强制归档，只能由用户在 Paseo 界面自行决定，本工具不提供强制路径，也不自动改用强制重试。真实 Paseo 0.22.4 公开 SDK 的 workspaces.ref().refresh() 只查活跃工作区列表：返回空表示目标不在活跃列表（不存在或已被归档，两者无法区分），工具以 ok:false / reason:missing_or_archived 的结构化错误清晰回报，绝不误报已归档成功、也不自动重发归档。整次调用共享一个时间预算（默认 25 秒，严格低于宿主 30 秒 RPC 上限），超时或宿主取消即止并释放远端连接。",
    input: z.object({
      serverId: z.string().trim().min(1).optional(),
      workspaceId: z.string().trim().min(1),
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
            text: `工作区 "${input.workspaceId}" 在主机 "${hostLabel}" (${resolvedServerId}) 仍有 ${listing.agents.length} 个活跃会话，禁止归档（本工具始终非强制且不提供强制归档）。请先归档或迁移这些会话：${JSON.stringify(listing.agents)}。`,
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
        // Dispatch 240-L: no force input at all. The host's own non-forced safety checks run
        // again at archive time; the reported `forced` is therefore always false.
        const forced = false;
        const outcome = await deadline.race(targetApi.workspaces.archive(input.workspaceId, { force: forced }));
        if (outcome.archivedAt === null) {
          // Blocked by the host's own re-check (warnings, e.g. a session that started running
          // in the window, uncommitted worktree changes, non-empty managed directory) or failed
          // (error): report the FULL structured result and never retry. Forcing past such a
          // block is a user decision made in the Paseo UI, not a tool decision.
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
            text: `归档工作区 "${input.workspaceId}" 未执行（宿主拒绝或失败）：${detail}。本工具不接受 force 参数且绝不自动重试；如确需强制归档，只能由用户在 Paseo 界面自行决定。`,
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
