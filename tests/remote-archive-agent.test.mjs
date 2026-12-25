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
const FULL_TARGET_ID = "a1b2c3d4-0000-4000-8000-1234567890ab";
const FULL_CONTROLLER_ID = "ffffffff-1111-4111-8111-111111111111";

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

/**
 * Remote/local API double faithful to the public Paseo 0.22.4 agent surface:
 * `agents.ref(id)` returns a handle bound to THAT id; `refresh()` goes through the
 * daemon's `handleFetchAgent` -> `resolveAgentIdentifier` (unique full id / short id
 * prefix / unique title) and returns the canonical `agent.id`; `archive()` sends the
 * handle's bound id verbatim to `archiveAgentForClient`, which does NOT resolve
 * prefixes or titles. Tests model that distinction by checking `state.archiveIds`.
 */
function makeApi({ refreshImpl, archiveImpl } = {}) {
  const state = { disposed: 0, refreshCalls: 0, archiveCalls: 0, refIds: [], refreshIds: [], archiveIds: [] };
  const api = {
    agents: {
      ref: (id) => {
        state.refIds.push(id);
        return {
          id,
          refresh: async () => {
            state.refreshCalls += 1;
            state.refreshIds.push(id);
            return refreshImpl ? refreshImpl(id) : { agent: snapshot(), project: null };
          },
          archive: async () => {
            state.archiveCalls += 1;
            state.archiveIds.push(id);
            return archiveImpl ? archiveImpl(id) : { archivedAt: ARCHIVED_AT };
          },
        };
      },
    },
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

// ---- canonical id resolution (dispatch 240-L) ----

test("a short prefix is resolved by refresh and the canonical full id is archived and reported", async () => {
  const prefix = FULL_TARGET_ID.slice(0, 8);
  const local = makeApi({
    refreshImpl: async (id) => {
      assert.equal(id, prefix, "refresh receives the caller's prefix and resolves it on the host");
      return { agent: snapshot({ id: FULL_TARGET_ID }), project: null };
    },
    archiveImpl: async (id) => {
      // Real 0.22.4 archiveAgentForClient uses the bound handle id verbatim; a prefix is Unknown agent.
      if (id !== FULL_TARGET_ID) throw new Error(`Unknown agent '${id}'`);
      return { archivedAt: ARCHIVED_AT };
    },
  });
  const { context, clientCalls } = makeContext({ local });
  const result = await makeTool().execute({ agentId: prefix }, context);
  assert.equal(result.isError, undefined, result.text);
  const payload = result.structuredContent;
  assert.deepEqual(payload, {
    ok: true,
    alreadyArchived: false,
    archivedAt: ARCHIVED_AT,
    serverId: "srv-self",
    hostLabel: "controller",
    agentId: FULL_TARGET_ID,
    previousStatus: "idle",
  });
  assert.deepEqual(JSON.parse(result.text), payload);
  assert.deepEqual(local.state.refreshIds, [prefix], "the initial refresh resolves the caller's prefix");
  assert.deepEqual(local.state.archiveIds, [FULL_TARGET_ID], "archive is issued only on the handle bound to the canonical id");
  assert.equal(local.state.archiveCalls, 1);
  assert.equal(local.state.refreshCalls, 1, "no recovery refresh on a successful archive");
  assert.equal(local.state.disposed, 0);
  assert.deepEqual(clientCalls, []);
});

test("a unique title is resolved by refresh and the canonical full id is archived and reported", async () => {
  const title = "执行会话（唯一标题）";
  const local = makeApi({
    refreshImpl: async (id) => {
      assert.equal(id, title);
      return { agent: snapshot({ id: FULL_TARGET_ID, title }), project: null };
    },
    archiveImpl: async (id) => {
      if (id !== FULL_TARGET_ID) throw new Error(`Unknown agent '${id}'`);
      return { archivedAt: ARCHIVED_AT };
    },
  });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ agentId: title }, context);
  assert.equal(result.isError, undefined, result.text);
  assert.equal(result.structuredContent.agentId, FULL_TARGET_ID);
  assert.equal(result.structuredContent.ok, true);
  assert.deepEqual(local.state.archiveIds, [FULL_TARGET_ID]);
});

