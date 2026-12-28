import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * R202 — cross-host-orchestrator performance and noise governance.
 *
 *  1. read-only orchestrator view snapshots are single-flight + short-TTL cached on the server,
 *     while doorbells/doorbellPaused stay live and control mutations bypass/invalidate the cache;
 *  2. concurrent client refreshOrchestratorView() calls share one in-flight RPC fan-out;
 *  3. hosts that never reported DSH facts and explicitly lack dsh-orchestrator back off for a long
 *     cooldown, while transient failures, previously-reporting hosts, manual refreshes and
 *     settings changes keep their normal recovery paths.
 *
 * Every import is lazy so this same suite runs RED against the v0.13.0 baseline.
 */

const T0 = 1_900_000_000_000;
const COMPANY = "pc-company";
const HOME = "pc-home";
const LOCAL = "pc-local";
const FACTS_METHOD = "dsh-orchestrator.get-supplier-failure-facts";

const loadScheduler = async () => await import("../server/doorbell-scheduler.ts");
const loadHostLoad = async () => await import("../server/host-load.ts");
const loadStorage = async () => await import("../client/host-resources-store.ts");
const loadPool = async () => await import("../client/host-resources-pool.ts");

function facts(serverId, label, overrides = {}) {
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

function makePaseo(options = {}) {
  const selfId = options.selfId ?? LOCAL;
  const targets = options.targets ?? [];
  const offline = new Set(options.offline ?? []);
  const state = { reads: 0 };
  const api = {
    hosts: {
      list: async () => ({
        self: { serverId: selfId, label: "本机主控" },
        hosts: targets.map((target) => ({
          serverId: target.serverId,
          label: target.label,
          enabled: true,
          status: offline.has(target.serverId) ? "offline" : "online",
        })),
      }),
      client: async (serverId) => {
        if (offline.has(serverId)) throw new Error(`host ${serverId} offline`);
        return {
          agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
          dispose: async () => {},
        };
      },
    },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: () => ({
        refresh: async () => ({ agent: { id: "ctrl-a", status: "idle", title: "主控A" } }),
        send: async () => ({ ok: true }),
      }),
    },
  };
  return { api, state };
}

/* ================================================================================================ */
/* 1. Server read-only buildView: single-flight + short TTL cache + live control state             */
/* ================================================================================================ */

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function entry(serverId, label, runningCount, overrides = {}) {
  return {
    serverId,
    label,
    isLocal: false,
    online: true,
    reachable: true,
    status: "ok",
    runningCount,
    idleCount: 0,
    totalRunningCount: runningCount,
    controllerRunningCount: 0,
    dshRunningCount: 0,
    elasticState: "ok",
    telemetryStatus: "valid",
    reason: "",
    cpuReady: true,
    cpuPercent: 10,
    cpuAvg60s: 0.1,
    cpuCores: 8,
    cpuUsedCores: 0.8,
    memPercent: 39,
    availMemMB: 40000,
    ...overrides,
  };
}

function snapshotWith(runningCount) {
  return {
    generatedAt: new Date(T0).toISOString(),
    source: "live",
    onlineRegisteredCount: 1,
    reachableRegisteredCount: 1,
    completeRegisteredCount: 1,
    hosts: [entry(COMPANY, "公司-pc", runningCount)],
    recommendedTargets: [],
    idleTargets: [],
    lowLoadTargets: [],
    canAcceptTargets: [],
    hasSlack: false,
    loadGap: 0,
    controllerRunningSignature: "",
    controllerSignatures: {},
    imbalanced: false,
    imbalanceKind: null,
    warnings: [],
    recommendedOrder: [],
    dispatchOrder: [],
    elasticSummary: "",
    elasticSchedule: {},
  };
}

async function fakeScheduler(options = {}) {
  const mod = await loadScheduler();
  const clock = {
    now: options.now ?? T0,
    set(next) { this.now = next; },
    advance(ms) { this.now += ms; },
  };
  const calls = [];
  const service = {
    async getSnapshot(_paseo, opts = {}) {
      calls.push({ ...opts });
      return await options.getSnapshot(calls.length, opts, clock);
    },
  };
  const scheduler = mod.createDoorbellScheduler({
    service,
    now: () => clock.now,
    dataDir: null,
    getRole: () => "controller",
    logError: () => {},
    ...(options.schedulerOptions ?? {}),
  });
  const paseo = makePaseo().api;
  scheduler.attachPaseo(paseo);
  return { mod, scheduler, calls, clock, paseo };
}

