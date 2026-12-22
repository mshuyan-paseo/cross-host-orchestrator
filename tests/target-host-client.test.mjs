import assert from "node:assert/strict";
import { test } from "node:test";
import {
  QueryDeadline,
  QueryCancelled,
  QueryDeadlineExceeded,
  firstNonBlank,
  resolveTargetHost,
  cancelledResult,
  retryHintFor,
} from "../server/target-host-client.ts";
import { sanitizeErrorText } from "../server/sanitize.ts";

/**
 * Dispatch 106-B: the shared host-connection + single-budget module extracted from
 * target-projects-tool.ts. These tests pin the shared contract both list_target_projects
 * and the native remote archive tools rely on: one deadline per call, official signal
 * cancellation, host-directory validation with clear Chinese errors, exactly-once remote
 * client release, and one sanitized length-capped error-text exit.
 */

const HANG_GUARD_MS = 2_000;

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
    timer = setTimeout(() => reject(new Error(`the call did not return within ${HANG_GUARD_MS} ms`)), HANG_GUARD_MS);
  });
  try {
    const result = await Promise.race([execute(), guard]);
    return { result, elapsedMs: Date.now() - startedAt };
  } finally {
    clearTimeout(timer);
  }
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

function onlineDirectory() {
  return { self: { serverId: "srv-self", label: "controller" }, hosts: [hostEntry()] };
}

function makeContext({ hosts, client, signal, hostsListImpl } = {}) {
  return {
    agent: { id: "agent-controller", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/e", title: null, background: false, metadata: {} },
    paseo: {
      hosts: {
        list: hostsListImpl ?? hosts ?? (async () => onlineDirectory()),
        client: client ?? (async () => { throw new Error("no remote client expected"); }),
      },
    },
    signal: signal ?? new AbortController().signal,
  };
}

function remoteDouble() {
  const state = { disposed: 0 };
  return { state, api: { dispose: async () => { state.disposed += 1; } } };
}

// ---- firstNonBlank ----

test("firstNonBlank picks the first non-blank string and falls back to empty", () => {
  assert.equal(firstNonBlank(null, undefined, "  ", "label", "other"), "label");
  assert.equal(firstNonBlank("", "  ", null), "");
  assert.equal(firstNonBlank("a", "b"), "a");
});

// ---- QueryDeadline: one budget per call, complementary to the official signal ----

test("QueryDeadline races a request and rejects with QueryDeadlineExceeded once the budget is spent", async () => {
  const deadline = new QueryDeadline(40);
  try {
    assert.equal(await deadline.race(Promise.resolve("ok")), "ok");
    const stalled = deferred();
    await assert.rejects(deadline.race(stalled.promise), (err) => err instanceof QueryDeadlineExceeded);
    // A request still outstanding after the caller moved on must not surface as an unhandled rejection.
    stalled.reject(new Error("late failure"));
    await settle();
  } finally {
    deadline.dispose();
  }
});

test("QueryDeadline wires context.signal: abort rejects every in-flight wait with QueryCancelled", async () => {
  const controller = new AbortController();
  const deadline = new QueryDeadline(5_000, controller.signal);
  try {
    const stalled = deferred();
    const pending = deadline.race(stalled.promise);
    controller.abort();
    await assert.rejects(pending, (err) => err instanceof QueryCancelled);
    await assert.rejects(deadline.race(Promise.resolve("later")), (err) => err instanceof QueryCancelled);
    stalled.reject(new Error("late failure"));
    await settle();
  } finally {
    deadline.dispose();
  }
});

test("QueryDeadline with a pre-aborted signal cancels immediately", async () => {
  const controller = new AbortController();
  controller.abort();
  const deadline = new QueryDeadline(5_000, controller.signal);
  try {
    await assert.rejects(deadline.race(new Promise(() => {})), (err) => err instanceof QueryCancelled);
  } finally {
    deadline.dispose();
  }
});

// ---- resolveTargetHost: directory validation + exactly-once remote release ----

test("resolveTargetHost resolves the local host without opening a remote client", async () => {
  const clientCalls = [];
  const context = makeContext({ client: async (id) => { clientCalls.push(id); throw new Error("unexpected remote"); } });
  const deadline = new QueryDeadline(1_000, context.signal);
  try {
    const outcome = await resolveTargetHost({ serverId: undefined, context, deadline, retryHint: retryHintFor("archive_remote_agent", 1_000) });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.connection.isSelf, true);
    assert.equal(outcome.connection.resolvedServerId, "srv-self");
    assert.equal(outcome.connection.hostLabel, "controller");
    assert.equal(outcome.connection.targetApi, context.paseo);
    assert.deepEqual(clientCalls, []);
    await outcome.connection.release();
    await outcome.connection.release();
  } finally {
    deadline.dispose();
  }
});

