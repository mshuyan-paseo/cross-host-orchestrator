import assert from "node:assert/strict";
import { test } from "node:test";
import { createListTargetProjectsTool } from "../server/target-projects-tool.ts";
import { DEFAULT_CROSS_HOST_SETTINGS } from "../shared/settings.ts";

const settings = { ...DEFAULT_CROSS_HOST_SETTINGS, enabled: true };
/** The per-call budget under test; small so a stalled host costs the suite tens of milliseconds. */
const BUDGET_MS = 50;
/** Bounds a call that never returns, so a missing deadline fails the test instead of stalling the suite. */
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

/** A remote API double that counts how often it is disposed. */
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

function makeContext({ hosts, client, local }) {
  return {
    agent: { id: "a", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/e", title: null, background: false, metadata: {} },
    paseo: {
      hosts: { list: hosts, client },
      projects: local.projects,
      workspaces: local.workspaces,
      dispose: local.dispose,
    },
    signal: new AbortController().signal,
  };
}

function onlineHosts() {
  return async () => ({ self: { serverId: "srv-self", label: "controller" }, hosts: [hostEntry()] });
}

function makeTool() {
  return createListTargetProjectsTool({ getSettings: () => settings, timeoutMs: BUDGET_MS });
}

/** A promise its test settles by hand, standing in for a request that has not answered yet. */
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Runs a call under the hang guard and reports how long it took. */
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

test("a remote client that never connects is given up within the budget and a late one is disposed", async () => {
  const pendingClient = deferred();
  const remote = remoteApi();
  const context = makeContext({ hosts: onlineHosts(), client: () => pendingClient.promise, local: remoteApi().api });

  const { result, elapsedMs } = await timed(() => makeTool().execute({ serverId: "srv-remote" }, context));

  assert.equal(result.isError, true);
  assert.match(result.text, /srv-remote/);
  assert.match(result.text, /50 毫秒/);
  assert.match(result.text, /list_hosts/, "the failure must say how to check the link");
  assert.equal(result.text.includes("recommendedFallback"), false, "nothing was collected, so no partial payload is claimed");
  assert.ok(elapsedMs >= BUDGET_MS - 5, `returned after ${elapsedMs} ms, before the budget ran out`);
  assert.equal(remote.state.disposed, 0, "no client existed yet when the call returned");

  // The connection answers after the caller has moved on: it must not stay open.
  pendingClient.resolve(remote.api);
  await settle();
  assert.equal(remote.state.disposed, 1, "the late client is disposed");
  await settle();
  assert.equal(remote.state.disposed, 1, "and disposed only once");
});

test("a remote client that fails after the budget passed is dropped without an unhandled rejection", async () => {
  const pendingClient = deferred();
  const context = makeContext({ hosts: onlineHosts(), client: () => pendingClient.promise, local: remoteApi().api });
  const { result } = await timed(() => makeTool().execute({ serverId: "srv-remote" }, context));
  assert.equal(result.isError, true);
  pendingClient.reject(new Error("lease expired late"));
  await settle();
});

test("a workspace listing that stalls between pages returns the pages already collected with a warning", async () => {
  const stall = deferred();
  const remote = remoteApi({
    workspaces: {
      list: async (options) => {
        if (options?.page?.cursor) return stall.promise;
        return { requestId: "r", entries: [workspace({ id: "ws-a" })], pageInfo: { nextCursor: "c1", prevCursor: null, hasMore: true } };
      },
    },
  });
  const context = makeContext({ hosts: onlineHosts(), client: async () => remote.api, local: remoteApi().api });

  const { result, elapsedMs } = await timed(() => makeTool().execute({ serverId: "srv-remote" }, context));

  assert.equal(result.isError, undefined, result.text);
  const payload = result.structuredContent;
  assert.equal(payload.serverId, "srv-remote");
  assert.equal(payload.projects[0].projectId, "p-1", "the project list that did arrive is returned");
  assert.deepEqual(payload.projects[0].activeWorkspaces.map((w) => w.workspaceId), ["ws-a"], "the pages read before the deadline are kept");
  assert.equal(payload.recommendedFallback.source, "none", "the fallback is derived from the project list that did arrive");
  assert.ok(elapsedMs >= BUDGET_MS - 5, `returned after ${elapsedMs} ms, before the budget ran out`);
  assert.equal(payload.warnings.length, 1);
  assert.match(payload.warnings[0], /50 毫秒/);
  assert.match(payload.warnings[0], /工作区/);
  assert.match(payload.warnings[0], /可能不完整/);
  assert.match(JSON.parse(result.text).warnings[0], /可能不完整/, "the warning is part of the text output too");
  assert.equal(remote.state.disposed, 1, "the client is released exactly once");
});

test("a project list that never arrives gives an actionable failure within the budget", async () => {
  const stall = deferred();
  const remote = remoteApi({ projects: { list: () => stall.promise } });
  const context = makeContext({ hosts: onlineHosts(), client: async () => remote.api, local: remoteApi().api });

  const { result, elapsedMs } = await timed(() => makeTool().execute({ serverId: "srv-remote" }, context));

  assert.equal(result.isError, true);
  assert.match(result.text, /srv-remote/);
  assert.match(result.text, /50 毫秒/);
  assert.match(result.text, /项目/);
  assert.match(result.text, /list_hosts/, "the failure must say how to check the link");
  assert.equal(result.structuredContent, undefined, "a list without projects is not returned as if the host had none");
  assert.ok(elapsedMs >= BUDGET_MS - 5, `returned after ${elapsedMs} ms, before the budget ran out`);
  assert.equal(remote.state.disposed, 1, "the client is released exactly once");
});

test("a host directory that never arrives gives an actionable failure within the budget", async () => {
  const context = makeContext({ hosts: () => new Promise(() => {}), client: async () => remoteApi().api, local: remoteApi().api });
  const { result } = await timed(() => makeTool().execute({ serverId: "srv-remote" }, context));
  assert.equal(result.isError, true);
  assert.match(result.text, /50 毫秒/);
  assert.match(result.text, /主机目录/);
});

test("a remote query that finishes inside the budget carries no deadline warning", async () => {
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
  const context = makeContext({ hosts: onlineHosts(), client: async () => remote.api, local: remoteApi().api });
  const { result } = await timed(() => makeTool().execute({ serverId: "srv-remote" }, context));
  assert.equal(result.isError, undefined);
  const payload = result.structuredContent;
  assert.deepEqual(payload.projects[0].activeWorkspaces.map((w) => w.workspaceId), ["ws-a", "ws-b"]);
  assert.equal("warnings" in payload, false);
  assert.equal(remote.state.disposed, 1);
});

// ---- A-P2-2: a failed call must not leave background paging outside the shared budget ----

test("A-P2-2: a fast projects.list failure aborts the next page request at once", async () => {
  const pageCalls = [];
  const page1 = deferred();
  const remote = remoteApi({
    projects: { list: async () => { throw new Error("permission denied"); } },
    workspaces: { list: async (options) => { pageCalls.push(options?.page?.cursor ?? null); return page1.promise; } },
  });
  const context = makeContext({ hosts: onlineHosts(), client: async () => remote.api, local: remoteApi().api });
  const tool = createListTargetProjectsTool({ getSettings: () => settings, timeoutMs: 5_000 });
  const call = tool.execute({ serverId: "srv-remote" }, context);
  // The projects.list failure has landed and set the abort; page 1 is still in flight.
  await settle();
  assert.equal(pageCalls.length, 1);
  page1.resolve({ requestId: "r", entries: [workspace({ id: "ws-a" })], pageInfo: { nextCursor: "c1", prevCursor: null, hasMore: true } });
  const result = await call;
  assert.equal(result.isError, true);
  assert.match(result.text, /permission denied/);
  assert.equal(pageCalls.length, 1, "the abort check stops the loop before requesting page 2");
  assert.equal(remote.state.disposed, 1, "the client is released exactly once");
});

test("A-P2-2: an in-flight page at failure time stays bounded by the budget and never pages again", async () => {
  const pageCalls = [];
  const stall = deferred();
  const remote = remoteApi({
    projects: { list: async () => { throw new Error("permission denied"); } },
    workspaces: {
      list: async (options) => {
        pageCalls.push(options?.page?.cursor ?? null);
        if (pageCalls.length === 1) {
          return { requestId: "r", entries: [workspace({ id: "ws-a" })], pageInfo: { nextCursor: "c1", prevCursor: null, hasMore: true } };
        }
        return stall.promise;
      },
    },
  });
  const context = makeContext({ hosts: onlineHosts(), client: async () => remote.api, local: remoteApi().api });
  const { result, elapsedMs } = await timed(() => makeTool().execute({ serverId: "srv-remote" }, context));
  assert.equal(result.isError, true);
  assert.match(result.text, /permission denied/);
  assert.ok(elapsedMs >= BUDGET_MS - 5, "the call waits for the in-flight page under the still-live deadline");
  assert.ok(elapsedMs < BUDGET_MS + 1_000, "and returns within the budget plus scheduling slack");
  const callsAtReturn = pageCalls.length;
  assert.ok(callsAtReturn <= 2, "at most the page that was already in flight");
  // The stalled page answers long after the call returned: it must not trigger another request.
  stall.resolve({ requestId: "r", entries: [workspace({ id: "ws-b" })], pageInfo: { nextCursor: "c2", prevCursor: "c1", hasMore: true } });
  await settle();
  await settle();
  assert.equal(pageCalls.length, callsAtReturn, "no further paging after the call failed");
  assert.equal(remote.state.disposed, 1);
});