test("an already archived agent resolved from a short prefix reports the canonical id", async () => {
  const prefix = FULL_TARGET_ID.slice(0, 8);
  const archivedAt = "2026-12-20T00:00:00.000Z";
  const local = makeApi({
    refreshImpl: async () => ({ agent: snapshot({ id: FULL_TARGET_ID, status: "closed", archivedAt }), project: null }),
  });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ agentId: prefix }, context);
  assert.equal(result.isError, undefined, result.text);
  assert.deepEqual(result.structuredContent, {
    ok: true,
    alreadyArchived: true,
    archivedAt,
    serverId: "srv-self",
    hostLabel: "controller",
    agentId: FULL_TARGET_ID,
  });
  assert.equal(local.state.archiveCalls, 0);
  assert.equal(local.state.refreshCalls, 1);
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

test("self-archiving the controller through a short prefix of its id is refused after resolution", async () => {
  const prefix = FULL_CONTROLLER_ID.slice(0, 8);
  const local = makeApi({
    refreshImpl: async (id) => {
      assert.equal(id, prefix);
      return { agent: snapshot({ id: FULL_CONTROLLER_ID, title: "主控" }), project: null };
    },
  });
  const { context } = makeContext({ local, agentId: FULL_CONTROLLER_ID });
  const result = await makeTool().execute({ agentId: prefix }, context);
  assert.equal(result.isError, true, "resolving to the calling controller must still refuse");
  assert.match(result.text, /自身/);
  assert.equal(local.state.refreshCalls, 1, "resolution happened exactly once");
  assert.equal(local.state.archiveCalls, 0, "the resolved controller is never archived");
  assert.deepEqual(local.state.refIds, [prefix], "no canonical archive handle is opened after the self refusal");
});

test("self-archiving the controller by its unique title is refused after resolution", async () => {
  const title = "当前主控会话标题";
  const local = makeApi({
    refreshImpl: async (id) => {
      assert.equal(id, title);
      return { agent: snapshot({ id: FULL_CONTROLLER_ID, title }), project: null };
    },
  });
  const { context } = makeContext({ local, agentId: FULL_CONTROLLER_ID });
  const result = await makeTool().execute({ agentId: title }, context);
  assert.equal(result.isError, true, "a title that resolves to the calling controller must still refuse");
  assert.match(result.text, /自身/);
  assert.equal(local.state.refreshCalls, 1);
  assert.equal(local.state.archiveCalls, 0);
  assert.deepEqual(local.state.refIds, [title], "no canonical archive handle is opened after the self refusal");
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

// ---- authoritative reconciliation after archive errors (dispatch 240-L) ----

test("archive throws after archivedAt was persisted: one refresh confirms success, with a sanitized hostWarning and no retry", async () => {
  let archivedAt = null;
  const rawError = "cleanup failed: taskkill could not find the child process; contact user@example.com with Bearer sk-live-ABCDEF1234567890 and api_key=SECRETVALUE123";
  const local = makeApi({
    refreshImpl: async () => {
      if (archivedAt) return { agent: snapshot({ status: "closed", archivedAt }), project: null };
      return { agent: snapshot(), project: null };
    },
    archiveImpl: async () => {
      // Real order in agent-manager 0.22.4: persist archivedAt first, then closeAgentRuntime may throw.
      archivedAt = ARCHIVED_AT;
      throw new Error(rawError);
    },
  });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ agentId: "agent-target" }, context);
  assert.equal(result.isError, undefined, result.text);
  const payload = result.structuredContent;
  assert.equal(payload.ok, true);
  assert.equal(payload.alreadyArchived, false);
  assert.equal(payload.archivedAt, ARCHIVED_AT, "archivedAt comes from the authoritative refresh");
  assert.equal(payload.agentId, "agent-target");
  assert.equal(payload.serverId, "srv-self");
  assert.equal(payload.hostLabel, "controller");
  assert.equal(payload.previousStatus, "idle");
  assert.equal(typeof payload.hostWarning, "string");
  assert.match(payload.hostWarning, /清理阶段/);
  assert.match(payload.hostWarning, /报错/);
  assert.match(payload.hostWarning, /cleanup failed: taskkill could not find the child process/);
  assert.match(payload.hostWarning, /进程.{0,8}残留.{0,8}未核实|进程是否.{0,4}残留.{0,8}未经核实/, "states that process residue was not verified");
  assert.ok(payload.hostWarning.includes("<REDACTED_EMAIL>"), "the host error text is sanitized through the shared funnel");
  assert.ok(payload.hostWarning.includes("<REDACTED>"));
  for (const leak of ["user@example.com", "sk-live-ABCDEF1234567890", "SECRETVALUE123"]) {
    assert.ok(!payload.hostWarning.includes(leak), `hostWarning must not leak ${leak}`);
    assert.ok(!result.text.includes(leak), `text must not leak ${leak}`);
  }
  assert.deepEqual(JSON.parse(result.text), payload);
  assert.equal(local.state.archiveCalls, 1, "archive is never retried automatically");
  assert.deepEqual(local.state.archiveIds, ["agent-target"]);
  assert.equal(local.state.refreshCalls, 2, "initial refresh plus exactly one authoritative recheck");
  assert.equal(local.state.disposed, 0);
});

