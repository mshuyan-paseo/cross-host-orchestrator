import type { AgentToolResult } from "@getpaseo/plugin/server";
import type { PaseoApiLike } from "./target-host-client.ts";
import { QueryCancelled, QueryDeadlineExceeded, firstNonBlank, retryHintFor, type QueryDeadline } from "./target-host-client.ts";
import { sanitizeErrorText } from "./sanitize.ts";

/**
 * R252 (REQ-38) — shared fail-closed active-session pagination guard.
 *
 * Extracted from `server/remote-archive-tools.ts` so the manual remote workspace archive tool and
 * the automatic managed-workspace reclaim engine share ONE authority. Both must prove a workspace
 * has zero active sessions before archiving, so every incomplete/malformed answer is a refusal:
 *  - `result` must be a non-null non-array object and `result.entries` a real array;
 *  - `pageInfo` must be a non-null non-array object with boolean `hasMore`;
 *  - `hasMore === true` requires a string `nextCursor` that still has content after stripping all
 *    Unicode White_Space / Cf / U+180E characters. The raw cursor is passed through untrimmed;
 *  - repeated cursors, blank/missing cursors, the page cap, timeouts and request errors all fail
 *    closed. Agents are deduplicated by `agent.id` so a repeated row is never double-counted.
 *
 * Every request pins `filter: { workspaceId, includeArchived: false, includeBackground: true }`
 * and the immutable `created_at asc` sort (R239 follow-up P-1: 0.23.1 keyset pagination must not
 * drift under a mutating updated_at order).
 */

type AgentListEntryLike = Awaited<ReturnType<PaseoApiLike["agents"]["list"]>>["entries"][number];

export interface ActiveAgentSummary {
  id: string;
  title: string;
  status: AgentListEntryLike["agent"]["status"];
}

/** Agents per page; mirrors the server-side default page.limit of 200. */
export const ACTIVE_AGENT_PAGE_LIMIT = 200;
/** Defensive bound for a misbehaving cursor; reaching it means the listing is incomplete. */
export const ACTIVE_AGENT_PAGE_CAP = 1000;

export type ActiveAgentsFailureCode =
  | "malformed-result"
  | "malformed-entries"
  | "malformed-entry"
  | "malformed-page-info"
  | "malformed-has-more"
  | "missing-cursor"
  | "blank-cursor"
  | "repeated-cursor"
  | "page-cap"
  | "timeout"
  | "error";

export type ActiveAgentsFailClosedResult =
  | { ok: true; agents: ActiveAgentSummary[] }
  | { ok: false; code: ActiveAgentsFailureCode; message: string; result: AgentToolResult };

const CURSOR_STRIP_RE = /[\p{White_Space}\p{Cf}\u180E]+/gu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function failClosed(
  workspaceId: string,
  code: ActiveAgentsFailureCode,
  message: string,
): ActiveAgentsFailClosedResult {
  return {
    ok: false,
    code,
    message,
    result: { isError: true, text: message },
  };
}

/**
 * Full-cursor active-agent listing for the zero-active guard. FAIL-CLOSED: any repeated cursor,
 * page-cap exhaustion, malformed result/pageInfo/cursor, timeout or request error refuses the
 * archive — an incomplete listing is never treated as "no active sessions".
 */