test("R202 server: concurrent read-only buildView calls share ONE in-flight getSnapshot request", async () => {
  const gate = deferred();
  const h = await fakeScheduler({ getSnapshot: async () => await gate.promise });
  try {
    const p1 = h.scheduler.buildView(h.paseo);
    const p2 = h.scheduler.buildView(h.paseo);
    const p3 = h.scheduler.buildView(h.paseo);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.calls.length, 1, "three concurrent read-only views must coalesce into one scan");
    assert.equal(h.calls[0].fresh === true, false, "read-only view must not force fresh scans");
    gate.resolve(snapshotWith(2));
    const views = await Promise.all([p1, p2, p3]);
    assert.equal(views.length, 3);
    for (const view of views) {
      assert.equal(view.hosts[0].runningCount, 2);
      assert.equal(view.summaryLine, "当前无任务被主机资源卡住 · 2 个会话在跑（其余受前置/同仓约束，见需求胶囊）");
    }
    assert.equal(h.calls.length, 1);
  } finally {
    gate.resolve(snapshotWith(0));
    h.scheduler.dispose();
  }
});

test("R202 server: control mutations use a fresh scan and views always assemble live paused/doorbells", async () => {
  const mod = await loadScheduler();
  let version = 1;
  const h = await fakeScheduler({
    getSnapshot: async () => snapshotWith(version === 1 ? 1 : 3),
  });
  try {
    const warm = await h.scheduler.buildView(h.paseo);
    assert.equal(warm.doorbellPaused, false);
    assert.equal(h.calls.length, 1);

    h.clock.now += 1_000;
    version = 2;
    const controlled = await mod.applySchedulerControl(h.scheduler, { action: "set_paused", paused: true }, h.paseo);
    assert.equal(controlled.doorbellPaused, true, "pause is visible immediately");
    assert.equal(controlled.summaryLine, "自动唤醒已暂停 · 共 3 个会话在跑");
    assert.equal(controlled.hosts[0].runningCount, 3, "control path reads a fresh host snapshot");
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1].fresh, true, "control path bypasses the read cache with fresh:true");

    const afterControl = await h.scheduler.buildView(h.paseo);
    assert.equal(h.calls.length, 3, "a later read-only view still re-derives capacity from the raw cache");
    assert.equal(h.calls[2].fresh === true, false, "read-only views never force a fresh network scan");
    assert.equal(afterControl.doorbellPaused, true);
    assert.equal(afterControl.hosts[0].runningCount, 3);

    // Arming a bell is an in-memory mutation: the very next view must include it immediately.
    const armedResult = h.scheduler.applyToolDoorbell({
      controllerAgentId: "ctrl-a",
      controllerTitle: "主控A",
      waitKey: "R202",
      waitLabel: "性能治理验收",
      weight: "heavy",
      hostPolicy: { include: [], exclude: [] },
      requireZeroDsh: false,
      hasAcceptableHosts: false,
      paseo: h.paseo,
    });
    assert.equal(armedResult.ok, true);
    assert.equal(armedResult.action, "armed");
    const withBell = await h.scheduler.buildView(h.paseo);
    assert.equal(h.calls.length, 4);
    assert.equal(h.calls[3].fresh === true, false);
    assert.equal(withBell.doorbells.length, 1);
    assert.equal(withBell.doorbells[0].waitKey, "R202");
    assert.equal(withBell.doorbells[0].label, "性能治理验收");
    assert.equal(withBell.doorbells[0].filterSummary, "任意执行机");

    // A second read immediately afterwards reflects the same live bell list.
    const againWithBell = await h.scheduler.buildView(h.paseo);
    assert.equal(h.calls.length, 5);
    assert.equal(againWithBell.doorbells.length, 1);

    // cancelDoorbell and setPaused are live immediately as well.
    h.clock.now += 100;
    assert.equal(h.scheduler.cancelDoorbell("ctrl-a", "R202"), true);
    const afterCancel = await h.scheduler.buildView(h.paseo);
    assert.equal(h.calls.length, 6);
    assert.equal(afterCancel.doorbells.length, 0);
    assert.equal(h.scheduler.setPaused(false), true);
    const resumed = await h.scheduler.buildView(h.paseo);
    assert.equal(h.calls.length, 7);
    assert.equal(resumed.doorbellPaused, false);
    assert.equal(resumed.summaryLine, "当前无任务被主机资源卡住 · 3 个会话在跑（其余受前置/同仓约束，见需求胶囊）");
    for (const index of [0, 2, 3, 4, 5, 6]) assert.equal(h.calls[index].fresh === true, false, `read call ${index} is non-fresh`);
  } finally {
    h.scheduler.dispose();
  }
});

