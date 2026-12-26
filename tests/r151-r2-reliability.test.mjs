import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";

/**
 * R151 r2 — independent review must-fix regression suite.
 *
 * M-01 exercises the REAL installed @getpaseo/client 0.22.4: createHostClient() returns a real
 * DaemonClient connected over an in-memory mock transport that speaks the actual strict wire
 * protocol (hello -> server_info, hosts.list, hosts.route.open, routed fetch_agents_request and
 * routed plugin.rpc.invoke.request). createPaseoApi(origin) is the exact API handed to plugins;
 * it has no invokePluginRpc. The production facts reader must therefore use the DaemonClient
 * capability directly and deliver real remote facts into getSnapshot -> claim -> doorbell.
 *
 * M-02/M-03/M-04 use the real HostLoadService + real doorbell scheduler with only the host facts
 * boundary, clock, timers and sender controllable, exactly like the r1 unit harness.
 */

const T0 = 1_900_000_000_000;
const COMPANY = "pc-company";
const HOME = "pc-home";
const LOCAL = "pc-local";
const A = "ctrl-a";
const B = "ctrl-b";

const loadScheduler = async () => {
  const [{ createHostLoadService }, schedulerModule, toolModule, lifecycleModule, { crossHostOrchestratorSettingsSchema }] = await Promise.all([
    import("../server/host-load.ts"),
    import("../server/doorbell-scheduler.ts"),
    import("../server/host-load-tool.ts"),
    import("../server/scheduler-lifecycle.ts"),
    import("../shared/settings.ts"),
  ]);
  return { createHostLoadService, ...schedulerModule, ...toolModule, ...lifecycleModule, crossHostOrchestratorSettingsSchema };
};

function schedulerFacts(serverId, label, overrides = {}) {
  return {
    serverId,
    hostname: `${label}-host`,
    platform: "win32",
    cpuCores: 8,
    cpuUsageRatio: 0.1,
    cpuUsedCores: 0.8,
    cpuPercent: 10,
    cpuReady: true,
    totalMemMB: 65536,
    availMemMB: 40000,
    usedMemMB: 25536,
    memUsageRatio: 25536 / 65536,
    memPercent: 39,
    containerCapped: false,
    capacityState: "open",
    cpuAvg60s: 0.1,
    runningCount: 0,
    dshRunningCount: 0,
    sampledAt: T0,
    ...overrides,
  };
}

