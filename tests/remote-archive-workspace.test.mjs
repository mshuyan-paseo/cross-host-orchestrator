import assert from "node:assert/strict";
import { test } from "node:test";
import { createArchiveRemoteWorkspaceTool } from "../server/remote-archive-tools.ts";

/**
 * Dispatch 106-B: native cross-host soft archive of a workspace through the public
 * Paseo 0.22.1 SDK. The tool MUST page the full active-agent listing
 * (filter: { workspaceId, includeArchived: false, includeBackground: true }) and refuse
 * fail-closed on any truncation, repeated cursor, timeout or request error; any active
 * session forces refusal. Dispatch 240-L: the tool no longer accepts `force` at all and
 * always calls the host with `force: false`, so the host performs its own archive-time
 * re-check; blocking warnings/errors are reported honestly without any automatic retry,
 * and the user decides in the Paseo UI whether to force.
 */

const BUDGET_MS = 50;
const HANG_GUARD_MS = 2_000;
const ARCHIVED_AT = "2026-12-21T00:00:00.000Z";

function agentEntry(id, overrides = {}) {
  return { agent: { id, status: "idle", title: `会话 ${id}`, archivedAt: null, ...overrides }, project: null };
}

function page(entries, nextCursor = null, hasMore = false) {
  return { requestId: "r", entries, pageInfo: { nextCursor, prevCursor: null, hasMore } };
}

function workspaceDescriptor(overrides = {}) {
  return { id: "ws-target", name: "repo", title: null, status: "done", archivingAt: null, ...overrides };
}

