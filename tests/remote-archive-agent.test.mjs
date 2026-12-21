import assert from "node:assert/strict";
import { test } from "node:test";
import { createArchiveRemoteAgentTool } from "../server/remote-archive-tools.ts";

/**
 * Dispatch 106-B: native cross-host soft archive of an agent through the public
 * Paseo 0.22.1 SDK (agents.ref(id).refresh() / archive()). Safety guards: never
 * self-archive the calling controller, idempotent on already-archived, refuse
 * running/initializing unless allowRunning:true, clear Chinese errors for missing
 * agents and unregistered/offline hosts, one 25s budget, official signal cancellation,
 * exactly-once remote client release, sanitized error text.
 */

const BUDGET_MS = 50;
const HANG_GUARD_MS = 2_000;
const ARCHIVED_AT = "2026-12-21T00:00:00.000Z";

function snapshot(overrides = {}) {
  return { id: "agent-target", status: "idle", title: "执行会话", archivedAt: null, ...overrides };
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

/** Remote/local API double faithful to the public PaseoApi agent surface. */
function makeApi({ refreshImpl, archiveImpl } = {}) {
  const state = { disposed: 0, refreshCalls: 0, archiveCalls: 0, refIds: [] };
  const handle = {
    refresh: async () => {
      state.refreshCalls += 1;
      return refreshImpl ? refreshImpl() : { agent: snapshot(), project: null };
    },
    archive: async () => {
      state.archiveCalls += 1;
      return archiveImpl ? archiveImpl() : { archivedAt: ARCHIVED_AT };
    },
  };
  const api = {
    agents: { ref: (id) => { state.refIds.push(id); return handle; } },
    dispose: async () => { state.disposed += 1; },
  };
  return { state, api };
}

function makeContext({ local, hosts = [], remotes = {}, signal, agentId = "agent-controller", hostsListImpl }) {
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
    dispose: local.api.dispose,
  };
  return {
    clientCalls,
    context: {
      agent: { id: agentId, workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/e", title: null, background: false, metadata: {} },
      paseo,
      signal: signal ?? new AbortController().signal,
    },
  };
}

function makeTool(timeoutMs) {
  return createArchiveRemoteAgentTool(timeoutMs === undefined ? {} : { timeoutMs });
}

function onlineHosts() {
  return [hostEntry()];
}

// ---- happy paths ----

test("self archive of an idle agent soft-archives and reports previousStatus", async () => {
  const local = makeApi();
  const { context, clientCalls } = makeContext({ local });
  const result = await makeTool().execute({ agentId: "agent-target" }, context);
  assert.equal(result.isError, undefined);
  const payload = result.structuredContent;
  assert.deepEqual(payload, {
    ok: true,
    alreadyArchived: false,
    archivedAt: ARCHIVED_AT,
    serverId: "srv-self",
    hostLabel: "controller",
    agentId: "agent-target",
    previousStatus: "idle",
  });
  assert.deepEqual(JSON.parse(result.text), payload);
  assert.equal(local.state.archiveCalls, 1);
  assert.deepEqual(local.state.refIds, ["agent-target"]);
  assert.deepEqual(clientCalls, []);
});

test("remote archive uses the remote API and disposes it exactly once", async () => {
  const local = makeApi();
  const remote = makeApi();
  const { context, clientCalls } = makeContext({ local, hosts: onlineHosts(), remotes: { "srv-remote": remote } });
  const result = await makeTool().execute({ serverId: "srv-remote", agentId: "agent-target" }, context);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.serverId, "srv-remote");
  assert.equal(result.structuredContent.hostLabel, "win-worker");
  assert.equal(result.structuredContent.previousStatus, "idle");
  assert.equal(remote.state.archiveCalls, 1);
  assert.equal(local.state.archiveCalls, 0);
  assert.deepEqual(clientCalls, ["srv-remote"]);
  assert.equal(remote.state.disposed, 1);
  assert.equal(local.state.disposed, 0);
});

// ---- safety guards ----

test("an already archived agent returns idempotently without calling archive again", async () => {
  const local = makeApi({ refreshImpl: async () => ({ agent: snapshot({ status: "closed", archivedAt: "2026-12-20T00:00:00.000Z" }), project: null }) });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ agentId: "agent-target" }, context);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    ok: true,
    alreadyArchived: true,
    archivedAt: "2026-12-20T00:00:00.000Z",
    serverId: "srv-self",
    hostLabel: "controller",
    agentId: "agent-target",
  });
  assert.equal(local.state.archiveCalls, 0);
});