async function schedulerHarness(options = {}) {
  const mod = await loadScheduler();
  const clock = { now: options.now ?? T0, ticks: 0 };
  const timers = new Map();
  const setTimer = (cb, ms) => {
    const id = ++clock.ticks;
    timers.set(id, { at: clock.now + Math.max(0, ms), cb });
    return id;
  };
  const clearTimer = (id) => { timers.delete(id); };
  const errors = [];
  const inspections = new Map(Object.entries(options.inspections ?? {}));
  const factsByServer = {
    [COMPANY]: schedulerFacts(COMPANY, "公司-pc"),
    [HOME]: schedulerFacts(HOME, "家-pc"),
    [LOCAL]: schedulerFacts(LOCAL, "本机主控"),
    ...(options.facts ?? {}),
  };
  const agentsByServer = { [COMPANY]: [], [HOME]: [], [LOCAL]: [] };
  const targetHosts = [
    { label: "公司-pc", serverId: COMPANY, os: "windows" },
    { label: "家-pc", serverId: HOME, os: "windows" },
  ];
  const settings = mod.crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "本机主控", targetHosts });
  const paseo = {
    hosts: {
      list: async () => ({ self: { serverId: LOCAL, label: "本机主控" }, hosts: targetHosts.map((target) => ({ ...target, enabled: true, status: "online" })) }),
      client: async (serverId) => ({ agents: { list: async () => ({ entries: agentsByServer[serverId].map((agent) => ({ agent })), pageInfo: { hasMore: false } }) }, dispose: async () => {} }),
    },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: (agentId) => ({
        refresh: async () => {
          const inspection = inspections.get(agentId);
          if (!inspection || inspection.archived) return { agent: { id: agentId, archivedAt: new Date(clock.now).toISOString(), status: "closed" } };
          return { agent: { id: agentId, status: inspection.status ?? "idle", title: inspection.title ?? null } };
        },
        send: async () => ({ ok: true }),
      }),
    },
  };
  const service = mod.createHostLoadService({
    getSettings: () => settings,
    now: () => clock.now,
    readHostFacts: async ({ serverId }) => ({ ...factsByServer[serverId], sampledAt: clock.now }),
  });
  const scheduler = mod.createDoorbellScheduler({
    service,
    now: () => clock.now,
    dataDir: options.dataDir === undefined ? null : options.dataDir,
    setTimer,
    clearTimer,
    getRole: () => "controller",
    logError: (line) => errors.push(line),
    ...(options.sendWake ? { sendWake: options.sendWake } : {}),
    ...(options.inspectController
      ? { inspectController: options.inspectController }
      : {
          inspectController: async (_paseo, agentId) => {
            const inspection = inspections.get(agentId);
            if (!inspection || inspection.archived) return { alive: false, archived: true };
            return { alive: true, archived: false, status: inspection.status ?? "idle", title: inspection.title ?? null };
          },
        }),
  });
  scheduler.attachPaseo(paseo);
  const tool = mod.createListHostLoadTool({ service, scheduler });
  const ctx = (agentId, title = agentId === A ? "主控A" : "主控B") => ({
    agent: { id: agentId, title, provider: "claude", workspaceId: null, parentAgentId: null, cwd: "/e", background: false, metadata: {} },
    paseo,
    signal: new AbortController().signal,
  });
  return {
    mod, clock, errors, factsByServer, paseo, service, scheduler, tool,
    call: (input, agentId = A) => tool.execute(input, ctx(agentId)),
    mutate: (serverId, overrides) => Object.assign(factsByServer[serverId], overrides),
    idle: (agentId, at = clock.now) => {
      clock.now = at;
      scheduler.noteControllerTurnEnded(agentId);
      clock.now = at + 2_000;
    },
    beat: async () => {
      scheduler.attachPaseo(paseo);
      await scheduler.beat(paseo);
    },
    dispose: () => {
      scheduler.dispose();
      service.dispose();
    },
  };
}

/* ---------------------------------------------------------------------------------------------- */
/* M-02 — pausing while an earlier group is in flight must never delete unsent groups.            */
/* ---------------------------------------------------------------------------------------------- */

test("R151 r2 M-02: setPaused(true) while first group is in flight commits only that group; unsent groups stay armed and ring after resume", async () => {
  const sends = [];
  let releaseFirst = null;
  const h = await schedulerHarness({
    facts: {
      [COMPANY]: schedulerFacts(COMPANY, "公司-pc", { availMemMB: 10000, runningCount: 1 }),
      [HOME]: schedulerFacts(HOME, "家-pc", { availMemMB: 10000, runningCount: 1 }),
    },
    inspections: { [A]: { status: "idle", title: "主控A" }, [B]: { status: "idle", title: "主控B" } },
    sendWake: async (input) => {
      sends.push({ ...input });
      if (sends.length === 1) {
        return await new Promise((resolve) => { releaseFirst = resolve; });
      }
      return { ok: true };
    },
  });
  try {
    assert.equal(h.scheduler.getDoorbells().length, 0);
    await h.call({ waitKey: "A-FIRST", waitLabel: "A 第一组" }, A);
    await h.call({ waitKey: "B-SECOND", waitLabel: "B 第二组" }, B);
    await h.idle(A);
    await h.idle(B);
    h.mutate(COMPANY, { availMemMB: 40000, runningCount: 0 });
    h.mutate(HOME, { availMemMB: 40000, runningCount: 0 });

    const firstBeat = h.beat();
    for (let i = 0; i < 100 && sends.length === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sends.length, 1, "first group started delivery and is awaiting the sender");
    assert.deepEqual(sends[0].waitKeys, ["A-FIRST"], "strict FIFO starts controller A first");
    assert.equal(h.scheduler.getDoorbells().length, 2, "NONE of the groups may be deleted before its own send succeeds");

    // r2 requirement: pause arrives while group #1 is still awaiting sendWake.
    h.scheduler.setPaused(true);
    releaseFirst({ ok: true });
    await firstBeat;

    assert.equal(sends.length, 1, "group #2 was not started after pause became effective");
    assert.deepEqual(
      h.scheduler.getDoorbells().map((bell) => bell.waitKey),
      ["B-SECOND"],
      "only the completed first group is consumed; unsent second group remains armed",
    );
  } catch (error) {
    if (releaseFirst) releaseFirst({ ok: true });
    throw error;
  } finally {
    h.dispose();
  }
});