test("resolveTargetHost treats an explicit self serverId as local", async () => {
  const clientCalls = [];
  const context = makeContext({ client: async (id) => { clientCalls.push(id); throw new Error("unexpected remote"); } });
  const deadline = new QueryDeadline(1_000);
  try {
    const outcome = await resolveTargetHost({ serverId: "srv-self", context, deadline, retryHint: "hint" });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.connection.isSelf, true);
    assert.deepEqual(clientCalls, []);
  } finally {
    deadline.dispose();
  }
});

test("resolveTargetHost refuses an unregistered serverId with the registry guidance", async () => {
  const context = makeContext({ hosts: async () => ({ self: { serverId: "srv-self", label: "controller" }, hosts: [] }) });
  const deadline = new QueryDeadline(1_000);
  try {
    const outcome = await resolveTargetHost({ serverId: "srv-unknown", context, deadline, retryHint: "hint" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.result.isError, true);
    assert.match(outcome.result.text, /未在/);
    assert.match(outcome.result.text, /登记/);
    assert.match(outcome.result.text, /list_hosts/);
  } finally {
    deadline.dispose();
  }
});

test("resolveTargetHost refuses an offline or disabled host with its status", async () => {
  for (const overrides of [{ status: "offline" }, { enabled: false, status: "disabled" }]) {
    const context = makeContext({ hosts: async () => ({ self: { serverId: "srv-self", label: "controller" }, hosts: [hostEntry(overrides)] }) });
    const deadline = new QueryDeadline(1_000);
    try {
      const outcome = await resolveTargetHost({ serverId: "srv-remote", context, deadline, retryHint: "hint" });
      assert.equal(outcome.ok, false);
      assert.equal(outcome.result.isError, true);
      assert.match(outcome.result.text, /不可用/);
      assert.match(outcome.result.text, new RegExp(overrides.status));
    } finally {
      deadline.dispose();
    }
  }
});

test("resolveTargetHost opens the remote client once and release disposes it exactly once", async () => {
  const remote = remoteDouble();
  const clientCalls = [];
  const context = makeContext({ client: async (id) => { clientCalls.push(id); return remote.api; } });
  const deadline = new QueryDeadline(1_000);
  try {
    const outcome = await resolveTargetHost({ serverId: "srv-remote", context, deadline, retryHint: "hint" });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.connection.isSelf, false);
    assert.equal(outcome.connection.resolvedServerId, "srv-remote");
    assert.equal(outcome.connection.hostLabel, "win-worker");
    assert.equal(outcome.connection.targetApi, remote.api);
    assert.deepEqual(clientCalls, ["srv-remote"]);
    assert.equal(remote.state.disposed, 0);
    await outcome.connection.release();
    await outcome.connection.release();
    assert.equal(remote.state.disposed, 1, "release is idempotent: never disposed twice");
  } finally {
    deadline.dispose();
  }
});

test("G1-CHO-03: release swallows remoteApi.dispose() rejection and stays idempotent", async () => {
  let calls = 0;
  const failingRemote = {
    dispose: async () => {
      calls += 1;
      throw new Error("dispose AggregateError on dead route");
    },
  };
  const context = makeContext({ client: async () => failingRemote });
  const deadline = new QueryDeadline(1_000);
  try {
    const outcome = await resolveTargetHost({ serverId: "srv-remote", context, deadline, retryHint: "hint" });
    assert.equal(outcome.ok, true);
    await outcome.connection.release();
    await outcome.connection.release();
    assert.equal(calls, 1);
  } finally {
    deadline.dispose();
  }
});