test("a running agent is refused by default and names allowRunning", async () => {
  const local = makeApi({ refreshImpl: async () => ({ agent: snapshot({ status: "running" }), project: null }) });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ agentId: "agent-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /running/);
  assert.match(result.text, /allowRunning/);
  assert.equal(local.state.archiveCalls, 0);
});

test("an initializing agent is refused by default", async () => {
  const local = makeApi({ refreshImpl: async () => ({ agent: snapshot({ status: "initializing" }), project: null }) });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ agentId: "agent-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /initializing/);
  assert.match(result.text, /allowRunning/);
  assert.equal(local.state.archiveCalls, 0);
});

test("allowRunning true archives a running agent and reports previousStatus running", async () => {
  const local = makeApi({ refreshImpl: async () => ({ agent: snapshot({ status: "running" }), project: null }) });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ agentId: "agent-target", allowRunning: true }, context);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.ok, true);
  assert.equal(result.structuredContent.previousStatus, "running");
  assert.equal(local.state.archiveCalls, 1);
});

test("self-archiving the calling controller is refused fail-closed", async () => {
  const local = makeApi();
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ agentId: "agent-controller" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /自身/);
  assert.equal(local.state.refreshCalls, 0, "the self guard fires before any target request");
  assert.equal(local.state.archiveCalls, 0);
});

test("explicit self serverId cannot archive the controller itself either", async () => {
  const local = makeApi();
  const { context, clientCalls } = makeContext({ local });
  const result = await makeTool().execute({ serverId: "srv-self", agentId: "agent-controller" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /自身/);
  assert.equal(local.state.archiveCalls, 0);
  assert.deepEqual(clientCalls, []);
});

test("a remote agent sharing the controller id is not blocked by the self guard", async () => {
  const local = makeApi();
  const remote = makeApi();
  const { context } = makeContext({ local, hosts: onlineHosts(), remotes: { "srv-remote": remote } });
  const result = await makeTool().execute({ serverId: "srv-remote", agentId: "agent-controller" }, context);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.ok, true);
  assert.equal(remote.state.archiveCalls, 1);
  assert.equal(remote.state.disposed, 1);
});

test("G1-CHO-03: a remote dispose() rejection never overwrites a successful agent archive result", async () => {
  const local = makeApi();
  const remote = makeApi();
  remote.api.dispose = async () => {
    remote.state.disposed += 1;
    throw new Error("route closed during dispose");
  };
  const { context } = makeContext({ local, hosts: onlineHosts(), remotes: { "srv-remote": remote } });
  const result = await makeTool().execute({ serverId: "srv-remote", agentId: "agent-target" }, context);
  assert.equal(result.isError, undefined, "successful archive must not be rewritten as isError");
  assert.equal(result.structuredContent.ok, true);
  assert.equal(remote.state.archiveCalls, 1);
  assert.equal(remote.state.disposed, 1);
});

test("a missing agent (refresh null) reports a clear Chinese error", async () => {
  const local = makeApi({ refreshImpl: async () => null });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ agentId: "agent-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /不存在/);
  assert.match(result.text, /agent-target/);
  assert.equal(local.state.archiveCalls, 0);
});