test("R151 r2 M-02 disk: only successfully sent group is removed while paused; resume retries remaining group", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cho-r151-r2-m02-"));
  const sends = [];
  let releaseFirst = null;
  const h = await schedulerHarness({
    dataDir: dir,
    facts: {
      [COMPANY]: schedulerFacts(COMPANY, "公司-pc", { availMemMB: 10000, runningCount: 1 }),
      [HOME]: schedulerFacts(HOME, "家-pc", { availMemMB: 10000, runningCount: 1 }),
    },
    inspections: { [A]: { status: "idle", title: "主控A" }, [B]: { status: "idle", title: "主控B" } },
    sendWake: async (input) => {
      sends.push({ ...input });
      if (sends.length === 1) return await new Promise((resolve) => { releaseFirst = resolve; });
      return { ok: true };
    },
  });
  try {
    await h.call({ waitKey: "A-FIRST" }, A);
    await h.call({ waitKey: "B-SECOND" }, B);
    await h.idle(A);
    await h.idle(B);
    h.mutate(COMPANY, { availMemMB: 40000, runningCount: 0 });
    h.mutate(HOME, { availMemMB: 40000, runningCount: 0 });
    const firstBeat = h.beat();
    for (let i = 0; i < 100 && sends.length === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sends.length, 1);
    h.scheduler.setPaused(true);
    releaseFirst({ ok: true });
    await firstBeat;
    const statePath = join(dir, "scheduler-state.json");
    const whilePaused = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(whilePaused.doorbellPaused, true);
    assert.deepEqual(whilePaused.doorbells.map((bell) => `${bell.controllerAgentId}:${bell.waitKey}`), [`${B}:B-SECOND`], "atomic state keeps exactly the unsent group");
    assert.equal(h.scheduler.getDoorbells().length, 1);

    h.scheduler.setPaused(false);
    await h.beat();
    assert.equal(sends.length, 2, "resume re-evaluates and delivers the preserved group exactly once");
    assert.deepEqual(sends[1].waitKeys, ["B-SECOND"]);
    assert.equal(h.scheduler.getDoorbells().length, 0);
    const afterResume = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(afterResume.doorbellPaused, false);
    assert.deepEqual(afterResume.doorbells, []);
  } finally {
    if (releaseFirst) releaseFirst({ ok: true });
    h.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------------------------------------- */
/* M-03 — a failed send must retain the bell; bounded backoff retries; terminal errors clean.     */
/* ---------------------------------------------------------------------------------------------- */

test("R151 r2 M-03 capacity: failed sendWake keeps the bell, logs a redacted bounded-backoff error, and next successful beat delivers once", async () => {
  const attempts = [];
  let failFirst = true;
  const h = await schedulerHarness({
    facts: {
      [COMPANY]: schedulerFacts(COMPANY, "公司-pc", { availMemMB: 10000, runningCount: 1 }),
      [HOME]: schedulerFacts(HOME, "家-pc", { availMemMB: 10000, runningCount: 1 }),
    },
    inspections: { [A]: { status: "idle", title: "主控A" } },
    sendWake: async (input) => {
      attempts.push({ ...input });
      if (failFirst) {
        failFirst = false;
        throw new Error("temporary socket reset token=super-secret-token-value at C:\\Users\\Alice\\secret\\transport.txt");
      }
      return { ok: true };
    },
  });
  try {
    await h.call({ waitKey: "RETRY-CAP", waitLabel: "容量重试" }, A);
    await h.idle(A);
    h.mutate(COMPANY, { availMemMB: 40000, runningCount: 0 });
    h.mutate(HOME, { availMemMB: 40000, runningCount: 0 });
    await h.beat();
    assert.equal(attempts.length, 1, "first send was attempted");
    assert.equal(attempts[0].kind, "capacity");
    assert.deepEqual(h.scheduler.getDoorbells().map((bell) => bell.waitKey), ["RETRY-CAP"], "failed delivery MUST NOT consume the bell");
    assert.equal(h.errors.length, 1, "one sanitized delivery failure is logged");
    assert.match(h.errors[0], /唤醒投递失败/);
    assert.equal(h.errors[0].includes("super-secret-token-value"), false, "credential is redacted in the logged error");
    assert.equal(h.errors[0].includes("C:\\Users\\Alice"), false, "absolute path is redacted in the logged error");
    assert.ok(h.errors[0].length < 300);

    // Immediate same-tick retry is suppressed by bounded backoff.
    await h.beat();
    assert.equal(attempts.length, 1, "backoff prevents a hot retry loop");
    assert.equal(h.scheduler.getDoorbells().length, 1);
    // The next beat after the short backoff retries and succeeds.
    h.clock.now += 1_000;
    await h.beat();
    assert.equal(attempts.length, 2, "retry after backoff re-sends the retained bell");
    assert.deepEqual(attempts[1].waitKeys, ["RETRY-CAP"]);
    assert.equal(attempts[1].messageId === attempts[0].messageId, false, "a retry gets a fresh messageId for queue idempotency");
    assert.equal(h.scheduler.getDoorbells().length, 0, "bell is consumed only after successful delivery");
    h.clock.now += 5_000;
    await h.beat();
    assert.equal(attempts.length, 2, "one-shot semantics still hold after successful retry");
  } finally {
    h.dispose();
  }
});

test("R151 r2 M-03 timeout: failed terminal notice retains the overdue bell and is retried to exactly one successful timeout", async () => {
  const attempts = [];
  let failFirst = true;
  const h = await schedulerHarness({
    facts: {
      [COMPANY]: schedulerFacts(COMPANY, "公司-pc", { availMemMB: 7000, runningCount: 0 }),
      [HOME]: schedulerFacts(HOME, "家-pc", { availMemMB: 7000, runningCount: 0 }),
    },
    inspections: { [A]: { status: "idle", title: "主控A" } },
    sendWake: async (input) => {
      attempts.push({ ...input });
      if (failFirst) {
        failFirst = false;
        throw new Error("temporary upstream disconnect: password=ultra-secret-password");
      }
      return { ok: true };
    },
  });
  try {
    await h.call({ waitKey: "RETRY-TIMEOUT", waitLabel: "终态重试" }, A);
    await h.idle(A);
    h.clock.now += 60 * 60 * 1000 + 1_000;
    await h.beat();
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].kind, "timeout");
    assert.equal(h.scheduler.getDoorbells().length, 1, "failed timeout notice is NOT silently consumed");
    assert.equal(h.errors.length, 1);
    assert.match(h.errors[0], /唤醒投递失败/);
    assert.equal(h.errors[0].includes("ultra-secret-password"), false);

    await h.beat();
    assert.equal(attempts.length, 1, "timeout retry also respects bounded backoff");
    assert.equal(h.scheduler.getDoorbells().length, 1);
    h.clock.now += 1_000;
    await h.beat();
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].kind, "timeout");
    assert.deepEqual(attempts[1].waitKeys, ["RETRY-TIMEOUT"]);
    assert.equal(h.scheduler.getDoorbells().length, 0, "terminal notice consumed after successful retry");
    h.clock.now += 120_000;
    await h.beat();
    assert.equal(attempts.length, 2, "terminal timeout notice is delivered exactly once");
  } finally {
    h.dispose();
  }
});