test("R202 server: state mutations invalidate the in-flight single-flight slot so post-mutation reads start a new request", async () => {
  const slow = deferred();
  let call = 0;
  const h = await fakeScheduler({
    getSnapshot: async (n) => {
      call += 1;
      if (call === 1) return await slow.promise;
      return snapshotWith(7);
    },
  });
  try {
    const firstRead = h.scheduler.buildView(h.paseo);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.calls.length, 1);
    h.scheduler.setPaused(true);
    const secondRead = h.scheduler.buildView(h.paseo);
    const second = await secondRead;
    assert.equal(h.calls.length, 2, "read started after the mutation never joins the pre-mutation in-flight request");
    assert.equal(second.hosts[0].runningCount, 7);
    assert.equal(second.doorbellPaused, true);
    slow.resolve(snapshotWith(1));
    const first = await firstRead;
    assert.equal(first.hosts[0].runningCount, 1, "the already-started read still resolves for its caller");
    assert.equal(first.doorbellPaused, true, "paused state is always the live in-memory value even for an older scan");
  } finally {
    slow.resolve(snapshotWith(0));
    h.scheduler.dispose();
  }
});

test("R202 server integration: raw facts are cached for 4s while derived reservations stay per-call fresh; explicit fresh and TTL expiry rescan", async () => {
  const schedulerMod = await loadScheduler();
  const loadMod = await loadHostLoad();
  assert.equal(loadMod.DEFAULT_HOST_LOAD_CACHE_TTL_MS, 4_000, "R202 short raw-facts TTL stays in the 3–5s window");
  const { crossHostOrchestratorSettingsSchema } = await import("../shared/settings.ts");
  const clock = { now: T0 };
  const targets = [{ label: "公司-pc", serverId: COMPANY, os: "windows" }];
  const settings = crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "本机主控", targetHosts: targets });
  const reads = new Map();
  const service = loadMod.createHostLoadService({
    getSettings: () => settings,
    now: () => clock.now,
    readHostFacts: async ({ serverId }) => {
      reads.set(serverId, (reads.get(serverId) ?? 0) + 1);
      return { ...facts(serverId, "公司-pc", { runningCount: 1 }), sampledAt: clock.now };
    },
  });
  const paseo = makePaseo({ targets, offline: [] }).api;
  const scheduler = schedulerMod.createDoorbellScheduler({
    service,
    now: () => clock.now,
    dataDir: null,
    getRole: () => "controller",
    logError: () => {},
  });
  scheduler.attachPaseo(paseo);
  try {
    const first = await scheduler.buildView(paseo);
    const firstHost = first.hosts.find((host) => host.serverId === COMPANY);
    assert.equal(firstHost.runningCount, 1);
    assert.equal(firstHost.capacity.verdict.reservedCores, 0);
    const readsAfterFirst = reads.get(COMPANY) ?? 0;
    assert.equal(readsAfterFirst, 1);

    clock.now += 1_000;
    const claim = service.tryClaimDispatch(COMPANY, "heavy");
    assert.equal(claim.granted, true, claim.reason);
    const second = await scheduler.buildView(paseo);
    assert.equal(reads.get(COMPANY), readsAfterFirst, "second read-only view inside TTL does not touch the host facts RPC");
    const secondHost = second.hosts.find((host) => host.serverId === COMPANY);
    assert.equal(secondHost.runningCount, 1);
    assert.equal(secondHost.capacity.verdict.reservedCores, 1, "fresh reservation from tryClaimDispatch is visible inside the raw-cache TTL");
    assert.equal(secondHost.capacity.evaluations.heavy.pendingBufferMB, 1024);

    // Explicit fresh bypasses the warm raw cache immediately for control/on-demand reads.
    const forced = await scheduler.buildView(paseo, { fresh: true });
    assert.equal(reads.get(COMPANY), readsAfterFirst + 1, "explicit fresh forces a new host facts scan");
    assert.equal(forced.hosts.find((host) => host.serverId === COMPANY).runningCount, 1);

    // After the 4s raw-cache TTL the next read-only view refreshes its host facts normally.
    clock.now += loadMod.DEFAULT_HOST_LOAD_CACHE_TTL_MS;
    const afterTtl = await scheduler.buildView(paseo);
    assert.equal(reads.get(COMPANY), readsAfterFirst + 2, "after TTL the view rescans host facts");
    assert.equal(afterTtl.hosts.find((host) => host.serverId === COMPANY).runningCount, 1);
  } finally {
    scheduler.dispose();
    service.dispose();
  }
});