test("archive throws while the rechecked live agent still shows archivedAt null: report unknown/inconsistent persisted state honestly, keep the sanitized original error and never retry", async () => {
  const local = makeApi({
    archiveImpl: async () => { throw new Error("archive transport closed for user@example.com"); },
  });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ agentId: "agent-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /archive transport closed/);
  assert.match(result.text, /归档调用报错/);
  assert.match(result.text, /运行时仍在/, "the live projection still exists, so say the runtime is still present");
  assert.match(result.text, /持久化归档状态可能已提交（状态未知\/不一致）/, "a null live archivedAt must not be treated as proof that nothing was persisted");
  assert.match(result.text, /工具未自动重试归档/);
  assert.match(result.text, /请核实后再决定后续操作/);
  assert.doesNotMatch(result.text, /尚未写入|归档未生效|未写入|归档未发生|确认未归档/, "must never assert the archive had no effect from the live projection alone");
  assert.ok(result.text.includes("<REDACTED_EMAIL>"));
  assert.ok(!result.text.includes("user@example.com"));
  assert.equal(local.state.archiveCalls, 1, "never retried");
  assert.equal(local.state.refreshCalls, 2, "exactly one recheck after the error");
  assert.deepEqual(local.state.archiveIds, ["agent-target"]);
});

test("archive throws and the single recheck also throws: still failure, both errors sanitized and the original error kept", async () => {
  let refreshes = 0;
  const local = makeApi({
    refreshImpl: async () => {
      refreshes += 1;
      if (refreshes === 1) return { agent: snapshot(), project: null };
      throw new Error("recheck route lost for user@other.example.com");
    },
    archiveImpl: async () => { throw new Error("archive cleanup failed for user@example.com"); },
  });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ agentId: "agent-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /archive cleanup failed/);
  assert.match(result.text, /复查/);
  assert.ok(result.text.includes("<REDACTED_EMAIL>"));
  for (const leak of ["user@example.com", "other.example.com"]) {
    assert.ok(!result.text.includes(leak), `failure text must not leak ${leak}`);
  }
  assert.equal(local.state.refreshCalls, 2);
  assert.equal(local.state.archiveCalls, 1, "never retried");
});