test("R151 r2 M-03 terminal owner: explicit archived/missing delivery error silently cleans that owner and sends no retry", async () => {
  const attempts = [];
  const h = await schedulerHarness({
    facts: {
      [COMPANY]: schedulerFacts(COMPANY, "公司-pc", { availMemMB: 10000, runningCount: 1 }),
      [HOME]: schedulerFacts(HOME, "家-pc", { availMemMB: 10000, runningCount: 1 }),
    },
    inspections: { [A]: { status: "idle", title: "主控A" } },
    sendWake: async (input) => {
      attempts.push({ ...input });
      throw Object.assign(new Error("controller agent archived"), { code: "AGENT_ARCHIVED" });
    },
  });
  try {
    await h.call({ waitKey: "GONE-OWNER" }, A);
    await h.idle(A);
    h.mutate(COMPANY, { availMemMB: 40000, runningCount: 0 });
    h.mutate(HOME, { availMemMB: 40000, runningCount: 0 });
    await h.beat();
    assert.equal(attempts.length, 1);
    assert.equal(h.scheduler.getDoorbells().length, 0, "explicitly archived/missing owner is cleaned silently");
    assert.equal(h.errors.length, 0, "terminal owner error is silent, not a transient delivery failure");
    h.clock.now += 5_000;
    await h.beat();
    assert.equal(attempts.length, 1, "dead owner is never retried");
  } finally {
    h.dispose();
  }
});

