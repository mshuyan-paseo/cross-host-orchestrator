import type { AgentToolContext, AgentToolResult } from "@getpaseo/plugin/server";
import { sanitizeErrorText } from "./sanitize.ts";

/**
 * Shared host-connection + single-budget module (dispatch 106-B).
 *
 * Extracted from target-projects-tool.ts so `list_target_projects` and the native remote
 * archive tools share ONE authority for: the whole-call QueryDeadline (complementary to the
 * official `context.signal` cancellation channel), host-directory validation (local /
 * registered online remote / clear Chinese errors for unregistered or offline hosts),
 * remote-client acquisition with exactly-once release (including a client that answers
 * after the deadline), and the sanitized length-capped error-text exit. No copy-paste:
 * every consumer imports from here.
 */

/**
 * The Paseo API surface, derived from the plugin SDK's own tool context type so this
 * module never imports `@getpaseo/client` (a transitive dependency) directly.
 */
export type PaseoApiLike = AgentToolContext["paseo"];
export type HostDirectoryLike = Awaited<ReturnType<PaseoApiLike["hosts"]["list"]>>;

/** A request that had not answered when the call's budget ran out. */
export class QueryDeadlineExceeded extends Error {
  constructor(timeoutMs: number) {
    super(`the query exceeded its ${timeoutMs} ms budget`);
    this.name = "QueryDeadlineExceeded";
  }
}

/** The host cancelled the turn/session (A1): stop at once, never spend the rest of the budget. */
export class QueryCancelled extends Error {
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
 * waiting out the budget against a remote host whose result the host will discard.
 * The budget itself stays: signal and deadline are complementary (Arch-1 C1), and a slow but
 * live link still returns partial results inside the budget.
 */
export class QueryDeadline {
  readonly timeoutMs: number;
  #timer: ReturnType<typeof setTimeout>;
  readonly #deadlineAt: number;
  readonly #controller = new AbortController();
  #expired = false;
  #cancelled = false;
  #waiting = new Set<(error: Error) => void>();
  #signal: AbortSignal | undefined;
  readonly #onAbort = () => {
    this.#cancelled = true;
    this.#controller.abort();
    const error = new QueryCancelled();
    for (const reject of this.#waiting) reject(error);
    this.#waiting.clear();
  };

  constructor(timeoutMs: number, signal?: AbortSignal) {
    this.timeoutMs = timeoutMs;
    this.#deadlineAt = Date.now() + timeoutMs;
    this.#timer = setTimeout(() => {
      this.#expired = true;
      this.#controller.abort();
      const error = new QueryDeadlineExceeded(timeoutMs);
      for (const reject of this.#waiting) reject(error);
      this.#waiting.clear();
    }, timeoutMs);
    // The budget only limits the call; it must not keep the daemon's process alive.
    this.#timer.unref();
    this.#signal = signal;
    if (signal) {
      if (signal.aborted) {
        this.#cancelled = true;
        this.#controller.abort();
      }
      else signal.addEventListener("abort", this.#onAbort, { once: true });
    }
  }

