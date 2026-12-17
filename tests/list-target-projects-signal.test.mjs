import assert from "node:assert/strict";
import { test } from "node:test";
import { createListTargetProjectsTool } from "../server/target-projects-tool.ts";
import { DEFAULT_CROSS_HOST_SETTINGS } from "../shared/settings.ts";

/**
 * A1: list_target_projects consumes the official context.signal cancellation channel.
 * A cancelled turn must stop paging and every in-flight wait at once (never spend the
 * rest of the 45s budget against a remote host whose result the host discards), and the
 * remote client must be disposed exactly once. The 45s QueryDeadline partial-result
 * semantics stay complementary — the existing deadline suite keeps proving them.
 */

const settings = { ...DEFAULT_CROSS_HOST_SETTINGS, enabled: true };
/** A budget long enough that a prompt return can only come from the signal, not the deadline. */
const BUDGET_MS = 5_000;
const HANG_GUARD_MS = 2_000;

function project(overrides = {}) {
  return { projectId: "p-1", projectDisplayName: "repo", projectRootPath: "/e/ai-workspace/repo", projectKind: "git", ...overrides };
}

function workspace(overrides = {}) {
  return {
    id: "ws-1", projectId: "p-1", projectDisplayName: "repo", projectRootPath: "/e/ai-workspace/repo",
    workspaceDirectory: "/e/ai-workspace/repo", name: "repo", title: null, workspaceKind: "checkout",
    projectKind: "git", status: "done", activityAt: null, archivingAt: null, ...overrides,
  };
}

function hostEntry() {
  return {
    registrationId: "reg", serverId: "srv-remote", label: "win-worker", source: { id: "git", key: "k" },
    metadata: {}, enabled: true, status: "online", targetDescription: "wss://x",
    lastOnlineAt: null, nextRetryAt: null, error: null,
  };
}

function remoteApi(overrides = {}) {
  const state = { disposed: 0 };
  const api = {
    projects: { list: async () => ({ requestId: "r", projects: [project()] }) },
    workspaces: {
      list: async () => ({ requestId: "r", entries: [workspace()], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } }),
    },
    dispose: async () => { state.disposed += 1; },
    ...overrides,
  };
  return { state, api };
}