/* ---------------------------------------------------------------------------------------------- */
/* M-04 — archive hook must clean restored owners by inspecting live doorbell storage.            */
/* ---------------------------------------------------------------------------------------------- */

test("R151 r2 M-04: restored persisted owner is silently cleaned immediately by agent.archive.after and receives zero timeout even after 60min", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cho-r151-r2-m04-"));
  try {
    const first = await schedulerHarness({
      dataDir: dir,
      facts: {
        [COMPANY]: schedulerFacts(COMPANY, "公司-pc", { availMemMB: 7000, runningCount: 0 }),
        [HOME]: schedulerFacts(HOME, "家-pc", { availMemMB: 7000, runningCount: 0 }),
      },
      sendWake: async () => ({ ok: true }),
    });
    try {
      await first.call({ waitKey: "RESTORED-OWNER", waitLabel: "重启恢复主控" }, A);
      assert.equal(first.scheduler.getDoorbells().length, 1);
      const persisted = JSON.parse(readFileSync(join(dir, "scheduler-state.json"), "utf8"));
      assert.deepEqual(persisted.doorbells.map((bell) => `${bell.controllerAgentId}:${bell.waitKey}`), [`${A}:RESTORED-OWNER`]);
    } finally {
      first.dispose();
    }

    const sends = [];
    const second = await schedulerHarness({
      dataDir: dir,
      facts: {
        [COMPANY]: schedulerFacts(COMPANY, "公司-pc", { availMemMB: 7000, runningCount: 0 }),
        [HOME]: schedulerFacts(HOME, "家-pc", { availMemMB: 7000, runningCount: 0 }),
      },
      inspections: { [A]: { status: "idle", title: "恢复后的主控A" } },
      sendWake: async (input) => { sends.push({ ...input }); return { ok: true }; },
    });
    try {
      assert.equal(second.scheduler.getDoorbells().length, 1, "bell restored from disk before lifecycle hooks");
      await second.scheduler.restore(second.paseo);
      assert.equal(second.scheduler.getDoorbells().length, 1);

      const hooks = new Map();
      const server = { addHook: (name, handler) => { hooks.set(name, handler); return () => hooks.delete(name); } };
      const lifecycle = second.mod.registerSchedulerLifecycle(server, second.scheduler);
      try {
        // No noteControllerRoot / no roots entry: restored owner exists only in persisted doorbell storage.
        const archiveHook = hooks.get("agent.archive.after");
        assert.equal(typeof archiveHook, "function");
        await archiveHook({ agent: { id: A, title: "恢复后的主控A", archivedAt: new Date(second.clock.now).toISOString() } }, { paseo: second.paseo });
        assert.equal(second.scheduler.getDoorbells().length, 0, "archive hook directly finds restored owner in doorbell storage and cleans immediately");
        const persisted = JSON.parse(readFileSync(join(dir, "scheduler-state.json"), "utf8"));
        assert.deepEqual(persisted.doorbells, [], "silent cleanup is atomically persisted");

        second.clock.now += 60 * 60 * 1000 + 120_000;
        await second.beat();
        await second.beat();
        assert.equal(sends.length, 0, "archived restored owner receives no timeout notice even long after 60min");
        assert.equal(second.errors.length, 0, "silent cleanup emits no error noise");
      } finally {
        lifecycle.remove();
      }
    } finally {
      second.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------------------------------------- */
/* M-01 — real @getpaseo/client wire integration through createHostFactsReader.                   */
/* ---------------------------------------------------------------------------------------------- */

class InMemoryPaseoDaemon {
  constructor() {
    this.remoteId = "srv_mock_remote";
    this.localId = "srv_mock_controller";
    this.remoteFacts = null;
    this.localFacts = null;
    this.rpcCalls = [];
    this.routeCounter = 0;
    this.connections = new Set();
  }

  createTransportFactory() {
    return () => {
      const conn = { messageHandlers: new Set(), openHandlers: new Set(), closeHandlers: new Set(), closed: false };
      conn.transport = {
        local: true,
        supportsDrain: true,
        send: (data) => {
          if (typeof data !== "string") throw new Error(`unexpected binary frame in lightweight mock (${data?.byteLength ?? data?.length ?? "?"} bytes)`);
          this.handleText(conn, data);
        },
        close: (code, reason) => {
          if (conn.closed) return;
          conn.closed = true;
          this.connections.delete(conn);
          for (const handler of conn.closeHandlers) handler({ code, reason });
        },
        onMessage: (handler) => { conn.messageHandlers.add(handler); return () => conn.messageHandlers.delete(handler); },
        onOpen: (handler) => { conn.openHandlers.add(handler); return () => conn.openHandlers.delete(handler); },
        onClose: (handler) => { conn.closeHandlers.add(handler); return () => conn.closeHandlers.delete(handler); },
        onError: () => () => {},
      };
      this.connections.add(conn);
      queueMicrotask(() => { if (!conn.closed) for (const handler of conn.openHandlers) handler(); });
      return conn.transport;
    };
  }

  deliver(conn, inner) {
    if (conn.closed) return;
    const wire = JSON.stringify({ type: "session", message: inner });
    for (const handler of conn.messageHandlers) {
      try { void Promise.resolve(handler(wire, false)).catch(() => {}); } catch { /* strict codec diagnostics are not needed here */ }
    }
  }

  serverInfo(serverId, hostname) {
    return {
      type: "status",
      payload: {
        status: "server_info",
        protocolVersion: 1,
        serverId,
        hostname,
        version: "0.22.4",
        features: { connectedHosts: true, hostMultiplexing: true, backgroundAgents: true, backgroundWorkspaces: true },
        capabilities: {},
      },
    };
  }

  emptyAgentsResponse(requestId) {
    return { type: "fetch_agents_response", payload: { requestId, entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: "" } } };
  }

  handleText(conn, data) {
    let message;
    try { message = JSON.parse(data); } catch { return; }
    if (message.type === "session" && message.message) message = message.message;
    if (message.type === "hello") {
      this.deliver(conn, this.serverInfo(this.localId, "mock-controller"));
      return;
    }
    if (message.type === "fetch_agents_request") {
      this.deliver(conn, this.emptyAgentsResponse(message.requestId));
      return;
    }
    if (message.type === "hosts.list.request") {
      this.deliver(conn, {
        type: "hosts.list.response",
        payload: {
          requestId: message.requestId,
          directory: {
            self: { serverId: this.localId, label: "mock-controller" },
            hosts: [{
              registrationId: "hst_mock_remote", serverId: this.remoteId, label: "mock-remote",
              source: { id: "owner", key: "mock" }, metadata: {}, enabled: true, status: "online",
              targetDescription: "mock://remote-lightweight", lastOnlineAt: new Date(T0).toISOString(), nextRetryAt: null, error: null, version: "0.22.4", permissions: ["daemon.read"],
            }],
          },
        },
      });
      return;
    }
    if (message.type === "plugin.rpc.invoke.request") {
      this.rpcCalls.push({ scope: "local", serverId: this.localId, pluginId: message.pluginId, method: message.method, input: message.input });
      this.deliver(conn, { type: "plugin.rpc.invoke.response", payload: { requestId: message.requestId, output: this.localFacts } });
      return;
    }
    if (message.type === "hosts.route.open.request") {
      this.routeCounter += 1;
      const routeId = `route_mock_${this.routeCounter}`;
      this.deliver(conn, { type: "hosts.route.open.response", payload: { requestId: message.requestId, routeId } });
      return;
    }
    if (message.type === "hosts.route.close.request") return;
    if (message.type === "hosts.route.frame.request") {
      // Real routed SDK frames arriving at the controller's local daemon are forwarded raw.
      this.handleRouted(conn, message.routeId, message.data);
    }
  }

  handleRouted(conn, routeId, raw) {
    if (typeof raw !== "string") return;
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.type === "session" && message.message) message = message.message;
    const reply = (inner) => this.deliver(conn, {
      type: "hosts.route.frame",
      payload: { subscriptionId: routeId, data: JSON.stringify({ type: "session", message: inner }), binary: false },
    });
    if (message.type === "hello") {
      reply(this.serverInfo(this.remoteId, "mock-remote"));
      return;
    }
    if (message.type === "fetch_agents_request") {
      reply(this.emptyAgentsResponse(message.requestId));
      return;
    }
    if (message.type === "plugin.rpc.invoke.request") {
      this.rpcCalls.push({ scope: "remote", routeId, serverId: this.remoteId, pluginId: message.pluginId, method: message.method, input: message.input });
      reply({ type: "plugin.rpc.invoke.response", payload: { requestId: message.requestId, output: this.remoteFacts } });
    }
  }

  closeAll() {
    for (const conn of [...this.connections]) conn.transport.close(1000, "test done");
  }
}

test("R151 r2 M-01 real SDK: createHostFactsReader uses real DaemonClient.invokePluginRpc over routed wire frames; getSnapshot/admit/claim/doorbell all work", async () => {
  const daemon = new InMemoryPaseoDaemon();
  const remoteAvailable = schedulerFacts(daemon.remoteId, "mock-remote", {
    hostname: "mock-remote", platform: "linux", cpuAvg60s: 0.12, cpuPercent: 12, availMemMB: 40000, usedMemMB: 25536, memUsageRatio: 25536 / 65536, memPercent: 39, runningCount: 0, dshRunningCount: 0,
  });
  daemon.remoteFacts = remoteAvailable;
  const origin = createHostClient("ws://mock-controller/ws", {
    clientId: "cho-r151-r2-wire-controller",
    clientType: "cli",
    reconnect: { enabled: false },
    connectTimeoutMs: 2_000,
    livenessHeartbeat: false,
    transportFactory: daemon.createTransportFactory(),
  });
  let reader = null;
  try {
    // Contract check against the real installed SDK: the API handed to plugin handlers is NOT DaemonClient.
    assert.equal(typeof origin.invokePluginRpc, "function", "real createHostClient returns real DaemonClient with invokePluginRpc");
    const paseo = createPaseoApi(origin);
    assert.equal(typeof paseo.invokePluginRpc, "undefined", "real @getpaseo/client 0.22.4 createPaseoApi has no invokePluginRpc");
    assert.equal(typeof paseo.hosts.client, "function");
    await origin.connect();
    assert.equal(origin.getLastServerInfoMessage()?.serverId, daemon.localId);

    const factsModule = await import("../server/host-facts-client.ts");
    assert.equal(typeof factsModule.createHostFactsReader, "function", "production must provide a real DaemonClient-backed facts reader");
    reader = factsModule.createHostFactsReader({ origin });
    const mod = await loadScheduler();
    const clock = { now: T0 };
    const settings = mod.crossHostOrchestratorSettingsSchema.parse({
      enabled: true,
      controllerLabel: "本机主控",
      targetHosts: [{ label: "mock-remote", serverId: daemon.remoteId, os: "linux" }],
    });
    const localFacts = schedulerFacts(daemon.localId, "mock-controller", { hostname: "mock-controller" });
    daemon.localFacts = { ...localFacts, sampledAt: clock.now };
    // No mocked readHostFacts: HostLoadService itself reads BOTH local and remote through the real
    // createHostFactsReader / real DaemonClient (origin.invokePluginRpc for self, routed for remote).
    const service = mod.createHostLoadService({ getSettings: () => settings, now: () => clock.now, monotonicNow: () => clock.now, hostFactsReader: reader });
    try {
      // 1) Real getSnapshot gets CPU avg / available memory / counts over real plugin.rpc frames.
      const snap = await service.getSnapshot(paseo, { fresh: true, taskWeight: "heavy" });
      assert.equal(snap.error, undefined, `snapshot must not fail: ${snap.error ?? ""}`);
      const remote = snap.hosts.find((host) => host.serverId === daemon.remoteId);
      assert.ok(remote, "remote host present in real snapshot");
      assert.equal(remote.status, "ok", `remote facts must be ok, got ${remote.status}: ${remote.error ?? ""}`);
      assert.equal(remote.cpuAvg60s, 0.12);
      assert.equal(remote.availMemMB, 40000);
      assert.equal(remote.runningCount, 0);
      assert.equal(remote.dshRunningCount, 0);
      assert.ok(snap.recommendedOrder.some((entry) => entry.serverId === daemon.remoteId && entry.admitted === true), "remote real-facts host is admitted by the pure elastic engine");
      const remoteRpcCalls = daemon.rpcCalls.filter((call) => call.scope === "remote");
      assert.ok(remoteRpcCalls.length >= 1, "wire carried real plugin.rpc.invoke.request frames through a real host route");
      assert.ok(remoteRpcCalls.some((call) => call.pluginId === "cross-host-orchestrator" && call.method === "cross-host-orchestrator.get-host-resources" && call.input && typeof call.input === "object" && Object.keys(call.input).length === 0), "remote pluginId/method/input match the registered facts RPC contract");

      // 2) Atomic claim on that real admitted remote host succeeds.
      const claim = service.tryClaimDispatch(daemon.remoteId, "heavy");
      assert.equal(claim.granted, true, `remote claim must be granted: ${claim.reason ?? ""}`);
      assert.equal(claim.serverId, daemon.remoteId);
      assert.equal(service.getActiveReservations().length, 1);
    } finally {
      service.dispose();
    }

    // 3) A fresh scheduler backed by the same real facts reader arms while remote is constrained,
    //    then rings on the real running-count drop once the mock target becomes free.
    daemon.localFacts = { ...localFacts, sampledAt: clock.now };
    const service2 = mod.createHostLoadService({ getSettings: () => settings, now: () => clock.now, monotonicNow: () => clock.now, hostFactsReader: reader });
    const wakes = [];
    const scheduler = mod.createDoorbellScheduler({
      service: service2,
      now: () => clock.now,
      dataDir: null,
      getRole: () => "controller",
      sendWake: async (input) => { wakes.push({ ...input }); return { ok: true }; },
      inspectController: async (_paseo, agentId) => ({ alive: true, archived: false, status: "idle", title: `controller-${agentId}` }),
    });
    scheduler.attachPaseo(paseo);
    const tool = mod.createListHostLoadTool({ service: service2, scheduler });
    try {
      const ctx = {
        agent: { id: "ctrl-real-wire", title: "主控-真SDK", provider: "claude", workspaceId: null, parentAgentId: null, cwd: "/e", background: false, metadata: {} },
        paseo,
        signal: new AbortController().signal,
      };
      daemon.remoteFacts = { ...remoteAvailable, availMemMB: 7000, usedMemMB: 58536, memUsageRatio: 58536 / 65536, memPercent: 89, runningCount: 1 };
      const armed = await tool.execute({ weight: "heavy", hostPolicy: { include: ["mock-remote"] }, waitKey: "WIRE-DOOR", waitLabel: "真 RPC 空位" }, ctx);
      assert.equal(armed.isError, undefined);
      assert.equal(armed.structuredContent?.doorbell?.action, "armed", `remote constrained host must arm doorbell: ${JSON.stringify(armed.structuredContent?.doorbell)}`);
      assert.equal(scheduler.getDoorbells().length, 1);
      scheduler.noteControllerTurnEnded("ctrl-real-wire");
      clock.now += 2_000;
      daemon.remoteFacts = { ...remoteAvailable, runningCount: 0, sampledAt: clock.now };
      const callsBeforeBeat = daemon.rpcCalls.filter((call) => call.scope === "remote").length;
      await scheduler.beat(paseo);
      assert.ok(daemon.rpcCalls.filter((call) => call.scope === "remote").length > callsBeforeBeat, "beat re-read remote facts over real plugin.rpc wire");
      assert.equal(wakes.length, 1, "real remote facts edge triggers exactly one doorbell wake");
      assert.equal(wakes[0].kind, "capacity");
      assert.equal(wakes[0].activeTurnBehavior, "queue");
      assert.deepEqual(wakes[0].waitKeys, ["WIRE-DOOR"]);
      assert.ok(wakes[0].hostLabels.includes("mock-remote"));
      assert.equal(scheduler.getDoorbells().length, 0, "successful wake consumes bell");
    } finally {
      scheduler.dispose();
      service2.dispose();
    }
  } finally {
    if (reader) await reader.dispose().catch(() => {});
    else await origin.close().catch(() => {});
    daemon.closeAll();
  }
});