/* ================================================================================================ */
/* 2. Client refreshOrchestratorView: in-flight dedupe + no stale control overwrite                */
/* ================================================================================================ */

function clientView(paused, summaryLine = "当前无任务被主机资源卡住 · 暂无运行中会话") {
  return {
    version: 1,
    role: "controller",
    generatedAt: new Date(T0).toISOString(),
    doorbellPaused: paused,
    summaryLine,
    hosts: [],
    doorbells: [],
  };
}

async function clientHarness() {
  const store = await loadStorage();
  const pool = await loadPool();
  const root = {};
  const state = { viewCalls: 0, controlCalls: 0 };
  let viewHandler = async () => clientView(false);
  let controlHandler = async (input) => clientView(input.paused === true);
  const registration = pool.registerHostResourcesExecutor(async () => ({}), root, {
    invokeView: async () => {
      state.viewCalls += 1;
      return await viewHandler();
    },
    invokeControl: async (input) => {
      state.controlCalls += 1;
      return await controlHandler(input);
    },
  });
  registration.setServerId("srv-home");
  const controller = new store.HostResourcesController({ root, timeoutMs: 2_000 });
  return {
    controller,
    state,
    setViewHandler(fn) { viewHandler = fn; },
    setControlHandler(fn) { controlHandler = fn; },
    dispose() {
      controller.dispose();
      registration.unregister();
    },
  };
}

const tick = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

test("R202 client: concurrent refreshOrchestratorView calls share one in-flight RPC fan-out and a later call refreshes again", async () => {
  const h = await clientHarness();
  try {
    const gate = deferred();
    h.setViewHandler(async () => await gate.promise);
    const p1 = h.controller.refreshOrchestratorView();
    const p2 = h.controller.refreshOrchestratorView();
    const p3 = h.controller.refreshOrchestratorView();
    await tick();
    assert.equal(h.state.viewCalls, 1, "three concurrent refreshes invoke the host view RPC exactly once");
    assert.equal(p1, p2, "in-flight callers reuse the same promise");
    assert.equal(p2, p3);
    assert.equal(h.controller.getState().orchestratorLoading, true);
    gate.resolve(clientView(false));
    await Promise.all([p1, p2, p3]);
    assert.equal(h.controller.getState().orchestratorLoading, false);
    assert.equal(h.controller.getState().orchestratorView?.doorbellPaused, false);

    h.setViewHandler(async () => clientView(true));
    const next = h.controller.refreshOrchestratorView();
    await next;
    assert.equal(h.state.viewCalls, 2, "after settling, the next refresh starts a fresh RPC");
    assert.equal(h.controller.getState().orchestratorView?.doorbellPaused, true);
  } finally {
    h.dispose();
  }
});

test("R202 client: explicit force bypasses the in-flight dedupe and the latest generation wins", async () => {
  const h = await clientHarness();
  try {
    const firstGate = deferred();
    const secondGate = deferred();
    let call = 0;
    h.setViewHandler(async () => {
      call += 1;
      return await (call === 1 ? firstGate.promise : secondGate.promise);
    });
    const p1 = h.controller.refreshOrchestratorView();
    await tick();
    assert.equal(h.state.viewCalls, 1);
    const p2 = h.controller.refreshOrchestratorView(true);
    await tick();
    assert.equal(h.state.viewCalls, 2, "force starts a new request even while a read is in flight");
    assert.notEqual(p1, p2);
    secondGate.resolve(clientView(true, "自动唤醒已暂停 · 共 3 个会话在跑"));
    await p2;
    assert.equal(h.controller.getState().orchestratorView?.doorbellPaused, true);
    firstGate.resolve(clientView(false));
    await p1;
    assert.equal(h.controller.getState().orchestratorView?.doorbellPaused, true, "older generation response is ignored");
    assert.equal(h.controller.getState().orchestratorLoading, false);
    assert.equal(h.state.viewCalls, 2);
  } finally {
    h.dispose();
  }
});