export async function listActiveAgentsFailClosed(
  api: PaseoApiLike,
  workspaceId: string,
  deadline: QueryDeadline,
  timeoutMs: number,
  toolName: string,
): Promise<ActiveAgentsFailClosedResult> {
  const agents: ActiveAgentSummary[] = [];
  const seenAgentIds = new Set<string>();
  const requested = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < ACTIVE_AGENT_PAGE_CAP; page += 1) {
    let rawResult: unknown;
    try {
      rawResult = await deadline.race(api.agents.list({
        filter: { workspaceId, includeArchived: false, includeBackground: true },
        // R239 follow-up (P-1): immutable created_at ascending sort keeps the fail-closed active
        // session guard from drifting under 0.23.1's default updated_at DESC keyset.
        sort: [{ key: "created_at", direction: "asc" }],
        page: { limit: ACTIVE_AGENT_PAGE_LIMIT, ...(cursor !== undefined ? { cursor } : {}) },
      }));
    } catch (err) {
      if (err instanceof QueryCancelled) throw err;
      if (err instanceof QueryDeadlineExceeded) {
        return failClosed(
          workspaceId,
          "timeout",
          `核查工作区 "${workspaceId}" 活跃会话的分页列表在 ${timeoutMs} 毫秒内未完整返回，已放弃归档（fail-closed：列表不完整时绝不归档）。${retryHintFor(toolName, timeoutMs)}`,
        );
      }
      return failClosed(
        workspaceId,
        "error",
        `核查工作区 "${workspaceId}" 活跃会话失败：${sanitizeErrorText(err)}。未完成完整核查前不归档（fail-closed）。`,
      );
    }

    if (!isRecord(rawResult)) {
      return failClosed(
        workspaceId,
        "malformed-result",
        `核查工作区 "${workspaceId}" 活跃会话失败：宿主返回的分页结果格式异常（结果不是对象），列表不完整，已放弃归档（fail-closed）。`,
      );
    }
    if (!Array.isArray(rawResult.entries)) {
      return failClosed(
        workspaceId,
        "malformed-entries",
        `核查工作区 "${workspaceId}" 活跃会话失败：宿主返回的分页结果缺少有效的 entries 数组，列表不完整，已放弃归档（fail-closed）。`,
      );
    }
    const pageInfo = rawResult.pageInfo;
    if (!isRecord(pageInfo)) {
      return failClosed(
        workspaceId,
        "malformed-page-info",
        `核查工作区 "${workspaceId}" 活跃会话失败：宿主返回的分页信息 pageInfo 缺失或不是对象，列表不完整，已放弃归档（fail-closed）。`,
      );
    }
    if (typeof pageInfo.hasMore !== "boolean") {
      return failClosed(
        workspaceId,
        "malformed-has-more",
        `核查工作区 "${workspaceId}" 活跃会话失败：宿主返回的分页信息 hasMore 不是布尔值，列表不完整，已放弃归档（fail-closed）。`,
      );
    }

    for (const rawEntry of rawResult.entries as unknown[]) {
      const entry = isRecord(rawEntry) ? rawEntry : null;
      const agent = entry && isRecord(entry.agent) ? entry.agent : null;
      if (!agent || typeof agent.id !== "string" || agent.id.trim().length === 0) {
        return failClosed(
          workspaceId,
          "malformed-entry",
          `核查工作区 "${workspaceId}" 活跃会话失败：宿主返回的分页条目格式异常（缺少有效的会话 id），列表不完整，已放弃归档（fail-closed）。`,
        );
      }
      const id = agent.id;
      if (seenAgentIds.has(id)) continue;
      seenAgentIds.add(id);
      agents.push({
        id,
        title: firstNonBlank(typeof agent.title === "string" ? agent.title : undefined, id),
        status: agent.status as ActiveAgentSummary["status"],
      });
    }

    if (pageInfo.hasMore === false) return { ok: true, agents };
    const next = pageInfo.nextCursor;
    if (next === undefined || next === null) {
      return failClosed(
        workspaceId,
        "missing-cursor",
        `核查工作区 "${workspaceId}" 活跃会话时，第 ${page + 1} 页声明还有更多但未返回有效的分页游标，列表可能不完整，已放弃归档（fail-closed）。`,
      );
    }
    if (typeof next !== "string") {
      return failClosed(
        workspaceId,
        "blank-cursor",
        `核查工作区 "${workspaceId}" 活跃会话时，第 ${page + 1} 页声明的分页游标不是字符串，列表可能不完整，已放弃归档（fail-closed）。`,
      );
    }
    if (next.replace(CURSOR_STRIP_RE, "").length === 0) {
      return failClosed(
        workspaceId,
        "blank-cursor",
        `核查工作区 "${workspaceId}" 活跃会话时，第 ${page + 1} 页声明的分页游标剥离空白与格式字符后为空，列表可能不完整，已放弃归档（fail-closed）。`,
      );
    }
    if (requested.has(next)) {
      return failClosed(
        workspaceId,
        "repeated-cursor",
        `核查工作区 "${workspaceId}" 活跃会话时，第 ${page + 1} 页后返回了重复的分页游标，列表可能不完整，已放弃归档（fail-closed）。`,
      );
    }
    requested.add(next);
    cursor = next;
  }
  return failClosed(
    workspaceId,
    "page-cap",
    `核查工作区 "${workspaceId}" 活跃会话的分页超过 ${ACTIVE_AGENT_PAGE_CAP} 页仍未结束，列表可能不完整，已放弃归档（fail-closed）。`,
  );
}