function makeContext({ hosts, client, local, signal }) {
  return {
    agent: { id: "a", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/e", title: null, background: false, metadata: {} },
    paseo: {
      hosts: { list: hosts, client },
      projects: local.projects,
      workspaces: local.workspaces,
      dispose: local.dispose,
    },
    signal,
  };
}

function onlineHosts(counter) {
  return async () => {
    if (counter) counter.hosts += 1;
    return { self: { serverId: "srv-self", label: "controller" }, hosts: [hostEntry()] };
  };
}

function makeTool() {
  return createListTargetProjectsTool({ getSettings: () => settings, timeoutMs: BUDGET_MS });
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

test("A1: a pre-canceled signal does no work at all and reports the cancellation", async () => {
  const counter = { hosts: 0, client: 0 };
  const controller = new AbortController();
  controller.abort();
  const context = makeContext({
    hosts: onlineHosts(counter),
    client: () => { counter.client += 1; return Promise.resolve(remoteApi().api); },
    local: remoteApi().api,
    signal: controller.signal,
  });

  const { result, elapsedMs } = await timed(() => makeTool().execute({ serverId: "srv-remote" }, context));

  assert.equal(result.isError, true);
  assert.match(result.text, /取消/);
  assert.equal(counter.hosts, 0, "no host directory request is issued");
  assert.equal(counter.client, 0, "no remote client is created");
  assert.ok(elapsedMs < 500, `returned at once (${elapsedMs} ms), not after the budget`);
});

test("A1: cancellation mid-paging stops the next page at once and disposes the remote client once", async () => {
  const pageCalls = [];
  const page2 = deferred();
  const remote = remoteApi({
    workspaces: {
      list: async (options) => {
        pageCalls.push(options?.page?.cursor ?? null);
        if (pageCalls.length === 1) {
          return { requestId: "r", entries: [workspace({ id: "ws-a" })], pageInfo: { nextCursor: "c1", prevCursor: null, hasMore: true } };
        }
        return page2.promise;
      },
    },
  });
  const controller = new AbortController();
  const context = makeContext({ hosts: onlineHosts(), client: async () => remote.api, local: remoteApi().api, signal: controller.signal });

  const call = makeTool().execute({ serverId: "srv-remote" }, context);
  // Page 1 has landed and page 2 is in flight when the host cancels the turn.
  await settle();
  assert.equal(pageCalls.length, 2);
  const startedAt = Date.now();
  controller.abort();
  const result = await call;
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.isError, true);
  assert.match(result.text, /取消/);
  assert.ok(elapsedMs < 1_000, `the cancel returned in ${elapsedMs} ms, far inside the ${BUDGET_MS} ms budget`);
  assert.equal(pageCalls.length, 2, "no page 3 is requested after the abort");
  assert.equal(remote.state.disposed, 1, "the remote client is released exactly once");

  // The stalled page answers long after the call returned: it must not trigger another request.
  page2.resolve({ requestId: "r", entries: [workspace({ id: "ws-b" })], pageInfo: { nextCursor: "c2", prevCursor: "c1", hasMore: true } });
  await settle();
  await settle();
  assert.equal(pageCalls.length, 2, "a late page answer never resumes paging");
  assert.equal(remote.state.disposed, 1, "and the client is never disposed twice");
});

test("A1: cancellation while the remote client connects returns at once; a late client is disposed once", async () => {
  const pendingClient = deferred();
  const remote = remoteApi();
  const controller = new AbortController();
  const context = makeContext({ hosts: onlineHosts(), client: () => pendingClient.promise, local: remoteApi().api, signal: controller.signal });

  const call = makeTool().execute({ serverId: "srv-remote" }, context);
  await settle();
  const startedAt = Date.now();
  controller.abort();
  const result = await call;
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.isError, true);
  assert.match(result.text, /取消/);
  assert.ok(elapsedMs < 1_000, `the cancel returned in ${elapsedMs} ms without waiting out the budget`);
  assert.equal(remote.state.disposed, 0, "no client existed yet when the call returned");

  pendingClient.resolve(remote.api);
  await settle();
  assert.equal(remote.state.disposed, 1, "the late client is disposed");
  await settle();
  assert.equal(remote.state.disposed, 1, "and disposed only once");
});

test("A1: cancellation while the host directory is in flight returns at once", async () => {
  const controller = new AbortController();
  const context = makeContext({
    hosts: () => new Promise(() => {}),
    client: async () => remoteApi().api,
    local: remoteApi().api,
    signal: controller.signal,
  });

  const call = makeTool().execute({ serverId: "srv-remote" }, context);
  await settle();
  const startedAt = Date.now();
  controller.abort();
  const result = await call;
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.isError, true);
  assert.match(result.text, /取消/);
  assert.ok(elapsedMs < 1_000, `the cancel returned in ${elapsedMs} ms without waiting out the budget`);
});

test("A1: an uncancelled call keeps the full listing and the budget semantics (signal complement)", async () => {
  const remote = remoteApi({
    workspaces: {
      list: async (options) => {
        const cursor = options?.page?.cursor;
        return cursor
          ? { requestId: "r", entries: [workspace({ id: "ws-b" })], pageInfo: { nextCursor: null, prevCursor: "c1", hasMore: false } }
          : { requestId: "r", entries: [workspace({ id: "ws-a" })], pageInfo: { nextCursor: "c1", prevCursor: null, hasMore: true } };
      },
    },
  });
  const context = makeContext({ hosts: onlineHosts(), client: async () => remote.api, local: remoteApi().api, signal: new AbortController().signal });
  const { result } = await timed(() => makeTool().execute({ serverId: "srv-remote" }, context));
  assert.equal(result.isError, undefined, result.text);
  const payload = result.structuredContent;
  assert.deepEqual(payload.projects[0].activeWorkspaces.map((w) => w.workspaceId), ["ws-a", "ws-b"]);
  assert.equal("warnings" in payload, false);
  assert.equal(remote.state.disposed, 1);
});