  /** Cooperative cancellation signal for downstream transports (aborts on budget expiry or caller cancel). */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Milliseconds left before this budget expires (0 once expired/cancelled). */
  remainingMs(): number {
    if (this.#expired || this.#cancelled) return 0;
    return Math.max(0, this.#deadlineAt - Date.now());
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

/** Picks the first non-blank string; `??` alone would keep an empty custom name/title/label. */
export function firstNonBlank(...values: (string | null | undefined)[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return "";
}

/** What the caller is told when the host cancelled the turn/session mid-query (A1). */
export function cancelledResult(): AgentToolResult {
  return {
    isError: true,
    text: "查询已被宿主取消（回合取消、会话关闭或插件停用），已停止向目标主机继续请求并释放远端连接。",
  };
}

/** What a caller is told when a step of the query had not finished when the budget ran out. */
export function retryHintFor(toolName: string, timeoutMs: number): string {
  return `请先调用 list_hosts 核对目标主机是否在线，链路恢复后重试 ${toolName}（本次时间预算 ${timeoutMs} 毫秒）。`;
}

/** A resolved target host plus its exactly-once release handle. */
export interface TargetHostConnection {
  isSelf: boolean;
  resolvedServerId: string;
  hostLabel: string;
  targetApi: PaseoApiLike;
  /** Releases the remote client exactly once; a no-op for the local host. Idempotent. */
  release(): Promise<void>;
}

export type ResolveTargetHostOutcome =
  | { ok: true; connection: TargetHostConnection }
  | { ok: false; result: AgentToolResult };

/**
 * Validates the requested host against the local host directory and resolves the API to
 * call: the plugin's own `context.paseo` for the local host, or a freshly acquired remote
 * client for a registered online host. Unregistered / offline / disabled hosts fail with
 * clear Chinese guidance; a connection that has not established inside the shared budget
 * is given up, and a client that answers later is disposed as soon as it arrives (never
 * twice). Host cancellation propagates as `QueryCancelled` so the caller reports it and
 * releases everything in its own finally.
 */
export async function resolveTargetHost({ serverId, context, deadline, retryHint }: {
  serverId: string | undefined;
  context: AgentToolContext;
  deadline: QueryDeadline;
  retryHint: string;
}): Promise<ResolveTargetHostOutcome> {
  const { timeoutMs } = deadline;
  if (context.signal?.aborted) throw new QueryCancelled();
  let directory: HostDirectoryLike;
  try {
    directory = await deadline.race(context.paseo.hosts.list());
  } catch (err) {
    if (err instanceof QueryCancelled) throw err;
    if (err instanceof QueryDeadlineExceeded) {
      return { ok: false, result: { isError: true, text: `读取本机主机目录在 ${timeoutMs} 毫秒内未返回，已停止等待。${retryHint}` } };
    }
    return {
      ok: false,
      result: { isError: true, text: `读取主机目录失败：${sanitizeErrorText(err)}` },
    };
  }

  if (context.signal?.aborted) throw new QueryCancelled();
  const selfServerId = directory.self.serverId;
  const requestedServerId = serverId?.trim() ?? "";
  const isSelf = requestedServerId === "" || requestedServerId === selfServerId;

  if (isSelf) {
    return {
      ok: true,
      connection: {
        isSelf: true,
        resolvedServerId: selfServerId,
        hostLabel: firstNonBlank(directory.self.label, selfServerId),
        targetApi: context.paseo,
        release: async () => {},
      },
    };
  }

  const host = directory.hosts.find((item) => item.serverId === requestedServerId);
  if (!host) {
    return {
      ok: false,
      result: {
        isError: true,
        text: `目标主机 "${requestedServerId}" 未在本机主机目录中登记。请先调用 list_hosts 核对在线主机与已登记的 serverId，不要猜测目录。`,
      },
    };
  }
  if (!host.enabled || host.status !== "online") {
    return {
      ok: false,
      result: {
        isError: true,
        text: `目标主机 "${firstNonBlank(host.label, requestedServerId)}" (${requestedServerId}) 当前不可用：enabled=${host.enabled}，status=${host.status}。请等待主机恢复在线或向用户确认，不要猜测目录。`,
      },
    };
  }
  const hostLabel = firstNonBlank(host.label, requestedServerId);
  // The client joins the call only once it has arrived inside the budget. One that
  // answers after the deadline is released as soon as it does, and is never released twice.
  const pendingClient = context.paseo.hosts.client(requestedServerId);
  let remoteApi: PaseoApiLike;
  try {
    remoteApi = await deadline.race(pendingClient);
  } catch (err) {
    if (err instanceof QueryDeadlineExceeded || err instanceof QueryCancelled) {
      void pendingClient.then((client) => client.dispose()).catch(() => {});
      if (err instanceof QueryCancelled) throw err;
      return {
        ok: false,
        result: {
          isError: true,
          text: `连接目标主机 "${hostLabel}" (${requestedServerId}) 在 ${timeoutMs} 毫秒内未建立，已停止等待。${retryHint}`,
        },
      };
    }
    return {
      ok: false,
      result: {
        isError: true,
        text: `连接目标主机 "${hostLabel}" (${requestedServerId}) 失败：${sanitizeErrorText(err)}`,
      },
    };
  }
  let released = false;
  return {
    ok: true,
    connection: {
      isSelf: false,
      resolvedServerId: requestedServerId,
      hostLabel,
      targetApi: remoteApi,
      release: async () => {
        if (released) return;
        released = true;
        await remoteApi.dispose().catch(() => {});
      },
    },
  };
}
