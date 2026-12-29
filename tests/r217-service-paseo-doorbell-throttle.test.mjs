import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import contribute from "../index.server.ts";
import { createDoorbellScheduler, DOORBELL_DELIVERY_RETRY_MS } from "../server/doorbell-scheduler.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

/**
 * R217 (Wave 2A) — cross-host-orchestrator v0.13.4 development:
 *   D-A2/D-A3/S-A1: service-identity PaseoApi (0.23.0 `server.paseo`, 0.22.4 lazy legacy fallback),
 *                   no RPC caller-scoped API may ever become the background scheduler/policy handle.
 *   D-A4:           transient doorbell delivery failure log throttling.
 *
 * The RPC double below mirrors @getpaseo/server@0.23.0 `openScopedPaseo` + `dispose()`: once the
 * handler promise settles, every later use throws the host's verbatim scope-ended message.
 */

const CALL_SCOPE_ENDED_MESSAGE =
  "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.";

const VIEW_RPC = "cross-host-orchestrator.get-orchestrator-view";
const CONTROL_RPC = "cross-host-orchestrator.set-scheduler-control";
const DSH_VIEW_RPC = "cross-host-orchestrator.get-dsh-policy-view";

/** 0.23.0 caller-scoped PaseoApi double: any access/call after dispose throws the host's exact error. */
function createScopedPaseo(backing) {
  let alive = true;
  let disposed = false;
  const assertAlive = () => {
    if (!alive) throw new Error(CALL_SCOPE_ENDED_MESSAGE);
  };
  const isThenable = (value) => value !== null && (typeof value === "object" || typeof value === "function") && typeof value.then === "function";
  const wrap = (value) => {
    if (value === null || value === undefined) return value;
    if (typeof value === "function") {
      return (...args) => {
        assertAlive();
        const result = value(...args);
        return isThenable(result) ? result : wrap(result);
      };
    }
    if (typeof value !== "object" || isThenable(value)) return value;
    return new Proxy(value, {
      get(target, prop, receiver) {
        assertAlive();
        const member = Reflect.get(target, prop, receiver);
        if (typeof member === "function") {
          return (...args) => {
            assertAlive();
            const result = Reflect.apply(member, target, args);
            return isThenable(result) ? result : wrap(result);
          };
        }
        return wrap(member);
      },
    });
  };
  const proxy = wrap(backing);
  return {
    proxy,
    get disposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      alive = false;
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - start >= timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

function createMockServer(values, serviceApi, { exposeServerPaseo = true } = {}) {
  const handlers = new Map();
  const hooks = [];
  let settingsListener = null;
  const state = { status: "ready", revision: "1", values };
  const settings = {
    read: async () => state,
    subscribe: (listener) => {
      settingsListener = listener;
      return () => {
        if (settingsListener === listener) settingsListener = null;
      };
    },
  };
  const server = {
    registerSettings: () => settings,
    addHook: (name, handler) => {
      const entry = { name, handler };
      hooks.push(entry);
      return () => {
        const index = hooks.indexOf(entry);
        if (index !== -1) hooks.splice(index, 1);
      };
    },
    handle: (contract, handler) => {
      handlers.set(contract.name, handler);
    },
  };
  // 0.23.0+: PluginServerContext.paseo (plugin-scope service account). 0.22.4: absent.
  if (exposeServerPaseo) server.paseo = serviceApi;
  return {
    server,
    handlers,
    hooks,
    async invoke(name, input, api) {
      const handler = handlers.get(name);
      assert.equal(typeof handler, "function", `RPC ${name} must be registered`);
      return await handler(input, api === undefined ? {} : { paseo: api });
    },
    async invokeWithScoped(name, input, backing = serviceApi) {
      const handler = handlers.get(name);
      assert.equal(typeof handler, "function", `RPC ${name} must be registered`);
      const scoped = createScopedPaseo(backing);
      try {
        return await handler(input, { paseo: scoped.proxy });
      } finally {
        scoped.dispose();
      }
    },
  };
}

function withTempEnv(dir) {
  const previous = {
    scheduler: process.env.CHO_SCHEDULER_STATE_DIR,
    data: process.env.PASEO_PLUGIN_DATA_DIR,
  };
  process.env.CHO_SCHEDULER_STATE_DIR = dir;
  process.env.PASEO_PLUGIN_DATA_DIR = dir;
  return () => {
    if (previous.scheduler === undefined) delete process.env.CHO_SCHEDULER_STATE_DIR;
    else process.env.CHO_SCHEDULER_STATE_DIR = previous.scheduler;
    if (previous.data === undefined) delete process.env.PASEO_PLUGIN_DATA_DIR;
    else process.env.PASEO_PLUGIN_DATA_DIR = previous.data;
  };
}

function seedTimeoutBell(dir, { controllerAgentId = "ctrl-1", waitKey = "R217-TIMEOUT", armedAt = Date.now() - 61 * 60_000 } = {}) {
  const document = {
    version: 1,
    doorbellPaused: false,
    nextSeq: 2,
    doorbells: [
      {
        waitKey,
        controllerAgentId,
        controllerTitle: "主控",
        label: "等待空位",
        weight: "heavy",
        hostPolicy: { include: [], exclude: [] },
        requireZeroDsh: false,
        armedAt,
        seq: 1,
      },
    ],
  };
  writeFileSync(join(dir, "scheduler-state.json"), JSON.stringify(document));
}

function makeTimeoutServiceDouble() {
  const state = { wakes: [], refreshes: 0 };
  const handle = (agentId) => ({
    refresh: async () => {
      state.refreshes += 1;
      return { agent: { id: agentId, archivedAt: null, status: "idle", title: "主控" } };
    },
    send: async (text, options) => {
      state.wakes.push({ agentId, text, options });
      return { ok: true };
    },
  });
  return {
    state,
    api: {
      hosts: {
        list: async () => ({ self: { serverId: "home", label: "本机" }, hosts: [] }),
        client: async () => {
          throw new Error("remote host client is not used by this test");
        },
      },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
        ref: handle,
      },
    },
  };
}

/* ================================================================================================ */
/* R217-01 · D-A2 integration: 0.23.0 caller-scoped RPC API is disposed after get-view/control.       */
/* The armed doorbell's 1s beat must keep evaluating through server.paseo and deliver the wake.      */
/* ================================================================================================ */

test("R217-01 0.23.0: armed doorbell keeps beating and delivers after get-orchestrator-view + set-scheduler-control RPC scopes are disposed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cho-r217-doorbell-"));
  const restoreEnv = withTempEnv(dir);
  seedTimeoutBell(dir);
  const { state, api: serviceApi } = makeTimeoutServiceDouble();
  const values = crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "本机主控", targetHosts: [] });
  const mock = createMockServer(values, serviceApi, { exposeServerPaseo: true });
  let cleanup;
  try {
    cleanup = contribute(mock.server);
    const firstView = await mock.invokeWithScoped(VIEW_RPC, {});
    assert.equal(firstView.version, 1);
    assert.equal(firstView.doorbells.length, 1, "armed bell is visible");
    const controlled = await mock.invokeWithScoped(CONTROL_RPC, { action: "set_paused", paused: false });
    assert.equal(controlled.doorbellPaused, false);
    // Both RPC caller scopes are now disposed. Only the 1s background beat can deliver the bell.
    const delivered = await waitFor(() => state.wakes.length > 0 && state.wakes[0], 8000, "timeout doorbell wake driven by background beat");
    assert.match(delivered.text, /\[一次性门铃\] 超时撤回/);
    assert.equal(delivered.options.activeTurnBehavior, "queue");
    assert.deepEqual(
      JSON.parse(readFileSync(join(dir, "scheduler-state.json"), "utf8")).doorbells,
      [],
      "delivered bell is consumed from persistent state",
    );
  } finally {
    try { cleanup?.(); } catch { /* best effort */ }
    restoreEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ================================================================================================ */
/* R217-02 · D-A2 capacity wake: a caller-scoped attach after arming must not replace the service API. */
/* ================================================================================================ */

test("R217-02 0.23.0 service identity: capacity beat + wake still succeed after a caller-scoped attachPaseo was disposed", async () => {
  const clock = { now: 1_800_000_000_000 };
  const sends = [];
  let backingListCalls = 0;
  const serviceApi = {
    hosts: {
      list: async () => {
        backingListCalls += 1;
        return { self: { serverId: "home", label: "本机" }, hosts: [] };
      },
    },
    agents: {
      ref: (agentId) => ({
        send: async (text, options) => {
          sends.push({ agentId, text, options });
          return { ok: true };
        },
      }),
    },
  };
  // Fixed service-identity source: equivalent to the 0.23.0 `server.paseo` binding.
  const paseoSource = {
    fromServer: true,
    get: () => serviceApi,
    captureLongLived: () => serviceApi,
    captureLegacyRpc: () => serviceApi,
  };
  const service = {
    async getSnapshot(paseo) {
      try {
        await paseo.hosts.list();
      } catch (error) {
        return { hosts: [], recommendedOrder: [], warnings: [], error: `读取主机目录失败：${error?.message ?? error}`, generatedAt: clock.now };
      }
      return {
        hosts: [{ serverId: "target-1", label: "目标机", status: "ok", online: true, admitted: true, isLocal: false, runningCount: 0, dshRunningCount: 0 }],
        recommendedOrder: [{ serverId: "target-1", admitted: true }],
        warnings: [],
        generatedAt: clock.now,
      };
    },
  };
  const errors = [];
  const scheduler = createDoorbellScheduler({
    service,
    now: () => clock.now,
    dataDir: null,
    setTimer: () => 1,
    clearTimer: () => {},
    beatIntervalMs: 1_000,
    getRole: () => "controller",
    paseoSource,
    inspectController: async (_paseo, agentId) => ({ alive: true, archived: false, status: "idle", title: agentId }),
    randomId: (() => {
      let next = 0;
      return () => `r217-${++next}`;
    })(),
    logError: (line) => errors.push(line),
  });
  try {
    const armed = scheduler.applyToolDoorbell({
      controllerAgentId: "ctrl-cap",
      controllerTitle: "主控",
      waitKey: "R217-CAP",
      waitLabel: "等空位",
      weight: "heavy",
      hasAcceptableHosts: false,
    });
    assert.equal(armed.action, "armed");
    scheduler.noteControllerTurnEnded("ctrl-cap");
    clock.now += 2_500;
    // Simulate the RPC-scoped API being handed to the scheduler and then disposed, as old RPC handlers did.
    const scoped = createScopedPaseo(serviceApi);
    scheduler.attachPaseo(scoped.proxy);
    scoped.dispose();
    await scheduler.beat();
    await scheduler.beat();
    assert.equal(sends.length, 1, "capacity wake delivered exactly once through the service-identity API");
    assert.match(sends[0].text, /\[一次性门铃\] 主机空位已就绪/);
    assert.deepEqual(sends[0].options.activeTurnBehavior, "queue");
    assert.equal(scheduler.getDoorbells().length, 0, "one-shot bell consumed on successful delivery");
    assert.ok(backingListCalls >= 2, "both beats evaluated through the live backing service API");
    assert.deepEqual(errors, []);
  } finally {
    scheduler.dispose();
  }
});

/* ================================================================================================ */
/* R217-03 · 0.22.4 transitional fallback: no server.paseo → single lazy legacy capture.             */
/* ================================================================================================ */

test("R217-03 0.22.4 fallback (no server.paseo): first RPC captures the plugin-level API once; later RPC API objects cannot replace it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cho-r217-legacy-"));
  const restoreEnv = withTempEnv(dir);
  seedTimeoutBell(dir);
  const { state, api: legacyApi } = makeTimeoutServiceDouble();
  const values = crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "本机主控", targetHosts: [] });
  const mock = createMockServer(values, undefined, { exposeServerPaseo: false });
  const otherApi = new Proxy({}, {
    get() {
      throw new Error("a later RPC API object must never replace the captured 0.22.4 legacy singleton");
    },
  });
  let cleanup;
  try {
    cleanup = contribute(mock.server);
    const first = await mock.invoke(VIEW_RPC, {}, legacyApi);
    assert.equal(first.version, 1);
    assert.equal(first.doorbells.length, 1);
    // Real 0.22.4 hands out the same plugin-level singleton every time; a distinct object proves the
    // capture latch ignores later RPC hand-ins instead of overwriting the background handle.
    const second = await mock.invoke(VIEW_RPC, {}, otherApi);
    assert.equal(second.version, 1);
    const delivered = await waitFor(() => state.wakes.length > 0 && state.wakes[0], 8000, "legacy-captured background wake");
    assert.match(delivered.text, /\[一次性门铃\] 超时撤回/);
    assert.equal(delivered.options.activeTurnBehavior, "queue");
  } finally {
    try { cleanup?.(); } catch { /* best effort */ }
    restoreEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ================================================================================================ */
/* R217-04 · Resolver unit contract (0.23.0 fixed service identity vs 0.22.4 lazy legacy capture).   */
/* ================================================================================================ */

test("R217-04 service resolver: server.paseo is fixed and uncapturable; legacy mode prefers hook/tool API and latches the first RPC API", async () => {
  const mod = await import("../server/service-paseo.ts");
  assert.equal(typeof mod.createServicePaseoSource, "function");
  const serverApi = { tag: "server.paseo" };
  const modern = mod.createServicePaseoSource({ paseo: serverApi });
  assert.equal(modern.fromServer, true);
  assert.equal(modern.get(), serverApi);
  const rpcScoped = { tag: "rpc-scoped" };
  const hookApi = { tag: "hook" };
  assert.equal(modern.captureLegacyRpc(rpcScoped), serverApi);
  assert.equal(modern.captureLongLived(hookApi), serverApi);
  assert.equal(modern.get(), serverApi, "0.23.0+ never stores any caller/hook API in place of server.paseo");

  const legacy = mod.createServicePaseoSource({});
  assert.equal(legacy.fromServer, false);
  assert.equal(legacy.get(), null, "0.22.4 has no server.paseo until the first context.paseo is observed");
  const firstRpc = { tag: "first-rpc" };
  const secondRpc = { tag: "second-rpc" };
  assert.equal(legacy.captureLegacyRpc(firstRpc), firstRpc);
  assert.equal(legacy.captureLegacyRpc(secondRpc), firstRpc, "only the first legacy RPC API is adopted");
  assert.equal(legacy.get(), firstRpc);
  const longLived = { tag: "hook-long-lived" };
  assert.equal(legacy.captureLongLived(longLived), longLived, "a hook/tool long-lived API is preferred over the RPC fallback");
  assert.equal(legacy.captureLegacyRpc(secondRpc), longLived);
  assert.equal(legacy.captureLongLived({ tag: "later-hook" }), longLived, "first long-lived capture remains stable");
  assert.equal(legacy.get(), longLived);

  const legacyFromHook = mod.createServicePaseoSource({});
  assert.equal(legacyFromHook.captureLongLived(longLived), longLived);
  assert.equal(legacyFromHook.captureLegacyRpc(firstRpc), longLived, "RPC fallback never overwrites an owned legacy handle");
  assert.equal(legacyFromHook.get(), longLived);
});

/* ================================================================================================ */
/* R217-05 · D-A3 integration: after get-dsh-policy-view RPC returns, background tick must still    */
/* refresh facts and naturally release a due cooldown through server.paseo.                          */
/* ================================================================================================ */

test("R217-05 0.23.0 DSH policy: background tick + due cooldown auto-recovery succeed after get-dsh-policy-view RPC scope is disposed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cho-r217-dsh-"));
  const restoreEnv = withTempEnv(dir);
  const start = Date.now();
  const dueAt = start + 3_000;
  const seed = {
    version: 1,
    authorityServerId: "ctrl-r217",
    authorityEpoch: start,
    revision: 1,
    updatedAt: start - 1_000,
    suppliers: {
      tokenplan: {
        supplierId: "tokenplan",
        state: "cooldown",
        reason: "503 unavailable",
        startedAt: start - 60_000,
        until: dueAt,
        nextProbeAt: null,
        retiredAt: null,
        holdUntil: null,
        restoredAt: null,
        lastEventIdsByHost: {},
        lastProbeAt: null,
        lastProbeClassification: null,
      },
    },
  };
  writeFileSync(join(dir, "dsh-policy-authority.json"), JSON.stringify(seed));
  const calls = { listTotal: 0, listAfterRpcReturned: 0 };
  let rpcReturned = false;
  const serviceApi = {
    hosts: {
      list: async () => {
        calls.listTotal += 1;
        if (rpcReturned) calls.listAfterRpcReturned += 1;
        return { self: { serverId: "", label: "" }, hosts: [] };
      },
      client: async () => {
        throw new Error("remote host client is not used by this test");
      },
    },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: (agentId) => ({
        refresh: async () => ({ agent: { id: agentId, archivedAt: null, status: "idle" } }),
        send: async () => ({ ok: true }),
      }),
    },
  };
  const values = crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "本机主控", targetHosts: [] });
  const mock = createMockServer(values, serviceApi, { exposeServerPaseo: true });
  let cleanup;
  try {
    cleanup = contribute(mock.server);
    const view = await mock.invokeWithScoped(DSH_VIEW_RPC, { forceRefresh: false });
    rpcReturned = true;
    assert.equal(view.role, "controller");
    assert.equal(view.suppliers.find((supplier) => supplier.canonicalSupplierId === "tokenplan")?.state, "cooldown");
    const readAuthority = () => JSON.parse(readFileSync(join(dir, "dsh-policy-authority.json"), "utf8"));
    const recovered = await waitFor(() => {
      const document = readAuthority();
      return document.suppliers.tokenplan?.state === "available" ? document : null;
    }, 9000, "background tick natural cooldown recovery after RPC scope disposal");
    assert.ok(recovered.revision >= 2, "natural expiry is a durable transition");
    assert.equal(recovered.suppliers.tokenplan.state, "available");
    assert.ok(calls.listAfterRpcReturned > 0, "background tick reached the live service API after the RPC returned");
    const refreshed = await mock.invokeWithScoped(DSH_VIEW_RPC, { forceRefresh: false });
    const supplier = refreshed.suppliers.find((entry) => entry.canonicalSupplierId === "tokenplan");
    assert.equal(supplier?.state, "available", "fresh view observes the recovered supplier");
    assert.equal(supplier?.holding, false);
  } finally {
    try { cleanup?.(); } catch { /* best effort */ }
    restoreEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ================================================================================================ */
/* R217-06 · D-A4: transient doorbell delivery failure log throttle + reset on success/cleanup.      */
/* ================================================================================================ */

function createThrottleHarness() {
  const clock = { now: 1_800_000_000_000 };
  const errors = [];
  const attempts = [];
  let mode = { kind: "fail", errorTag: "relay" };
  const fakePaseo = { agents: { ref: () => ({ send: async () => ({ ok: true }) }) } };
  const service = {
    async getSnapshot(paseo, options) {
      if (paseo !== fakePaseo) throw new Error("scheduler used an unexpected PaseoApi handle");
      if (options?.fresh !== true) throw new Error("doorbell beat must request a fresh snapshot");
      return {
        hosts: [{ serverId: "target-1", label: "目标机", status: "ok", online: true, admitted: true, isLocal: false, runningCount: 0, dshRunningCount: 0 }],
        recommendedOrder: [{ serverId: "target-1", admitted: true }],
        warnings: [],
        generatedAt: clock.now,
      };
    },
  };
  const scheduler = createDoorbellScheduler({
    service,
    now: () => clock.now,
    dataDir: null,
    setTimer: () => 1,
    clearTimer: () => {},
    beatIntervalMs: 1_000,
    getRole: () => "controller",
    inspectController: async (_paseo, agentId) => ({ alive: true, archived: false, status: "idle", title: agentId }),
    sendWake: async (input) => {
      attempts.push({ at: clock.now, kind: input.kind, waitKeys: [...input.waitKeys], controllerAgentId: input.controllerAgentId });
      if (mode.kind === "fail") {
        throw new Error(
          `temporary ${mode.errorTag} failure #${attempts.length}: token=super-secret-token-value at C:\\Users\\Alice\\secret\\transport.txt`,
        );
      }
      return { ok: true };
    },
    randomId: (() => {
      let next = 0;
      return () => `r217-throttle-${++next}`;
    })(),
    logError: (line) => errors.push(line),
  });
  scheduler.attachPaseo(fakePaseo);
  const arm = (waitKey) => {
    const armed = scheduler.applyToolDoorbell({
      controllerAgentId: "ctrl-1",
      controllerTitle: "主控",
      waitKey,
      waitLabel: "等空位",
      weight: "heavy",
      hasAcceptableHosts: false,
    });
    assert.equal(armed.action, "armed");
    scheduler.noteControllerTurnEnded("ctrl-1");
    clock.now += 2_500;
  };
  return {
    clock,
    errors,
    attempts,
    scheduler,
    arm,
    setMode(next) { mode = next; },
    /** Hardware recovery needs two consecutive beats; the second one performs the delivery attempt. */
    async attemptBeat() {
      await scheduler.beat();
      await scheduler.beat();
    },
    dispose() { scheduler.dispose(); },
  };
}

test("R217-06 D-A4: 20 consecutive transient 30s-retry delivery failures are log-throttled, sanitized, and reset by a successful delivery", async () => {
  const h = createThrottleHarness();
  try {
    h.arm("R217-T1");
    await h.attemptBeat();
    assert.equal(h.attempts.length, 1, "first transient delivery attempt failed and retained the bell");
    assert.equal(h.scheduler.getDoorbells().length, 1);
    assert.equal(h.errors.length, 1, "first failure is logged immediately");
    assert.match(h.errors[0], /唤醒投递失败/);
    assert.match(h.errors[0], /累计第 1 次/);
    assert.equal(h.errors[0].includes("super-secret-token-value"), false, "token stays redacted");
    assert.equal(h.errors[0].includes("C:\\Users\\Alice"), false, "absolute path stays redacted");

    const retryDelayFor = (failures) => DOORBELL_DELIVERY_RETRY_MS[Math.min(failures - 1, DOORBELL_DELIVERY_RETRY_MS.length - 1)];
    for (let failure = 2; failure <= 20; failure += 1) {
      h.clock.now += retryDelayFor(failure - 1);
      await h.scheduler.beat();
      assert.equal(h.attempts.length, failure, `attempt ${failure} happened after the previous backoff`);
    }
    assert.equal(h.attempts.length, 20, "20 consecutive failures observed");
    assert.equal(h.scheduler.getDoorbells().length, 1, "all 20 failures retained the bell");
    assert.ok(h.errors.length >= 3, "first + every 10th / >=60s still produce diagnostic lines");
    assert.ok(h.errors.length <= 10, `20 failures must be heavily throttled, got ${h.errors.length} lines`);
    const counts = h.errors.map((line) => Number(line.match(/累计第 (\d+) 次/)?.[1] ?? NaN));
    assert.deepEqual(counts, [...counts].sort((a, b) => a - b), "cumulative failure counts are monotonic");
    for (const line of h.errors) {
      assert.match(line, /唤醒投递失败/);
      assert.match(line, /累计第 \d+ 次/);
      assert.equal(line.includes("super-secret-token-value"), false, "every throttled line is sanitized");
      assert.equal(line.includes("C:\\Users\\Alice"), false, "every throttled line redacts paths");
    }
    assert.ok(counts.includes(10), "the 10th cumulative failure is logged");
    assert.ok(counts.includes(20), "the 20th cumulative failure is logged");
    assert.equal(counts[0], 1, "the first line carries cumulative count 1");

    // Recovery: the next due beat succeeds and consumes the bell.
    h.setMode({ kind: "ok" });
    h.clock.now += retryDelayFor(20);
    await h.scheduler.beat();
    assert.equal(h.attempts.length, 21, "recovered delivery attempted once");
    assert.equal(h.scheduler.getDoorbells().length, 0, "successful delivery consumed the bell");

    // Reset on success: the next streak starts again at cumulative failure 1 and logs immediately.
    h.setMode({ kind: "fail", errorTag: "second-streak" });
    const errorsBefore = h.errors.length;
    h.arm("R217-T2");
    await h.attemptBeat();
    assert.equal(h.attempts.length, 22, "new streak failure attempted");
    assert.equal(h.errors.length, errorsBefore + 1, "first failure after recovery is logged immediately");
    assert.match(h.errors[h.errors.length - 1], /累计第 1 次/, "failure counter reset after successful delivery");
    assert.equal(h.errors[h.errors.length - 1].includes("super-secret-token-value"), false);
  } finally {
    h.dispose();
  }
});

test("R217-07 D-A4: cancelling/cleaning a doorbell resets its failure throttle and backoff state", async () => {
  const h = createThrottleHarness();
  try {
    h.arm("R217-C1");
    await h.attemptBeat();
    h.clock.now += DOORBELL_DELIVERY_RETRY_MS[0];
    await h.scheduler.beat();
    assert.equal(h.attempts.length, 2, "second consecutive failure observed");
    assert.equal(h.errors.length, 1, "second close failure is suppressed below the every-10 / 60s gate");
    assert.equal(h.scheduler.cancelDoorbell("ctrl-1", "R217-C1"), true);
    assert.equal(h.scheduler.getDoorbells().length, 0);

    // Re-arm after explicit cleanup: the next transient failure must log immediately with count 1.
    h.arm("R217-C2");
    await h.attemptBeat();
    assert.equal(h.attempts.length, 3, "failure after cleanup attempted");
    assert.equal(h.errors.length, 2, "cleanup reset the throttle so the next failure is logged immediately");
    assert.match(h.errors[h.errors.length - 1], /累计第 1 次/);
    assert.match(h.errors[h.errors.length - 1], /1000ms 后重试/, "backoff restarted from the first delay after cleanup");
  } finally {
    h.dispose();
  }
});