test("archive throws and the recheck returns null (state unreadable): still failure with the original error kept", async () => {
  let refreshes = 0;
  const local = makeApi({
    refreshImpl: async () => {
      refreshes += 1;
      if (refreshes === 1) return { agent: snapshot(), project: null };
      return null;
    },
    archiveImpl: async () => { throw new Error("archive cleanup failed: worker gone"); },
  });
  const { context } = makeContext({ local });
  const result = await makeTool().execute({ agentId: "agent-target" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /archive cleanup failed: worker gone/);
  assert.match(result.text, /复查/);
  assert.ok(!result.text.includes("hostWarning"));
  assert.equal(local.state.refreshCalls, 2);
  assert.equal(local.state.archiveCalls, 1);
});

test("the post-error recheck is bounded by the remaining budget and still reports the original sanitized archive error", async () => {
  let refreshes = 0;
  const local = makeApi({
    refreshImpl: async () => {
      refreshes += 1;
      if (refreshes === 1) return { agent: snapshot(), project: null };
      return new Promise(() => {});
    },
    archiveImpl: async () => {
      await new Promise((resolve) => setTimeout(resolve, Math.floor(BUDGET_MS / 2)));
      throw new Error("archive cleanup failed while taskkill user@example.com");
    },
  });
  const { context } = makeContext({ local });
  const { result, elapsedMs } = await timed(() => makeTool(BUDGET_MS).execute({ agentId: "agent-target" }, context));
  assert.equal(result.isError, true);
  assert.match(result.text, /archive cleanup failed/);
  assert.ok(result.text.includes("<REDACTED_EMAIL>"));
  assert.ok(!result.text.includes("user@example.com"));
  assert.ok(elapsedMs >= BUDGET_MS - 5, `returned after ${elapsedMs} ms, before the remaining budget ran out`);
  assert.ok(elapsedMs < BUDGET_MS + 1_000, `recheck stayed within the shared budget (${elapsedMs} ms)`);
  assert.equal(local.state.refreshCalls, 2);
  assert.equal(local.state.archiveCalls, 1, "no retry after the recheck timed out");
  assert.equal(local.state.disposed, 0, "the local self API is owned by the daemon and is not disposed by this tool");
});

test("cancellation during archive stays a cancellation: no reconciliation refresh, no retry, client released once", async () => {
  const pending = deferred();
  const local = makeApi({ archiveImpl: () => pending.promise });
  const controller = new AbortController();
  const { context } = makeContext({ local, signal: controller.signal });
  const call = makeTool(5_000).execute({ agentId: "agent-target" }, context);
  await settle();
  assert.equal(local.state.archiveCalls, 1, "archive is in flight");
  const startedAt = Date.now();
  controller.abort();
  const result = await call;
  assert.equal(result.isError, true);
  assert.match(result.text, /取消/);
  assert.ok(Date.now() - startedAt < 1_000);
  assert.equal(local.state.refreshCalls, 1, "cancellation is not an archive error: no post-error refresh");
  assert.equal(local.state.archiveCalls, 1);
  assert.equal(local.state.disposed, 0, "the local self API is owned by the daemon and is not disposed by this tool");
  pending.resolve({ archivedAt: ARCHIVED_AT });
  await settle();
  assert.equal(local.state.archiveCalls, 1, "a late archive answer never triggers another request");
  assert.equal(local.state.disposed, 0, "the local self API is owned by the daemon and is not disposed by this tool");
});

test("an archive that exceeds the budget reports the timeout without a reconciliation refresh or retry", async () => {
  const local = makeApi({ archiveImpl: () => new Promise(() => {}) });
  const { context } = makeContext({ local });
  const { result, elapsedMs } = await timed(() => makeTool(BUDGET_MS).execute({ agentId: "agent-target" }, context));
  assert.equal(result.isError, true);
  assert.match(result.text, /50 毫秒/);
  assert.ok(elapsedMs >= BUDGET_MS - 5);
  assert.equal(local.state.refreshCalls, 1, "timeouts never enter error reconciliation");
  assert.equal(local.state.archiveCalls, 1);
  assert.equal(local.state.disposed, 0, "the local self API is owned by the daemon and is not disposed by this tool");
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

test("the tool description states canonical id resolution, post-error reconciliation, no automatic retry and the 25s default budget", () => {
  const tool = makeTool();
  assert.match(tool.description, /25/);
  assert.match(tool.description, /软归档/);
  assert.match(tool.description, /allowRunning/);
  assert.match(tool.description, /短前缀|标题|规范 id|完整 id/, "the description documents prefix/title resolution to the canonical id");
  assert.match(tool.description, /hostWarning/, "the description documents the sanitized hostWarning on post-error confirmed archive");
  assert.match(tool.description, /不自动重试|绝不自动重试|不会自动重试/, "the description states archive is never retried automatically");
  assert.match(tool.description, /窗口/, "upstream limitation: the description honestly states the gap between the status check and archive");
  assert.match(tool.description, /条件归档|原子/, "upstream limitation: no conditional/atomic archive exists in the public interface");
  assert.match(tool.description, /运行时仍在/, "a null rechecked live archivedAt is described as runtime still present, not proof of no archive");
  assert.match(tool.description, /持久化归档状态可能已提交/, "the description states persisted archive state may already be committed");
  assert.doesNotMatch(tool.description, /未写入或无法读取时仍报失败/, "the stale claim that null live archivedAt means not written must be gone");
});