test("R202 client: a control mutation invalidates older in-flight view reads and keeps the authoritative control result", async () => {
  const h = await clientHarness();
  try {
    const readGate = deferred();
    const controlGate = deferred();
    h.setViewHandler(async () => await readGate.promise);
    h.setControlHandler(async () => await controlGate.promise);
    const readP = h.controller.refreshOrchestratorView();
    await tick();
    assert.equal(h.state.viewCalls, 1);
    const controlP = h.controller.controlScheduler({ action: "set_paused", paused: true });
    await tick();
    assert.equal(h.state.controlCalls, 1);
    controlGate.resolve(clientView(true, "自动唤醒已暂停 · 共 3 个会话在跑"));
    assert.equal(await controlP, true);
    assert.equal(h.controller.getState().orchestratorView?.doorbellPaused, true);
    readGate.resolve(clientView(false));
    await readP;
    assert.equal(h.controller.getState().orchestratorView?.doorbellPaused, true, "late pre-control read never reverts paused state");
    assert.equal(h.controller.getState().orchestratorLoading, false);
    assert.equal(h.controller.getState().orchestratorControlPending, false);
  } finally {
    h.dispose();
  }
});

test("R202 client: a timed-out in-flight refresh clears its slot so the next refresh still works", async () => {
  const store = await loadStorage();
  const pool = await loadPool();
  const root = {};
  let calls = 0;
  const registration = pool.registerHostResourcesExecutor(async () => ({}), root, {
    invokeView: async () => {
      calls += 1;
      if (calls === 1) return await new Promise(() => {}); // never settles
      return clientView(true);
    },
    invokeControl: async () => clientView(true),
  });
  registration.setServerId("srv-home");
  const controller = new store.HostResourcesController({ root, timeoutMs: 20 });
  try {
    await controller.refreshOrchestratorView();
    assert.equal(calls, 1);
    assert.equal(controller.getState().orchestratorLoading, false);
    assert.equal(controller.getState().orchestratorView, null);
    await controller.refreshOrchestratorView();
    assert.equal(calls, 2, "after a timeout the next refresh starts a new RPC");
    assert.equal(controller.getState().orchestratorView?.doorbellPaused, true);
  } finally {
    controller.dispose();
    registration.unregister();
  }
});

/* ================================================================================================ */
/* 3. DSH facts probe: long backoff for never-reported hosts explicitly lacking dsh-orchestrator   */
/* ================================================================================================ */

function factRow(supplierId, extra = {}) {
  return {
    canonicalSupplierId: supplierId.trim().toLowerCase(),
    supplierId,
    lastSuccessAt: extra.lastSuccessAt ?? null,
    activeFailure: extra.activeFailure ?? null,
  };
}

function factsPayload(rows) {
  return { generatedAt: T0, suppliers: rows };
}