function hostEntry(overrides = {}) {
  return {
    registrationId: "reg-1",
    serverId: "srv-remote",
    label: "win-worker",
    source: { id: "git", key: "secret-connection-key" },
    metadata: {},
    enabled: true,
    status: "online",
    targetDescription: "wss://secret.example.com/ws?token=secret-token",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
    ...overrides,
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function timed(execute) {
  const startedAt = Date.now();
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the tool call did not return within ${HANG_GUARD_MS} ms`)), HANG_GUARD_MS);
  });
  try {
    const result = await Promise.race([execute(), guard]);
    return { result, elapsedMs: Date.now() - startedAt };
  } finally {
    clearTimeout(timer);
  }
}

/** API double faithful to the public PaseoApi agents.list / workspaces surface. */
function makeApi({ pages = [page([])], listImpl, refreshImpl, archiveImpl, workspace = workspaceDescriptor() } = {}) {
  const state = { disposed: 0, listCursors: [], listOptions: [], refreshCalls: 0, archiveCalls: [] };
  const api = {
    agents: {
      list: async (options) => {
        const cursor = options?.page?.cursor ?? null;
        state.listCursors.push(cursor);
        state.listOptions.push(options === undefined ? undefined : JSON.parse(JSON.stringify(options)));
        if (listImpl) return listImpl(options);
        const idx = cursor === null ? 0 : Number(cursor.slice(1));
        return pages[idx];
      },
    },
    workspaces: {
      ref: (id) => ({
        refresh: async () => {
          state.refreshCalls += 1;
          return refreshImpl ? refreshImpl() : workspace;
        },
      }),
      archive: async (id, options) => {
        state.archiveCalls.push({ id, options });
        return archiveImpl
          ? archiveImpl(id, options)
          : { requestId: "r", workspaceId: id, archivedAt: ARCHIVED_AT, error: null };
      },
    },
    dispose: async () => { state.disposed += 1; },
  };
  return { state, api };
}

function makeContext({ local, hosts = [], remotes = {}, signal, hostsListImpl }) {
  const clientCalls = [];
  const paseo = {
    hosts: {
      list: hostsListImpl ?? (async () => ({ self: { serverId: "srv-self", label: "controller" }, hosts })),
      client: async (serverId) => {
        clientCalls.push(serverId);
        const remote = remotes[serverId];
        if (!remote) throw new Error(`no route to ${serverId}`);
        return remote.api;
      },
    },
    agents: local.api.agents,
    workspaces: local.api.workspaces,
    dispose: local.api.dispose,
  };
  return {
    clientCalls,
    context: {
      agent: { id: "agent-controller", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/e", title: null, background: false, metadata: {} },
      paseo,
      signal: signal ?? new AbortController().signal,
    },
  };
}

function makeTool(timeoutMs) {
  return createArchiveRemoteWorkspaceTool(timeoutMs === undefined ? {} : { timeoutMs });
}

function onlineHosts() {
  return [hostEntry()];
}

// ---- happy paths ----

test("zero active sessions archives locally with force false by default", async () => {
  const local = makeApi();
  const { context, clientCalls } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, undefined);
  const payload = result.structuredContent;
  assert.deepEqual(payload, {
    ok: true,
    serverId: "srv-self",
    hostLabel: "controller",
    workspaceId: "ws-target",
    archivedAt: ARCHIVED_AT,
    forced: false,
  });
  assert.deepEqual(JSON.parse(result.text), payload);
  assert.deepEqual(local.state.archiveCalls, [{ id: "ws-target", options: { force: false } }]);
  assert.deepEqual(local.state.listCursors, [null]);
  assert.equal(local.state.refreshCalls, 1);
  assert.deepEqual(clientCalls, []);
});

test("remote zero-active archive uses the remote API and disposes exactly once", async () => {
  const local = makeApi();
  const remote = makeApi();
  const { context, clientCalls } = makeContext({ local, hosts: onlineHosts(), remotes: { "srv-remote": remote } });
  const result = await makeTool().execute({ serverId: "srv-remote", workspaceId: "ws-target" }, context);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.serverId, "srv-remote");
  assert.equal(result.structuredContent.hostLabel, "win-worker");
  assert.equal(remote.state.archiveCalls.length, 1);
  assert.equal(local.state.archiveCalls.length, 0);
  assert.deepEqual(clientCalls, ["srv-remote"]);
  assert.equal(remote.state.disposed, 1);
  assert.equal(local.state.disposed, 0);
});

// ---- active-session refusal ----

test("any active session forces refusal with the id/title/status list", async () => {
  const local = makeApi({ pages: [page([agentEntry("a-1", { status: "running", title: "在跑任务" }), agentEntry("a-2")])] });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /活跃/);
  assert.match(result.text, /a-1/);
  assert.match(result.text, /a-2/);
  assert.deepEqual(result.structuredContent.activeAgents, [
    { id: "a-1", title: "在跑任务", status: "running" },
    { id: "a-2", title: "会话 a-2", status: "idle" },
  ]);
  assert.equal(local.state.archiveCalls.length, 0);
});

test("force is rejected by the strict input schema: no forced archive is offered", () => {
  const tool = makeTool();
  assert.equal(tool.input.safeParse({ workspaceId: "ws-target" }).success, true);
  for (const value of [true, false, "true", 1]) {
    assert.equal(
      tool.input.safeParse({ workspaceId: "ws-target", force: value }).success,
      false,
      `force=${JSON.stringify(value)} must be rejected by the strict schema`,
    );
  }
});

test("an active session on the second page is still found and refused", async () => {
  const local = makeApi({ pages: [page([], "c1", true), page([agentEntry("a-late", { status: "initializing" })])] });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /a-late/);
  assert.deepEqual(local.state.listCursors, [null, "c1"]);
  assert.equal(local.state.archiveCalls.length, 0);
});

test("paging follows the cursor across empty pages before archiving", async () => {
  const local = makeApi({ pages: [page([], "c1", true), page([], "c2", true), page([])] });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, undefined);
  assert.deepEqual(local.state.listCursors, [null, "c1", "c2"]);
  assert.equal(local.state.archiveCalls.length, 1);
});

test("R239 follow-up: every archive active-session guard page pins immutable created_at asc sort for local and remote workspaces", async () => {
  const expectedSort = [{ key: "created_at", direction: "asc" }];
  const expectedFilter = { workspaceId: "ws-target", includeArchived: false, includeBackground: true };
  // Local host: two pages, both requests must carry the immutable sort.
  const local = makeApi({ pages: [page([], "c1", true), page([])] });
  const localContext = makeContext({ local });
  const localResult = await makeTool().execute({ workspaceId: "ws-target" }, localContext.context);
  assert.equal(localResult.isError, undefined);
  assert.deepEqual(local.state.listCursors, [null, "c1"]);
  assert.equal(local.state.listOptions.length, 2);
  for (const [index, options] of local.state.listOptions.entries()) {
    assert.deepEqual(options.sort, expectedSort, `local page ${index + 1} pins created_at asc`);
    assert.deepEqual(options.filter, expectedFilter, `local page ${index + 1} keeps the active-agent filter`);
    assert.equal(options.page.limit, 200);
  }
  // Remote host: three pages, every cursor request must carry the same immutable sort.
  const localForRemote = makeApi();
  const remote = makeApi({ pages: [page([], "c1", true), page([], "c2", true), page([])] });
  const remoteContext = makeContext({ local: localForRemote, hosts: onlineHosts(), remotes: { "srv-remote": remote } });
  const remoteResult = await makeTool().execute({ serverId: "srv-remote", workspaceId: "ws-target" }, remoteContext.context);
  assert.equal(remoteResult.isError, undefined);
  assert.equal(remoteResult.structuredContent.serverId, "srv-remote");
  assert.deepEqual(remote.state.listCursors, [null, "c1", "c2"]);
  assert.equal(remote.state.listOptions.length, 3);
  for (const [index, options] of remote.state.listOptions.entries()) {
    assert.deepEqual(options.sort, expectedSort, `remote page ${index + 1} pins created_at asc`);
    assert.deepEqual(options.filter, expectedFilter, `remote page ${index + 1} keeps the active-agent filter`);
    assert.equal(options.page.limit, 200);
  }
  assert.equal(localForRemote.state.listCursors.length, 0, "remote archive only pages the remote target API");
  assert.equal(remote.state.disposed, 1);
  assert.equal(remote.state.archiveCalls.length, 1);
});

// ---- fail-closed paging anomalies ----

test("a repeated cursor fails closed instead of archiving blind", async () => {
  const local = makeApi({ pages: [page([], "c1", true), page([], "c1", true)] });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /重复/);
  assert.match(result.text, /游标/);
  assert.deepEqual(local.state.listCursors, [null, "c1"]);
  assert.equal(local.state.archiveCalls.length, 0);
});

test("the page cap fails closed instead of archiving blind", async () => {
  let calls = 0;
  const local = makeApi({
    listImpl: async () => {
      calls += 1;
      return page([], `cursor-${calls}`, true);
    },
  });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  assert.equal(calls, 1000);
  assert.match(result.text, /1000 页/);
  assert.equal(local.state.archiveCalls.length, 0);
});

test("an agents.list failure fails closed and releases the remote client", async () => {
  const local = makeApi();
  const remote = makeApi({ listImpl: async () => { throw new Error("agents list boom"); } });
  const { context } = makeContext({ local, hosts: onlineHosts(), remotes: { "srv-remote": remote } });
  const result = await makeTool().execute({ serverId: "srv-remote", workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /agents list boom/);
  assert.match(result.text, /不归档|放弃归档/);
  assert.equal(remote.state.archiveCalls.length, 0);
  assert.equal(remote.state.disposed, 1);
});

test("a stalled page times out fail-closed within the budget", async () => {
  const local = makeApi();
  const remote = makeApi({
    listImpl: async (options) => {
      if (!options?.page?.cursor) return page([], "c1", true);
      return new Promise(() => {});
    },
  });
  const { context } = makeContext({ local, hosts: onlineHosts(), remotes: { "srv-remote": remote } });
  const { result, elapsedMs } = await timed(() => makeTool(BUDGET_MS).execute({ serverId: "srv-remote", workspaceId: "ws-target" }, context));
  assert.equal(result.isError, true);
  assert.match(result.text, /50 毫秒/);
  assert.ok(elapsedMs >= BUDGET_MS - 5, `returned after ${elapsedMs} ms, before the budget ran out`);
  assert.equal(remote.state.archiveCalls.length, 0);
  assert.equal(remote.state.disposed, 1);
});

// ---- archive result handling ----

test("worktree warnings block the archive and are reported in full without a force retry", async () => {
  const warnings = [{ code: "worktree_dirty", message: "worktree 有未提交改动", params: { worktreeSlug: "repo-ws" } }];
  const local = makeApi({
    archiveImpl: async () => ({ requestId: "r", workspaceId: "ws-target", archivedAt: null, error: null, warnings }),
  });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.ok, false);
  assert.deepEqual(result.structuredContent.warnings, warnings);
  assert.equal(result.structuredContent.archivedAt, null);
  assert.deepEqual(local.state.archiveCalls, [{ id: "ws-target", options: { force: false } }], "exactly one call, never an automatic force retry");
  assert.equal(result.structuredContent.forced, false);
  assert.match(result.text, /用户/, "the blocked result tells the controller that the user decides");
  assert.match(result.text, /界面/, "the user decision happens in the Paseo UI");
  assert.doesNotMatch(result.text, /force: true|严禁自动改用/, "the tool no longer offers or discusses a force parameter");
});

test("a raw force:true handed directly to execute cannot force: one host call with force:false, reported as forced:false", async () => {
  const local = makeApi();
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target", force: true }, context);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.ok, true);
  assert.equal(result.structuredContent.forced, false);
  assert.deepEqual(local.state.archiveCalls, [{ id: "ws-target", options: { force: false } }]);
});

test("a session that starts running in the window is refused by the host at archive time and reported honestly without retrying", async () => {
  const warnings = [{ code: "agents.running", params: { count: 1 }, message: "1 agent is still running and will be stopped." }];
  const local = makeApi({
    archiveImpl: async () => ({
      requestId: "r",
      workspaceId: "ws-target",
      archivedAt: null,
      error: "1 agent is still running and will be stopped.",
      warnings,
    }),
  });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.ok, false);
  assert.equal(result.structuredContent.archivedAt, null);
  assert.equal(result.structuredContent.forced, false);
  assert.equal(result.structuredContent.error, "1 agent is still running and will be stopped.");
  assert.deepEqual(result.structuredContent.warnings, warnings);
  assert.match(result.text, /1 agent is still running and will be stopped\./);
  assert.match(result.text, /宿主/);
  assert.match(result.text, /用户/);
  assert.match(result.text, /界面/);
  assert.doesNotMatch(result.text, /force: true|严禁自动改用/);
  assert.deepEqual(local.state.archiveCalls, [{ id: "ws-target", options: { force: false } }], "the host re-check refused; the tool never retries and never forces");
  assert.equal(local.state.listCursors.length, 1, "the pre-check saw zero active sessions; the refusal came from the host at archive time");
});

test("a missing workspace (refresh null) reports clearly and never archives", async () => {
  const local = makeApi({ refreshImpl: async () => null });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /ws-target/);
  assert.match(result.text, /不存在|未返回/);
  assert.equal(local.state.refreshCalls, 1);
  assert.equal(local.state.archiveCalls.length, 0);
});

test("CHO-02: an already archived workspace is indistinguishable from a missing one because real 0.22.4 refresh returns null for active-only lists; report a clear structured not-active error and never claim success or re-archive", async () => {
  // Real 0.22.4 contract: workspace.refresh() searches the active workspace list only, so an
  // archived workspace returns null (the descriptor has no archivedAt field at all).
  const local = makeApi({ workspace: null });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true, "null refresh is an explicit error, never an alreadyArchived success");
  assert.deepEqual(result.structuredContent, {
    ok: false,
    reason: "missing_or_archived",
    serverId: "srv-self",
    hostLabel: "controller",
    workspaceId: "ws-target",
  });
  assert.match(result.text, /ws-target/);
  assert.match(result.text, /不存在|已被归档|不在活跃/);
  assert.match(result.text, /无法区分|可能/);
  assert.doesNotMatch(result.text, /已归档成功|幂等成功/);
  assert.equal("alreadyArchived" in result.structuredContent, false, "no unreachable alreadyArchived success promise");
  assert.equal("archivedAt" in result.structuredContent, false, "the active-only refresh contract has no archivedAt to report");
  assert.equal(local.state.archiveCalls.length, 0);
});

// Dispatch 109-B (F1): the structured result is a host-facing exit too — error AND warnings
// (message plus every params string, nested included) must be redacted before they reach
// structuredContent, while code/plugin/numeric/boolean structure fields stay intact.
const LEAK_VALUES = ["SECRETVALUE123", "user@example.com", "sk-live-ABCDEF1234567890", "pass123"];

function assertNoLeak(text, label) {
  for (const leak of LEAK_VALUES) {
    assert.ok(!String(text).includes(leak), `${label} must not leak ${leak}`);
  }
}

test("an archive error string is sanitized in BOTH the text and the structured result", async () => {
  const local = makeApi({
    archiveImpl: async () => ({
      requestId: "r", workspaceId: "ws-target", archivedAt: null,
      error: "archive denied password=SECRETVALUE123 user@example.com Bearer sk-live-ABCDEF1234567890 https://user:pass123@host.example/ws",
      warnings: [],
    }),
  });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  assertNoLeak(result.text, "text");
  assertNoLeak(result.structuredContent.error, "structuredContent.error");
  assert.equal(result.structuredContent.ok, false);
  assert.equal(result.structuredContent.archivedAt, null);
  assert.equal(result.structuredContent.forced, false);
});

test("blocking warnings are sanitized in structuredContent while structure fields stay intact", async () => {
  const warnings = [{
    code: "worktree.uncommitted_changes",
    message: "check failed token=SECRETVALUE123 user@example.com",
    params: {
      files: 3,
      slug: "repo-ws",
      nested: { note: "Bearer sk-live-ABCDEF1234567890", arr: ["password=SECRETVALUE123", 42, true] },
    },
    plugin: { id: "p1", name: "guard-plugin" },
  }];
  const local = makeApi({
    archiveImpl: async () => ({ requestId: "r", workspaceId: "ws-target", archivedAt: null, error: null, warnings }),
  });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  assertNoLeak(result.text, "text");
  const safe = result.structuredContent.warnings;
  assert.equal(safe.length, 1);
  assertNoLeak(safe[0].message, "warnings[0].message");
  assertNoLeak(safe[0].params.nested.note, "warnings[0].params.nested.note");
  assertNoLeak(safe[0].params.nested.arr[0], "warnings[0].params.nested.arr[0]");
  assertNoLeak(JSON.stringify(result.structuredContent), "whole structuredContent");
  // Structure fields are preserved verbatim: code, plugin, numbers, booleans, non-sensitive strings.
  assert.equal(safe[0].code, "worktree.uncommitted_changes");
  assert.deepEqual(safe[0].plugin, { id: "p1", name: "guard-plugin" });
  assert.equal(safe[0].params.files, 3);
  assert.equal(safe[0].params.slug, "repo-ws");
  assert.equal(safe[0].params.nested.arr[1], 42);
  assert.equal(safe[0].params.nested.arr[2], true);
  assert.equal(result.structuredContent.forced, false);
});

test("a cyclic params object never crashes the sanitizer or the tool exit", async () => {
  const cyclic = { note: "password=SECRETVALUE123" };
  cyclic.self = cyclic;
  const warnings = [{ code: "check_failed", message: "ok", params: cyclic }];
  const local = makeApi({
    archiveImpl: async () => ({ requestId: "r", workspaceId: "ws-target", archivedAt: null, error: null, warnings }),
  });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  assertNoLeak(JSON.stringify(result.structuredContent ?? {}), "structuredContent with cyclic params");
  assertNoLeak(result.text, "text with cyclic params");
});

test("G1-CHO-03: a remote dispose() rejection never overwrites a successful workspace archive result", async () => {
  const local = makeApi();
  const remote = makeApi({ agents: [] });
  remote.api.dispose = async () => {
    remote.state.disposed += 1;
    throw new Error("route closed during dispose");
  };
  const { context } = makeContext({ local, hosts: onlineHosts(), remotes: { "srv-remote": remote } });
  const result = await makeTool().execute({ serverId: "srv-remote", workspaceId: "ws-target" }, context);
  assert.equal(result.isError, undefined, "successful workspace archive must not be rewritten as isError");
  assert.equal(result.structuredContent.ok, true);
  assert.equal(remote.state.archiveCalls.length, 1);
  assert.equal(remote.state.disposed, 1);
});

// ---- budget, cancellation and release ----

test("a pre-canceled signal does no work", async () => {
  const controller = new AbortController();
  controller.abort();
  const local = makeApi();
  let hostListCalls = 0;
  const { context } = makeContext({
    local,
    signal: controller.signal,
    hostsListImpl: async () => { hostListCalls += 1; return { self: { serverId: "srv-self", label: "controller" }, hosts: [] }; },
  });
  const result = await makeTool().execute({ workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /取消/);
  assert.equal(hostListCalls, 0);
  assert.equal(local.state.listCursors.length, 0);
  assert.equal(local.state.archiveCalls.length, 0);
});

test("cancellation during paging stops at once and never archives", async () => {
  const pending = deferred();
  const local = makeApi();
  const remote = makeApi({
    listImpl: async (options) => {
      if (!options?.page?.cursor) return page([], "c1", true);
      return pending.promise;
    },
  });
  const controller = new AbortController();
  const { context } = makeContext({ local, hosts: onlineHosts(), remotes: { "srv-remote": remote }, signal: controller.signal });
  const call = makeTool(5_000).execute({ serverId: "srv-remote", workspaceId: "ws-target" }, context);
  await settle();
  const startedAt = Date.now();
  controller.abort();
  const result = await call;
  assert.equal(result.isError, true);
  assert.match(result.text, /取消/);
  assert.ok(Date.now() - startedAt < 1_000);
  assert.equal(remote.state.disposed, 1);
  assert.equal(remote.state.archiveCalls.length, 0);
  pending.resolve(page([]));
  await settle();
  assert.equal(remote.state.archiveCalls.length, 0, "a late page answer never resumes the archive");
  assert.equal(remote.state.disposed, 1);
});

test("a late remote client after connection timeout is disposed once", async () => {
  const pendingClient = deferred();
  const remote = makeApi();
  const local = makeApi();
  const { context } = makeContext({ local, hosts: onlineHosts() });
  context.paseo.hosts.client = () => pendingClient.promise;
  const { result } = await timed(() => makeTool(BUDGET_MS).execute({ serverId: "srv-remote", workspaceId: "ws-target" }, context));
  assert.equal(result.isError, true);
  assert.match(result.text, /50 毫秒/);
  assert.equal(remote.state.disposed, 0);
  pendingClient.resolve(remote.api);
  await settle();
  assert.equal(remote.state.disposed, 1);
  await settle();
  assert.equal(remote.state.disposed, 1);
});

test("agents.list errors are sanitized before reaching the caller", async () => {
  const secret = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
  const local = makeApi();
  const remote = makeApi({
    listImpl: async () => { throw new Error(`boom user@example.com Bearer sk-live-ABCDEF1234567890 https://user:pass123@host.example/ws api_key=SECRETVALUE123 ${secret}`); },
  });
  const { context } = makeContext({ local, hosts: onlineHosts(), remotes: { "srv-remote": remote } });
  const result = await makeTool().execute({ serverId: "srv-remote", workspaceId: "ws-target" }, context);
  assert.equal(result.isError, true);
  for (const leak of ["user@example.com", "sk-live-ABCDEF1234567890", "pass123", "SECRETVALUE123", secret]) {
    assert.ok(!result.text.includes(leak), `must not leak ${leak}`);
  }
  assert.equal(remote.state.disposed, 1);
});