test("resolveTargetHost sanitizes a host directory failure", async () => {
  const context = makeContext({ hostsListImpl: async () => { throw new Error("directory boom token=SECRETVALUE123"); } });
  const deadline = new QueryDeadline(1_000);
  try {
    const outcome = await resolveTargetHost({ serverId: "srv-remote", context, deadline, retryHint: "hint" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.result.isError, true);
    assert.match(outcome.result.text, /主机目录/);
    assert.ok(!outcome.result.text.includes("SECRETVALUE123"));
  } finally {
    deadline.dispose();
  }
});

test("resolveTargetHost gives up a stalled host directory within the budget and names the tool", async () => {
  const context = makeContext({ hostsListImpl: () => new Promise(() => {}) });
  const deadline = new QueryDeadline(40);
  try {
    const { result: outcome, elapsedMs } = await timed(() =>
      resolveTargetHost({ serverId: "srv-remote", context, deadline, retryHint: retryHintFor("archive_remote_workspace", 40) }));
    assert.equal(outcome.ok, false);
    assert.match(outcome.result.text, /主机目录/);
    assert.match(outcome.result.text, /40 毫秒/);
    assert.match(outcome.result.text, /archive_remote_workspace/);
    assert.ok(elapsedMs >= 35, `returned after ${elapsedMs} ms, before the budget ran out`);
  } finally {
    deadline.dispose();
  }
});

test("resolveTargetHost gives up a stalled remote connection and disposes the late client once", async () => {
  const pending = deferred();
  const remote = remoteDouble();
  const context = makeContext({ client: () => pending.promise });
  const deadline = new QueryDeadline(40);
  try {
    const { result: outcome } = await timed(() =>
      resolveTargetHost({ serverId: "srv-remote", context, deadline, retryHint: retryHintFor("archive_remote_agent", 40) }));
    assert.equal(outcome.ok, false);
    assert.equal(outcome.result.isError, true);
    assert.match(outcome.result.text, /40 毫秒/);
    assert.equal(remote.state.disposed, 0, "no client existed yet when the call returned");
    pending.resolve(remote.api);
    await settle();
    assert.equal(remote.state.disposed, 1, "the late client is disposed");
    await settle();
    assert.equal(remote.state.disposed, 1, "and disposed only once");
  } finally {
    deadline.dispose();
  }
});

test("resolveTargetHost sanitizes a remote connection failure", async () => {
  const context = makeContext({ client: async () => { throw new Error("lease failed password=SECRETVALUE123"); } });
  const deadline = new QueryDeadline(1_000);
  try {
    const outcome = await resolveTargetHost({ serverId: "srv-remote", context, deadline, retryHint: "hint" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.result.isError, true);
    assert.match(outcome.result.text, /连接/);
    assert.ok(!outcome.result.text.includes("SECRETVALUE123"));
  } finally {
    deadline.dispose();
  }
});

test("resolveTargetHost propagates host cancellation as QueryCancelled", async () => {
  const controller = new AbortController();
  const context = makeContext({ hostsListImpl: () => new Promise(() => {}), signal: controller.signal });
  const deadline = new QueryDeadline(5_000, controller.signal);
  try {
    const pending = resolveTargetHost({ serverId: "srv-remote", context, deadline, retryHint: "hint" });
    await settle();
    controller.abort();
    await assert.rejects(pending, (err) => err instanceof QueryCancelled);
  } finally {
    deadline.dispose();
  }
});

// ---- shared wording helpers ----

test("cancelledResult and retryHintFor give the shared cancellation and retry wording", () => {
  const result = cancelledResult();
  assert.equal(result.isError, true);
  assert.match(result.text, /取消/);
  const hint = retryHintFor("archive_remote_agent", 25_000);
  assert.match(hint, /list_hosts/);
  assert.match(hint, /archive_remote_agent/);
  assert.match(hint, /25000 毫秒/);
});

// ---- sanitizeErrorText: the unified redact-then-cap error exit ----

test("sanitizeErrorText redacts emails, Bearer, URL credentials, key=value secrets and long tokens", () => {
  const secret = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
  const message = `boom user@example.com Bearer sk-live-ABCDEF1234567890 https://user:pass123@host.example/ws api_key=SECRETVALUE123 ${secret}`;
  const out = sanitizeErrorText(new Error(message));
  for (const leak of ["user@example.com", "sk-live-ABCDEF1234567890", "pass123", "SECRETVALUE123", secret]) {
    assert.ok(!out.includes(leak), `must redact ${leak}`);
  }
  assert.match(out, /<REDACTED>/);
});

test("sanitizeErrorText caps at 200 chars after redaction and keeps clean short messages", () => {
  const long = "word ".repeat(60);
  const out = sanitizeErrorText(new Error(long));
  assert.ok(out.length <= 200, "bounded to strictly <= 200 chars with the ellipsis counted inside");
  assert.ok(out.endsWith("…"));
  assert.equal(sanitizeErrorText("disk write failed"), "disk write failed");
  assert.equal(sanitizeErrorText(new Error("simulated transient list failure")), "simulated transient list failure");
  assert.equal(sanitizeErrorText(42), "42");
});
