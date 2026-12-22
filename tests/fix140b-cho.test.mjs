import assert from "node:assert/strict";
import { test } from "node:test";
import { createListTargetProjectsTool } from "../server/target-projects-tool.ts";
import { createArchiveRemoteWorkspaceTool } from "../server/remote-archive-tools.ts";
import { DEFAULT_CROSS_HOST_SETTINGS } from "../shared/settings.ts";

/**
 * CHO-R1 (dispatch 140-B, audit-138-z1): the post-acquisition cancellation check in
 * target-projects-tool.ts used to sit OUTSIDE the try/finally that releases the remote
 * client. An abort landing in the microtask window after resolveTargetHost acquired the
 * connection (race resolved) but before that check threw QueryCancelled past the release
 * finally, leaking one remote observer client until plugin dispose. The check now lives
 * INSIDE the protected block, so the connection is released exactly once on every path.
 *
 * Deterministic timing: the client gate resolves first (queueing the race's resolution
 * reaction), and the abort is queued as the NEXT microtask — it lands after the race
 * resolved but before the caller's post-acquisition continuation runs. No sleeps, no
 * probabilistic racing.
 *
 * The second test locks the SAME corner for the native archive tools, whose shared
 * runArchiveCall scaffolding already wraps everything after acquisition in the inner
 * try/finally (symmetry guard — green before and after the fix).
 */

const settings = { ...DEFAULT_CROSS_HOST_SETTINGS, enabled: true };
const BUDGET_MS = 5_000;

function hostEntry() {
  return {
    registrationId: "reg", serverId: "srv-remote", label: "win-worker", source: { id: "git", key: "k" },
    metadata: {}, enabled: true, status: "online", targetDescription: "wss://x",
    lastOnlineAt: null, nextRetryAt: null, error: null,
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function onlineHosts() {
  return async () => ({ self: { serverId: "srv-self", label: "controller" }, hosts: [hostEntry()] });
}

function makeContext({ client, signal, localApi }) {
  return {
    agent: { id: "a", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/e", title: null, background: false, metadata: {} },
    paseo: {
      hosts: { list: onlineHosts(), client },
      projects: localApi.projects,
      workspaces: localApi.workspaces,
      agents: localApi.agents,
      dispose: localApi.dispose,
    },
    signal,
  };
}

test("CHO-R1: cancellation landing right after the remote client is acquired still releases it exactly once", async () => {
  const pendingClient = deferred();
  const state = { disposed: 0, projectCalls: 0, workspaceCalls: 0 };
  const remoteApi = {
    projects: { list: async () => { state.projectCalls += 1; return { requestId: "r", projects: [] }; } },
    workspaces: { list: async () => { state.workspaceCalls += 1; return { requestId: "r", entries: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } }; } },
    dispose: async () => { state.disposed += 1; },
  };
  const localApi = {
    projects: { list: async () => ({ requestId: "r", projects: [] }) },
    workspaces: { list: async () => ({ requestId: "r", entries: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } }) },
    dispose: async () => {},
  };
  const controller = new AbortController();
  const context = makeContext({ client: () => pendingClient.promise, signal: controller.signal, localApi });
  const tool = createListTargetProjectsTool({ getSettings: () => settings, timeoutMs: BUDGET_MS });

  const call = tool.execute({ serverId: "srv-remote" }, context);
  await settle(); // resolveTargetHost is now awaiting the client gate (race reaction attached)

  // Deterministic corner: the client answers, and the abort lands in the microtask window
  // AFTER the race resolved but BEFORE queryTarget's post-acquisition cancellation check.
  pendingClient.resolve(remoteApi);
  queueMicrotask(() => controller.abort());
  const result = await call;

  assert.equal(result.isError, true);
  assert.match(result.text, /取消/, "cancellation must stay a cancellation, never a generic failure");
  assert.equal(state.projectCalls, 0, "no project request is issued after the cancellation");
  assert.equal(state.workspaceCalls, 0, "no workspace paging is issued after the cancellation");
  assert.equal(state.disposed, 1, "the acquired remote client is released exactly once");
  await settle();
  await settle();
  assert.equal(state.disposed, 1, "and never disposed twice");
});

test("CHO-R1 symmetry: the archive tool releases exactly once for the same post-acquisition cancel corner", async () => {
  const pendingClient = deferred();
  const state = { disposed: 0, listCalls: 0, archiveCalls: 0 };
  const remoteApi = {
    agents: { list: async () => { state.listCalls += 1; return { requestId: "r", entries: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } }; } },
    workspaces: {
      ref: () => ({ refresh: async () => ({ id: "ws-target", name: "repo", title: null, status: "done", archivingAt: null }) }),
      archive: async (id, options) => { state.archiveCalls += 1; return { requestId: "r", workspaceId: id, archivedAt: "2026-12-22T00:00:00.000Z", error: null }; },
    },
    dispose: async () => { state.disposed += 1; },
  };
  const localApi = {
    agents: { list: async () => ({ requestId: "r", entries: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } }) },
    workspaces: { list: async () => ({ requestId: "r", entries: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } }) },
    dispose: async () => {},
  };
  const controller = new AbortController();
  const context = makeContext({ client: () => pendingClient.promise, signal: controller.signal, localApi });
  const tool = createArchiveRemoteWorkspaceTool({ timeoutMs: BUDGET_MS });

  const call = tool.execute({ serverId: "srv-remote", workspaceId: "ws-target" }, context);
  await settle();
  pendingClient.resolve(remoteApi);
  queueMicrotask(() => controller.abort());
  const result = await call;

  assert.equal(result.isError, true);
  assert.match(result.text, /取消/, "cancellation must stay a cancellation");
  assert.equal(state.archiveCalls, 0, "no archive is performed after the cancellation");
  assert.equal(state.disposed, 1, "the acquired remote client is released exactly once");
  await settle();
  await settle();
  assert.equal(state.disposed, 1, "and never disposed twice");
});