async function makePolicyHarness(options = {}) {
  const { createDshPolicyService } = await import("../server/dsh-policy-service.ts");
  const clock = {
    now: options.now ?? T0,
    set(next) { this.now = next; },
    advance(ms) { this.now += ms; },
  };
  const calls = [];
  const handlers = options.handlers ?? {};
  const reader = {
    calls,
    count(serverId) { return calls.filter((call) => call.serverId === serverId).length; },
    async invoke(serverId, pluginId, method, input = {}, callOptions = {}) {
      calls.push({ serverId, pluginId, method, input, timeoutMs: callOptions.timeoutMs });
      const handler = handlers[`${serverId}|${method}`] ?? handlers[method];
      if (!handler) throw new Error(`no fake handler for ${method}`);
      const value = typeof handler === "function" ? await handler({ serverId, pluginId, method, input, options: callOptions, calls }) : handler;
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    },
  };
  const selfId = options.selfId ?? "cage";
  const hosts = options.hosts ?? [];
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: selfId, label: "本机主控" },
        hosts: hosts.map((host) => ({ status: "online", enabled: true, label: host.label ?? host.serverId, ...host })),
      }),
      client: async () => { throw new Error("not used"); },
    },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };
  const targetHosts = options.targetHosts ?? hosts.map((host) => ({
    label: host.label ?? host.serverId,
    serverId: host.serverId,
    os: "linux",
    hostname: "",
    dshPermissionNote: "",
    fallbackProjectDir: "",
  }));
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "cho-r202-facts-"));
  const logs = [];
  const service = createDshPolicyService({
    getSettings: () => ({ targetHosts }),
    getRole: () => "controller",
    hostFactsReader: reader,
    now: () => clock.now,
    dataDir,
    authorityServerId: options.authorityServerId ?? selfId,
    autoStart: false,
    log: (line) => logs.push(line),
    ...(options.serviceOptions ?? {}),
  });
  service.attachPaseo(paseo);
  return {
    service,
    clock,
    calls,
    reader,
    logs,
    paseo,
    dispose() {
      service.dispose();
      if (!options.dataDir) rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("R202 DSH facts: absent dsh-orchestrator on a never-reported host (cage) backs off for minutes and probes again after expiry", async () => {
  const shared = await import("../shared/dsh-policy.ts");
  assert.equal(typeof shared.DSH_POLICY_PLUGIN_ABSENT_BACKOFF_MS, "number");
  assert.ok(shared.DSH_POLICY_PLUGIN_ABSENT_BACKOFF_MS >= 10 * 60_000 && shared.DSH_POLICY_PLUGIN_ABSENT_BACKOFF_MS <= 15 * 60_000, "default absent-plugin cooldown is 10–15 minutes");

  let cageInstalled = false;
  const winFacts = factsPayload([factRow("tokenplan", { lastSuccessAt: T0 - 100 })]);
  const h = await makePolicyHarness({
    selfId: "cage",
    authorityServerId: "cage",
    hosts: [{ serverId: "win1", label: "公司-pc" }],
    handlers: {
      [`cage|${FACTS_METHOD}`]: () => {
        if (!cageInstalled) throw new Error("Plugin is not available: dsh-orchestrator requestType=plugin.rpc.invoke.request");
        return factsPayload([factRow("tokenplan", { lastSuccessAt: T0 })]);
      },
      [`win1|${FACTS_METHOD}`]: winFacts,
    },
    serviceOptions: { pluginAbsentBackoffMs: 60_000 },
  });
  try {
    await h.service.refreshFacts();
    assert.equal(h.reader.count("cage"), 1);
    assert.equal(h.reader.count("win1"), 1);
    let view = h.service.getView();
    let cage = view.facts.hosts.find((host) => host.serverId === "cage");
    assert.ok(cage, "cage stays visible in facts health as unavailable / never reported");
    assert.equal(cage.status, "unavailable");
    assert.equal(cage.everReported, false);
    assert.equal(view.facts.hosts.find((host) => host.serverId === "win1").status, "ok");

    // Background cadence 15s later: cage is skipped, healthy win1 is still refreshed normally.
    h.clock.advance(15_000);
    await h.service.refreshFacts();
    assert.equal(h.reader.count("cage"), 1, "cage must not be dialled again during the long cooldown");
    assert.equal(h.reader.count("win1"), 2);
    view = h.service.getView();
    cage = view.facts.hosts.find((host) => host.serverId === "cage");
    assert.ok(cage, "skipped cage remains represented in the authoritative facts view");
    assert.equal(cage.status, "unavailable");
    assert.equal(cage.everReported, false);

    h.clock.advance(15_000);
    await h.service.refreshFacts();
    h.clock.advance(15_000);
    await h.service.refreshFacts();
    assert.equal(h.reader.count("cage"), 1, "repeated 15s background refreshes remain silent for the whole cooldown");
    assert.equal(h.reader.count("win1"), 4);

    // 59.999s after detection: still cooling down.
    h.clock.set(T0 + 59_999);
    await h.service.refreshFacts();
    assert.equal(h.reader.count("cage"), 1);

    // At expiry: exactly one re-probe; still absent -> a fresh cooldown window starts.
    h.clock.set(T0 + 60_000);
    await h.service.refreshFacts();
    assert.equal(h.reader.count("cage"), 2, "cooldown expiry re-probes the host exactly once");
    h.clock.advance(15_000);
    await h.service.refreshFacts();
    assert.equal(h.reader.count("cage"), 2, "after a failed re-probe the long cooldown resumes");

    // Automatic recovery after expiry: once the plugin is installed it reports and becomes healthy.
    cageInstalled = true;
    h.clock.set(T0 + 120_000);
    await h.service.refreshFacts();
    assert.equal(h.reader.count("cage"), 3);
    view = h.service.getView();
    cage = view.facts.hosts.find((host) => host.serverId === "cage");
    assert.equal(cage.status, "ok");
    assert.equal(cage.everReported, true);
    assert.equal(typeof cage.lastOkAt, "number");

    // Previously-reporting hosts stay on the normal cadence even if the error now looks absent.
    cageInstalled = false;
    h.clock.advance(15_000);
    await h.service.refreshFacts();
    assert.equal(h.reader.count("cage"), 4);
    cage = h.service.getView().facts.hosts.find((host) => host.serverId === "cage");
    assert.equal(cage.status, "unavailable");
    assert.equal(cage.everReported, true);
    h.clock.advance(15_000);
    await h.service.refreshFacts();
    assert.equal(h.reader.count("cage"), 5, "everReported hosts keep normal recovery cadence, never long-backoff");
  } finally {
    h.dispose();
  }
});

test("R202 DSH facts: transient/network failures are NOT classified as absent and retry on the normal cadence", async () => {
  const h = await makePolicyHarness({
    selfId: "ctrl-home",
    authorityServerId: "ctrl-home",
    hosts: [{ serverId: "win-slow", label: "慢机" }],
    handlers: {
      [`ctrl-home|${FACTS_METHOD}`]: () => { throw new Error("Plugin is not available: some-other-plugin"); },
      [`win-slow|${FACTS_METHOD}`]: () => { throw new Error("WebSocket closed unexpectedly: code=1006"); },
    },
    serviceOptions: { pluginAbsentBackoffMs: 60_000 },
  });
  try {
    await h.service.refreshFacts();
    assert.equal(h.reader.count("win-slow"), 1);
    assert.equal(h.reader.count("ctrl-home"), 1);
    h.clock.advance(15_000);
    await h.service.refreshFacts();
    assert.equal(h.reader.count("win-slow"), 2, "temporary disconnect is retried at the normal 15s cadence");
    assert.equal(h.reader.count("ctrl-home"), 2, "an unrelated plugin's absence is not misclassified");
    const status = h.service.getView().facts.hosts.find((host) => host.serverId === "win-slow");
    assert.equal(status.status, "unavailable");
    assert.equal(status.everReported, false);
  } finally {
    h.dispose();
  }
});

test("R202 DSH facts: manual refresh and settings-change reset bypass the long cooldown for immediate recovery", async () => {
  let installed = false;
  const h = await makePolicyHarness({
    selfId: "cage",
    authorityServerId: "cage",
    hosts: [{ serverId: "win1", label: "公司-pc" }],
    handlers: {
      [`cage|${FACTS_METHOD}`]: () => {
        if (!installed) throw new Error("Plugin is not available: dsh-orchestrator");
        return factsPayload([factRow("tokenplan", { lastSuccessAt: T0 })]);
      },
      [`win1|${FACTS_METHOD}`]: factsPayload([factRow("tokenplan", { lastSuccessAt: T0 - 100 })]),
    },
    serviceOptions: { pluginAbsentBackoffMs: 15 * 60_000 },
  });
  try {
    await h.service.refreshFacts();
    assert.equal(h.reader.count("cage"), 1);
    h.clock.advance(15_000);
    await h.service.refreshFacts();
    assert.equal(h.reader.count("cage"), 1, "precondition: cage is inside long cooldown");

    // Manual policy-page refresh must probe immediately even while the cooldown is active.
    installed = true;
    await h.service.refreshFacts(undefined, { manual: true });
    assert.equal(h.reader.count("cage"), 2, "manual refresh bypasses the absent-plugin cooldown");
    let cage = h.service.getView().facts.hosts.find((host) => host.serverId === "cage");
    assert.equal(cage.status, "ok");
    assert.equal(cage.everReported, true);

    // Back to unavailable, wait for cooldown to be established again, then simulate settings change.
    installed = false;
    h.clock.advance(1_000);
    await h.service.refreshFacts(); // first failure after a success: normal cadence, no long cooldown yet
    cage = h.service.getView().facts.hosts.find((host) => host.serverId === "cage");
    assert.equal(cage.everReported, true);
  } finally {
    h.dispose();
  }

  // Fresh never-reported host: settings-change reset clears the cooldown so the next normal refresh probes.
  let upgraded = false;
  const h2 = await makePolicyHarness({
    selfId: "cage",
    authorityServerId: "cage",
    hosts: [{ serverId: "win1", label: "公司-pc" }],
    handlers: {
      [`cage|${FACTS_METHOD}`]: () => {
        if (!upgraded) throw new Error("Plugin is not available: dsh-orchestrator");
        return factsPayload([factRow("tokenplan", { lastSuccessAt: T0 })]);
      },
      [`win1|${FACTS_METHOD}`]: factsPayload([factRow("tokenplan", { lastSuccessAt: T0 - 100 })]),
    },
    serviceOptions: { pluginAbsentBackoffMs: 15 * 60_000 },
  });
  try {
    await h2.service.refreshFacts();
    assert.equal(h2.reader.count("cage"), 1);
    h2.clock.advance(15_000);
    await h2.service.refreshFacts();
    assert.equal(h2.reader.count("cage"), 1);
    assert.equal(typeof h2.service.resetFactsProbeBackoff, "function", "service exposes a settings-change backoff reset");
    upgraded = true;
    h2.service.resetFactsProbeBackoff();
    await h2.service.refreshFacts();
    assert.equal(h2.reader.count("cage"), 2, "settings change clears the cooldown for the next normal refresh");
    const cage = h2.service.getView().facts.hosts.find((host) => host.serverId === "cage");
    assert.equal(cage.status, "ok");
    assert.equal(cage.everReported, true);
  } finally {
    h2.dispose();
  }
});

test("R202 DSH facts: explicit absence classifier distinguishes missing plugin/capability from transport failures", async () => {
  const mod = await import("../server/dsh-policy-facts.ts");
  const classify = mod.isDshOrchestratorAbsentError;
  assert.equal(typeof classify, "function");
  const err = (message, extra = {}) => Object.assign(new Error(message), extra);
  assert.equal(classify(err("Plugin is not available: dsh-orchestrator")), true);
  assert.equal(classify(err("Plugin is not available: dsh-orchestrator requestType=plugin.rpc.invoke.request")), true);
  assert.equal(classify(err("plugin dsh-orchestrator is not installed")), true);
  // Rework #1 M2: generic PLUGIN_* codes alone never prove dsh-orchestrator absence.
  assert.equal(classify(err("whatever", { code: "plugin_not_available" })), false);
  assert.equal(classify(err("whatever", { code: "PLUGIN_NOT_AVAILABLE" })), false);
  assert.equal(classify({ message: "Plugin is not available: dsh-orchestrator", code: "PLUGIN_NOT_AVAILABLE" }), true);
  assert.equal(classify(err("unknown method get-supplier-failure-facts")), true);
  assert.equal(classify(err("Plugin is not available: some-other-plugin")), false);
  assert.equal(classify(err("WebSocket closed unexpectedly: code=1006")), false);
  assert.equal(classify(err("request timed out after 4000ms")), false);
  assert.equal(classify(err("plugin process unreachable")), false);
  assert.equal(classify(err("ECONNRESET")), false);
  assert.equal(classify(err("no fake handler for dsh-orchestrator.get-supplier-failure-facts")), false);
  assert.equal(classify(null), false);
  assert.equal(classify("Plugin is not available: dsh-orchestrator"), true);
});

test("R202 DSH facts: policy view RPC input keeps strict compatibility while allowing optional explicit forceRefresh", async () => {
  const policy = await import("../shared/dsh-policy.ts");
  assert.equal(policy.getDshPolicyViewRpc.input.safeParse({}).success, true);
  assert.equal(policy.getDshPolicyViewRpc.input.safeParse({ forceRefresh: false }).success, true);
  assert.equal(policy.getDshPolicyViewRpc.input.safeParse({ forceRefresh: true }).success, true);
  assert.equal(policy.getDshPolicyViewRpc.input.safeParse({ forceRefresh: "yes" }).success, false);
  assert.equal(policy.getDshPolicyViewRpc.input.safeParse({ extra: 1 }).success, false);
});