// ---- schema and description ----

test("the input schema is strict and rejects force: only serverId and workspaceId are accepted", () => {
  const tool = makeTool();
  const parsed = tool.input.safeParse({ workspaceId: " ws-target " });
  assert.equal(parsed.success, true);
  assert.equal(parsed.data.workspaceId, "ws-target");
  assert.equal("force" in parsed.data, false);
  assert.equal("forced" in parsed.data, false);
  assert.equal(tool.input.safeParse({ workspaceId: "ws-target", serverId: " srv-remote " }).success, true);
  assert.equal(tool.input.safeParse({ workspaceId: "x", bogus: true }).success, false);
  assert.equal(tool.input.safeParse({}).success, false);
  assert.equal(tool.input.safeParse({ workspaceId: "   " }).success, false);
  assert.equal(tool.input.safeParse({ workspaceId: "x", force: "yes" }).success, false);
  assert.equal(tool.input.safeParse({ workspaceId: "x", force: true }).success, false);
  assert.equal(tool.input.safeParse({ workspaceId: "x", force: false }).success, false);
});

test("the tool description states the zero-active guard, fixed non-forced host re-check, user decision and the 25s default budget", () => {
  const tool = makeTool();
  assert.match(tool.description, /活跃会话/);
  assert.match(tool.description, /25/);
  assert.match(tool.description, /不接受\s*`?force`?|不支持强制|不再支持强制/, "the description says force is not an input");
  assert.match(tool.description, /force:\s*false|非强制/, "the description says the host call is always non-forced");
  assert.match(tool.description, /宿主/, "the description documents the host's own archive-time re-check");
  assert.match(tool.description, /用户.*(?:界面|自行决定)|界面.*决定/, "the description leaves any force decision to the user in the UI");
  assert.match(tool.description, /非原子|窗口/, "the description honestly states the remaining non-atomic window instead of claiming atomicity");
  assert.doesNotMatch(tool.description, /默认\s*`?force:\s*false`?/);
  assert.doesNotMatch(tool.description, /显式传入时透传|仅在调用方显式传入/);
  assert.match(tool.description, /missing_or_archived/, "CHO-02: description explains the honest structured not-active result");
  assert.match(tool.description, /无法区分/, "CHO-02: description no longer promises a distinguishable already-archived success");
  assert.doesNotMatch(tool.description, /已归档均清晰回报|已归档幂等/);
});