test("an unregistered serverId is refused with the registry guidance", async () => {
  const local = makeApi();
  const { context, clientCalls } = makeContext({ local, hosts: [] });
  const result = await makeTool().execute({ serverId: "srv-unknown", agentId: "agent-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /未在/);
  assert.match(result.text, /登记/);
  assert.deepEqual(clientCalls, []);
});

test("an offline remote host is refused with its status", async () => {
  const local = makeApi();
  const { context, clientCalls } = makeContext({ local, hosts: [hostEntry({ status: "offline" })] });
  const result = await makeTool().execute({ serverId: "srv-remote", agentId: "agent-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /offline/);
  assert.match(result.text, /不可用/);
  assert.deepEqual(clientCalls, []);
});

// ---- budget, cancellation and release ----

test("a stalled refresh is given up within the budget and the remote client is released", async () => {
  const local = makeApi();
  const remote = makeApi({ refreshImpl: () => new Promise(() => {}) });
  const { context } = makeContext({ local, hosts: onlineHosts(), remotes: { "srv-remote": remote } });
  const { result, elapsedMs } = await timed(() => makeTool(BUDGET_MS).execute({ serverId: "srv-remote", agentId: "agent-target" }, context));
  assert.equal(result.isError, true);
  assert.match(result.text, /50 毫秒/);
  assert.ok(elapsedMs >= BUDGET_MS - 5, `returned after ${elapsedMs} ms, before the budget ran out`);
  assert.equal(remote.state.disposed, 1);
  assert.equal(remote.state.archiveCalls, 0);
});

test("a remote client that never connects is given up within the budget and a late one is disposed", async () => {
  const pendingClient = deferred();
  const remote = makeApi();
  const local = makeApi();
  const { context } = makeContext({
    local,
    hosts: onlineHosts(),
    remotes: {},
  });
  context.paseo.hosts.client = () => pendingClient.promise;
  const { result } = await timed(() => makeTool(BUDGET_MS).execute({ serverId: "srv-remote", agentId: "agent-target" }, context));
  assert.equal(result.isError, true);
  assert.match(result.text, /50 毫秒/);
  assert.equal(remote.state.disposed, 0);
  pendingClient.resolve(remote.api);
  await settle();
  assert.equal(remote.state.disposed, 1, "the late client is disposed");
  await settle();
  assert.equal(remote.state.disposed, 1, "and disposed only once");
});

test("a pre-canceled signal does no work and reports cancellation", async () => {
  const controller = new AbortController();
  controller.abort();
  const local = makeApi();
  let hostListCalls = 0;
  const { context, clientCalls } = makeContext({
    local,
    signal: controller.signal,
    hostsListImpl: async () => { hostListCalls += 1; return { self: { serverId: "srv-self", label: "controller" }, hosts: [] }; },
  });
  const { result, elapsedMs } = await timed(() => makeTool().execute({ agentId: "agent-target" }, context));
  assert.equal(result.isError, true);
  assert.match(result.text, /取消/);
  assert.equal(hostListCalls, 0, "no host directory request is issued");
  assert.deepEqual(clientCalls, []);
  assert.equal(local.state.refreshCalls, 0);
  assert.ok(elapsedMs < 500, `returned at once (${elapsedMs} ms)`);
});

test("cancellation during refresh returns at once and disposes the remote client once", async () => {
  const pending = deferred();
  const local = makeApi();
  const remote = makeApi({ refreshImpl: () => pending.promise });
  const controller = new AbortController();
  const { context } = makeContext({ local, hosts: onlineHosts(), remotes: { "srv-remote": remote }, signal: controller.signal });
  const call = makeTool(5_000).execute({ serverId: "srv-remote", agentId: "agent-target" }, context);
  await settle();
  const startedAt = Date.now();
  controller.abort();
  const result = await call;
  assert.equal(result.isError, true);
  assert.match(result.text, /取消/);
  assert.ok(Date.now() - startedAt < 1_000, "the cancel returns far inside the budget");
  assert.equal(remote.state.disposed, 1);
  pending.resolve({ agent: snapshot(), project: null });
  await settle();
  assert.equal(remote.state.archiveCalls, 0, "a late refresh answer never resumes the archive");
  assert.equal(remote.state.disposed, 1);
});

// ---- sanitization and schema ----

test("refresh and archive failures are sanitized before reaching the caller", async () => {
  const secret = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
  const boom = () => { throw new Error(`boom user@example.com Bearer sk-live-ABCDEF1234567890 https://user:pass123@host.example/ws api_key=SECRETVALUE123 ${secret}`); };
  for (const failing of ["refresh", "archive"]) {
    const remote = makeApi(failing === "refresh" ? { refreshImpl: boom } : { archiveImpl: boom });
    const local = makeApi();
    const { context } = makeContext({ local, hosts: onlineHosts(), remotes: { "srv-remote": remote } });
    const result = await makeTool().execute({ serverId: "srv-remote", agentId: "agent-target" }, context);
    assert.equal(result.isError, true);
    for (const leak of ["user@example.com", "sk-live-ABCDEF1234567890", "pass123", "SECRETVALUE123", secret]) {
      assert.ok(!result.text.includes(leak), `${failing} must not leak ${leak}`);
    }
    assert.equal(remote.state.disposed, 1);
  }
});

test("the input schema is strict and trims ids", () => {
  const tool = makeTool();
  const parsed = tool.input.safeParse({ agentId: " agent-target " });
  assert.equal(parsed.success, true);
  assert.equal(parsed.data.agentId, "agent-target");
  assert.equal(tool.input.safeParse({ agentId: "x", bogus: true }).success, false);
  assert.equal(tool.input.safeParse({}).success, false);
  assert.equal(tool.input.safeParse({ agentId: "   " }).success, false);
  assert.equal(tool.input.safeParse({ agentId: "x", serverId: "  " }).success, false);
  assert.equal(tool.input.safeParse({ agentId: "x", allowRunning: true }).success, true);
  assert.equal(tool.input.safeParse({ agentId: "x", allowRunning: "yes" }).success, false);
});

test("the tool description states the 25s default budget below the host RPC cap", () => {
  const tool = makeTool();
  assert.match(tool.description, /25/);
  assert.match(tool.description, /软归档/);
  assert.match(tool.description, /allowRunning/);
});
