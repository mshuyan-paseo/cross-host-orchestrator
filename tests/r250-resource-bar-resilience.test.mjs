import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * R250 — resource-bar resilience for cross-host-orchestrator.
 *
 * Four linked root causes:
 *  1. an empty `unknown` scheduler capacity overwrote a fresh direct snapshot and hid the real reason;
 *  2. the controller measured agents and physical facts serially inside a 2.5s per-host budget;
 *  3. the client view timeout (4s) was shorter than the server budget (8s) and transient failures wiped fresh state;
 *  4. unbound executors waited for the 5s resolver backoff even when the directory already knew an online host.
 *
 * Imports are lazy so the same suite can run RED against the unmodified baseline.
 */

const T0 = 1_900_000_000_000;

const loadCapacity = async () => await import("../client/capacity-view-model.ts");
const loadCapacityBuild = async () => await import("../shared/capacity-build.ts");
const loadPool = async () => await import("../client/host-resources-pool.ts");
const loadStore = async () => await import("../client/host-resources-store.ts");
const loadHostLoad = async () => await import("../server/host-load.ts");
const loadSettings = async () => await import("../shared/settings.ts");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function hostSnapshot(serverId, overrides = {}) {
  const sampledAt = overrides.sampledAt ?? Date.now();
  const totalMemMB = overrides.totalMemMB ?? 32768;
  const availMemMB = overrides.availMemMB ?? 10240;
  const usedMemMB = overrides.usedMemMB ?? totalMemMB - availMemMB;
  return {
    serverId,
    hostname: `${serverId}-host`,
    platform: "win32",
    cpuCores: 8,
    cpuUsageRatio: 0.25,
    cpuUsedCores: 2,
    cpuPercent: 25,
    cpuReady: true,
    cpuAvg60s: 0.2,
    cpuAvg60sSpanMs: 60_000,
    totalMemMB,
    availMemMB,
    usedMemMB,
    memUsageRatio: usedMemMB / totalMemMB,
    memPercent: Math.round((usedMemMB / totalMemMB) * 100),
    containerCapped: false,
    capacityState: "open",
    hostRole: "interactive",
    runningCount: 1,
    dshRunningCount: 0,
    sampledAt,
    ...overrides,
  };
}

function clientSnapshot(serverId, overrides = {}) {
  return hostSnapshot(serverId, {
    cpuUsageRatio: 0.32,
    cpuUsedCores: 2.6,
    cpuPercent: 32,
    cpuAvg60s: 0.32,
    totalMemMB: 32768,
    availMemMB: 15401,
    usedMemMB: 17367,
    memUsageRatio: 17367 / 32768,
    memPercent: 53,
    ...overrides,
  });
}

function schedulerHostFor(serverId, label, capacity, overrides = {}) {
  return {
    serverId,
    label,
    isLocal: false,
    isController: false,
    online: true,
    runningCount: 1,
    capacity,
    ...overrides,
  };
}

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

/* ---------------------------------------------------------------------------------------------- */
/* 1. Capacity view-model merge stop-loss + honest unknown reasons                                 */
/* ---------------------------------------------------------------------------------------------- */

test("R250-01 capacity model: an empty unknown scheduler capacity never masks a fresh ready direct snapshot", async () => {
  const { buildCapacityRowModel } = await loadCapacity();
  const { buildCapacityHostView } = await loadCapacityBuild();
  const snap = hostSnapshot("srv-home");
  const schedulerCapacity = buildCapacityHostView({ unknown: true, facts: {} });
  assert.equal(schedulerCapacity.verdict.code, "unknown");
  assert.equal(schedulerCapacity.metrics.remainingCpuPercent, null);
  assert.equal(schedulerCapacity.metrics.totalMemMB, null);
  const row = buildCapacityRowModel({
    view: { serverId: "srv-home", label: "家-pc", status: "ready", snapshot: snap },
    schedulerHost: schedulerHostFor("srv-home", "家-pc", schedulerCapacity),
    now: snap.sampledAt,
  });
  assert.equal(row.capacity.source, "snapshot-fallback");
  assert.equal(row.fromSnapshotFallback, true);
  assert.notEqual(row.verdict.code, "unknown");
  assert.equal(row.cpu.text, "80", "direct 60s average (20% used) is rendered as 80% remaining");
  assert.equal(row.memory.text, "10.0", "direct physical available memory is rendered in GB");
  assert.ok(row.cpu.barFraction !== null && row.memory.barFraction !== null, "direct snapshot draws both battery bars");
  assert.match(row.supplementalText ?? "", /指标未就绪或已过期/);
  assert.match(row.supplementalText ?? "", /直连实时读数/);
  assert.ok(row.accessibilityLabel.includes("直连实时读数"), "desktop tooltip/a11y honestly explains the direct fallback");
  assert.ok(row.accessibilityLabel.includes("CPU 剩余 80%"));
  assert.ok(row.accessibilityLabel.includes("内存剩余 10.0 GB"));
  assert.equal(row.tooltipText, row.accessibilityLabel);
});

test("R250-02 capacity model: empty unknown with no reason uses the honest default note; authoritative scheduler and offline still win", async () => {
  const { buildCapacityRowModel } = await loadCapacity();
  const { buildCapacityHostView } = await loadCapacityBuild();
  const snap = hostSnapshot("srv-home");
  const baseUnknown = buildCapacityHostView({ unknown: true, facts: {} });
  const silentUnknown = { ...baseUnknown, verdict: { ...baseUnknown.verdict, reasonText: null } };
  const fallbackRow = buildCapacityRowModel({
    view: { serverId: "srv-home", label: "家-pc", status: "ready", snapshot: snap },
    schedulerHost: schedulerHostFor("srv-home", "家-pc", silentUnknown),
    now: snap.sampledAt,
  });
  assert.equal(fallbackRow.fromSnapshotFallback, true);
  assert.equal(fallbackRow.cpu.text, "80");
  assert.equal(fallbackRow.memory.text, "10.0");
  assert.equal(fallbackRow.supplementalText?.includes("调度视图暂未同步，以下为直连实时读数"), true, `got ${fallbackRow.supplementalText}`);
  assert.ok(fallbackRow.accessibilityLabel.includes("调度视图暂未同步，以下为直连实时读数"));

  // Authoritative non-unknown scheduler capacity is rendered verbatim (never recomputed from snapshot).
  const pausedBase = buildCapacityHostView({
    unknown: true,
    facts: {
      role: "interactive",
      totalMemMB: 32768,
      availMemMB: 4096,
      memPercent: 87,
      cpuCores: 8,
      cpuAvg60s: 0.8,
      cpuUsageRatio: 0.8,
      cpuAvg60sSpanMs: 60_000,
    },
  });
  const pausedCapacity = {
    ...pausedBase,
    reservationIncluded: true,
    source: "scheduler",
    verdict: { ...pausedBase.verdict, code: "paused", label: "已暂停接单", reasonText: "已暂停接单，暂不派发新任务" },
  };
  assert.equal(pausedCapacity.verdict.code, "paused");
  const pausedRow = buildCapacityRowModel({
    view: { serverId: "srv-home", label: "家-pc", status: "ready", snapshot: snap },
    schedulerHost: schedulerHostFor("srv-home", "家-pc", pausedCapacity),
    now: snap.sampledAt,
  });
  assert.equal(pausedRow.capacity.source, "scheduler");
  assert.equal(pausedRow.verdict.code, "paused");
  assert.equal(pausedRow.cpu.text, "20");
  assert.equal(pausedRow.memory.text, "4.0");
  assert.equal(pausedRow.fromSnapshotFallback, false);
  assert.equal(pausedRow.supplementalText?.includes("直连实时读数"), false);

  // An unknown verdict that still carries real CPU/memory metrics is displayable and must be adopted.
  const unknownWithMetrics = buildCapacityHostView({
    unknown: true,
    facts: {
      role: "interactive",
      totalMemMB: 32768,
      availMemMB: 8192,
      memPercent: 75,
      cpuCores: 8,
      cpuAvg60s: 0.3,
      cpuUsageRatio: 0.3,
      cpuAvg60sSpanMs: 60_000,
    },
  });
  assert.equal(unknownWithMetrics.verdict.code, "unknown");
  assert.equal(unknownWithMetrics.metrics.remainingCpuPercent, 70);
  const metricsRow = buildCapacityRowModel({
    view: { serverId: "srv-home", label: "家-pc", status: "ready", snapshot: snap },
    schedulerHost: schedulerHostFor("srv-home", "家-pc", unknownWithMetrics),
    now: snap.sampledAt,
  });
  assert.equal(metricsRow.capacity.source, "scheduler");
  assert.equal(metricsRow.verdict.code, "unknown");
  assert.equal(metricsRow.cpu.text, "70");
  assert.equal(metricsRow.memory.text, "8.0", "scheduler metric values win even when verdict is unknown");
  assert.equal(metricsRow.supplementalText?.includes("直连实时读数") ?? false, false);

  // Explicit scheduler offline always stays offline even if a stale direct snapshot exists.
  const offlineCapacity = buildCapacityHostView({ offline: true, facts: {} });
  const offlineRow = buildCapacityRowModel({
    view: { serverId: "srv-home", label: "家-pc", status: "ready", snapshot: snap },
    schedulerHost: schedulerHostFor("srv-home", "家-pc", offlineCapacity, { online: false }),
    now: snap.sampledAt,
  });
  assert.equal(offlineRow.verdict.code, "offline");
  assert.equal(offlineRow.cpu.text, "—");
  assert.equal(offlineRow.memory.text, "—");
  assert.equal(offlineRow.fromSnapshotFallback, false);
});

test("R250-03 capacity model: pending/unavailable/timeout/error unknown rows expose concise real reasons without fake numbers", async () => {
  const { buildCapacityRowModel } = await loadCapacity();
  const cases = [
    ["pending", "正在获取主机数据"],
    ["unavailable", "暂未建立主机资源连接"],
    ["timeout", "获取主机资源超时，稍后重试"],
    ["error", "获取主机资源失败，稍后重试"],
  ];
  for (const [status, reason] of cases) {
    const row = buildCapacityRowModel({
      view: { serverId: `srv-${status}`, label: status, status },
      schedulerHost: null,
      now: T0,
    });
    assert.equal(row.verdict.code, "unknown", `${status}: stays unknown`);
    assert.equal(row.verdict.reasonText, reason, `${status}: structured reason`);
    assert.equal(row.supplementalText, reason, `${status}: supplemental text carries the reason`);
    assert.ok(row.accessibilityLabel.includes(reason), `${status}: tooltip/a11y carries the reason`);
    assert.ok(row.tooltipText.includes(reason), `${status}: tooltip carries the reason`);
    assert.equal(row.cpu.text, "—", `${status}: CPU never fabricated`);
    assert.equal(row.memory.text, "—", `${status}: memory never fabricated`);
    assert.equal(row.cpu.unit, "");
    assert.equal(row.memory.unit, "");
    assert.equal(row.cpu.barFraction, null);
    assert.equal(row.memory.barFraction, null);
  }
  const offline = buildCapacityRowModel({ view: { serverId: "srv-off", label: "离线机", status: "offline" }, now: T0 });
  assert.equal(offline.verdict.code, "offline");
  assert.equal(offline.cpu.text, "—");
  assert.equal(offline.memory.text, "—");
});

/* ---------------------------------------------------------------------------------------------- */
/* 2. Timeout defaults (client/server alignment)                                                  */
/* ---------------------------------------------------------------------------------------------- */

test("R250-04 defaults: direct 6s, orchestrator view 10s, stale grace 60s, server per-host 4.5s / overall 9s", async () => {
  const pool = await loadPool();
  const store = await loadStore();
  const load = await loadHostLoad();
  assert.equal(pool.DEFAULT_HOST_RESOURCES_TIMEOUT_MS, 6_000);
  assert.equal(pool.DEFAULT_ORCHESTRATOR_VIEW_TIMEOUT_MS, 10_000);
  assert.equal(store.DEFAULT_HOST_RESOURCES_TIMEOUT_MS, 6_000);
  assert.equal(store.DEFAULT_ORCHESTRATOR_VIEW_TIMEOUT_MS, 10_000);
  assert.equal(pool.HOST_RESOURCES_STALE_GRACE_MS, 60_000);
  assert.equal(store.HOST_RESOURCES_STALE_GRACE_MS, 60_000);
  assert.equal(load.DEFAULT_HOST_LOAD_PER_HOST_TIMEOUT_MS, 4_500);
  assert.equal(load.DEFAULT_HOST_LOAD_OVERALL_TIMEOUT_MS, 9_000);
  assert.ok(pool.DEFAULT_ORCHESTRATOR_VIEW_TIMEOUT_MS > load.DEFAULT_HOST_LOAD_OVERALL_TIMEOUT_MS, "client view timeout must not invert the server overall budget");
  assert.ok(load.DEFAULT_HOST_LOAD_OVERALL_TIMEOUT_MS > load.DEFAULT_HOST_LOAD_PER_HOST_TIMEOUT_MS);
  assert.equal(load.DEFAULT_HOST_LOAD_CACHE_TTL_MS, 4_000, "R202 short raw-facts TTL contract stays intact");
});

/* ---------------------------------------------------------------------------------------------- */
/* 3. Server: parallel agents + facts with exactly-once remote client release                     */
/* ---------------------------------------------------------------------------------------------- */

function serverFacts(serverId, label, overrides = {}) {
  return hostSnapshot(serverId, {
    hostname: `${label}-host`,
    cpuUsageRatio: 0.1,
    cpuUsedCores: 0.8,
    cpuPercent: 10,
    cpuAvg60s: 0.1,
    totalMemMB: 65536,
    availMemMB: 40000,
    usedMemMB: 25536,
    memUsageRatio: 25536 / 65536,
    memPercent: 39,
    sampledAt: T0,
    ...overrides,
  });
}

function remoteAgentsPage(overrides = {}) {
  return {
    entries: [
      {
        agent: {
          id: "child-1",
          status: "running",
          provider: "dsh-managed",
          labels: { "paseo.parent-agent-id": "ctrl-1" },
          createdAt: new Date(T0 - 5_000).toISOString(),
          updatedAt: new Date(T0 - 1_000).toISOString(),
        },
      },
    ],
    pageInfo: { hasMore: false },
    ...overrides,
  };
}

test("R250-05 server remote: measureRemote starts agents.list and physical facts concurrently and disposes the remote client exactly once", async () => {
  const { createHostLoadService } = await loadHostLoad();
  const { crossHostOrchestratorSettingsSchema } = await loadSettings();
  const company = "pc-company";
  const settings = crossHostOrchestratorSettingsSchema.parse({
    enabled: true,
    controllerLabel: "主控",
    targetHosts: [{ label: "公司-pc", serverId: company, os: "windows" }],
  });
  const factsStarted = deferred();
  let factsCalls = 0;
  let agentsStarted = false;
  let disposeCalls = 0;
  const remoteClient = {
    agents: {
      list: async () => {
        agentsStarted = true;
        await factsStarted.promise;
        return remoteAgentsPage();
      },
    },
    dispose: async () => {
      disposeCalls += 1;
    },
  };
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "pc-local", label: "主控" },
        hosts: [{ serverId: company, label: "公司-pc", enabled: true, status: "online" }],
      }),
      client: async (serverId) => {
        assert.equal(serverId, company);
        return remoteClient;
      },
    },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };
  const service = createHostLoadService({
    getSettings: () => settings,
    now: () => T0,
    readHostFacts: async ({ serverId }) => {
      factsCalls += 1;
      factsStarted.resolve();
      return serverFacts(serverId, "公司-pc", { runningCount: 1, dshRunningCount: 0 });
    },
    perHostTimeoutMs: 150,
    overallTimeoutMs: 600,
  });
  try {
    const snap = await service.getSnapshot(paseo, { fresh: true, taskWeight: "heavy", controllerAgentId: "ctrl-1" });
    const host = snap.hosts.find((entry) => entry.serverId === company);
    assert.equal(host?.status, "ok", `remote measurement must succeed inside the per-host budget: ${host?.error ?? "missing"}`);
    assert.equal(host.runningCount, 1);
    assert.equal(host.controllerRunningCount, 1);
    assert.equal(host.capacity?.source, "scheduler");
    assert.equal(agentsStarted, true);
    assert.equal(factsCalls, 1, "facts read started before agents.list resolved");
    assert.equal(disposeCalls, 1, "remote client disposed exactly once");
  } finally {
    service.dispose();
  }
});

test("R250-06 server self: measureSelf runs the local agents read and physical facts read concurrently", async () => {
  const { createHostLoadService } = await loadHostLoad();
  const { crossHostOrchestratorSettingsSchema } = await loadSettings();
  const selfId = "pc-local";
  const settings = crossHostOrchestratorSettingsSchema.parse({
    enabled: true,
    controllerLabel: "主控",
    targetHosts: [{ label: "本机主控", serverId: selfId, os: "windows" }],
  });
  const factsStarted = deferred();
  let factsCalls = 0;
  let agentsStarted = false;
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: selfId, label: "本机主控" },
        hosts: [],
      }),
      client: async () => {
        throw new Error("local self measurement must never acquire a remote client");
      },
    },
    agents: {
      list: async () => {
        agentsStarted = true;
        await factsStarted.promise;
        return remoteAgentsPage();
      },
    },
  };
  const service = createHostLoadService({
    getSettings: () => settings,
    now: () => T0,
    readHostFacts: async ({ serverId, isSelf }) => {
      assert.equal(isSelf, true);
      factsCalls += 1;
      factsStarted.resolve();
      return serverFacts(serverId, "本机主控", { runningCount: 1, dshRunningCount: 0 });
    },
    perHostTimeoutMs: 150,
    overallTimeoutMs: 600,
  });
  try {
    const snap = await service.getSnapshot(paseo, { fresh: true, taskWeight: "heavy", controllerAgentId: "ctrl-1" });
    const host = snap.hosts.find((entry) => entry.serverId === selfId);
    assert.equal(host?.status, "ok", `local measurement must succeed inside the per-host budget: ${host?.error ?? "missing"}`);
    assert.equal(host.isLocal, true);
    assert.equal(host.runningCount, 1);
    assert.equal(host.controllerRunningCount, 1);
    assert.equal(agentsStarted, true);
    assert.equal(factsCalls, 1, "facts read started before local agents.list resolved");
  } finally {
    service.dispose();
  }
});

test("R250-07 server error: a concurrent facts failure still enters bounded backoff even while the agents read is still pending", async () => {
  const { createHostLoadService } = await loadHostLoad();
  const { crossHostOrchestratorSettingsSchema } = await loadSettings();
  const company = "pc-company";
  const settings = crossHostOrchestratorSettingsSchema.parse({
    enabled: true,
    controllerLabel: "主控",
    targetHosts: [{ label: "公司-pc", serverId: company, os: "windows" }],
  });
  let factsCalls = 0;
  let disposeCalls = 0;
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "pc-local", label: "主控" },
        hosts: [{ serverId: company, label: "公司-pc", enabled: true, status: "online" }],
      }),
      client: async () => ({
        agents: { list: async () => await new Promise(() => {}) },
        dispose: async () => {
          disposeCalls += 1;
        },
      }),
    },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };
  const service = createHostLoadService({
    getSettings: () => settings,
    now: () => T0,
    readHostFacts: async () => {
      factsCalls += 1;
      throw new Error("facts rpc failed");
    },
    perHostTimeoutMs: 80,
    overallTimeoutMs: 400,
  });
  try {
    const first = await service.getSnapshot(paseo, { fresh: true, taskWeight: "heavy" });
    const failed = first.hosts.find((entry) => entry.serverId === company);
    assert.equal(failed?.status, "error");
    assert.equal(failed.backoff, true, "facts failure is recognized for backoff while agents was pending");
    assert.equal(failed.factsStale, true);
    assert.match(failed.error ?? "", /主机资源事实读取失败/);
    assert.equal(factsCalls, 1);
    assert.equal(disposeCalls, 1, "remote client released exactly once on the failure path");

    const second = await service.getSnapshot(paseo, { fresh: true, taskWeight: "heavy" });
    const backedOff = second.hosts.find((entry) => entry.serverId === company);
    assert.equal(backedOff?.backoff, true);
    assert.equal(factsCalls, 1, "host in facts backoff is not hammered by a second scan");
  } finally {
    service.dispose();
  }
});

/* ---------------------------------------------------------------------------------------------- */
/* 4. Client controller: view retention + transient snapshot grace + offline hard red line         */
/* ---------------------------------------------------------------------------------------------- */

test("R250-08 controller view retention: keeps the last valid controller view across timeout/errors inside 60s, clears past grace or when the controller is explicitly offline", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const root = {};
  const clock = { now: T0 };
  let viewHandler = async () => clientView(false, "fresh");
  const controlHandler = async (input) => clientView(input?.paused === true, "control authoritative");
  const registration = pool.registerHostResourcesExecutor(async () => ({}), root, {
    invokeView: async () => await viewHandler(),
    invokeControl: async (input) => await controlHandler(input),
  });
  registration.setServerId("srv-home");
  const controller = new HostResourcesController({ root, now: () => clock.now, timeoutMs: 25 });
  try {
    controller.setHosts([{ serverId: "srv-home", label: "家-pc 主控", status: "online" }]);
    await controller.refreshOrchestratorView();
    assert.equal(controller.orchestratorView?.summaryLine, "fresh");
    assert.equal(controller.orchestratorViewUpdatedAt, T0, "successful refresh records receipt time");
    assert.equal(controller.getState().orchestratorViewUpdatedAt, T0);
    assert.equal(controller.orchestratorControllerServerId, "srv-home");

    // Timeout: retain the last good view and its original receipt time.
    clock.now = T0 + 10_000;
    viewHandler = async () => await new Promise(() => {});
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView?.summaryLine, "fresh", "timeout keeps the fresh valid view");
    assert.equal(controller.orchestratorViewUpdatedAt, T0);
    assert.equal(controller.orchestratorControllerServerId, "srv-home");
    assert.equal(controller.getState().orchestratorLoading, false);

    // Transient RPC error: still retained.
    clock.now = T0 + 20_000;
    viewHandler = async () => {
      throw new Error("transient rpc failure");
    };
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView?.summaryLine, "fresh");
    assert.equal(controller.orchestratorViewUpdatedAt, T0);

    // Exact 60s boundary is still inside the freshness window.
    clock.now = T0 + 60_000;
    viewHandler = async () => {
      throw new Error("still transient");
    };
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView?.summaryLine, "fresh", "<= 60s stays fresh");
    assert.equal(controller.orchestratorViewUpdatedAt, T0);

    // Past 60s: clear.
    clock.now = T0 + 60_001;
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView, null, "> 60s clears the stale view");
    assert.equal(controller.orchestratorControllerServerId, null);
    assert.equal(controller.orchestratorViewUpdatedAt, null);
    assert.equal(controller.getState().orchestratorLoading, false);

    // A fresh success after a clear records a new receipt time; control responses are authoritative too.
    clock.now = T0 + 70_000;
    viewHandler = async () => clientView(false, "recovered");
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView?.summaryLine, "recovered");
    assert.equal(controller.orchestratorViewUpdatedAt, T0 + 70_000);
    clock.now = T0 + 75_000;
    assert.equal(await controller.controlScheduler({ action: "set_paused", paused: true }), true);
    assert.equal(controller.getState().orchestratorView?.summaryLine, "control authoritative");
    assert.equal(controller.orchestratorViewUpdatedAt, T0 + 75_000, "successful control refresh advances receipt time");

    // Explicit offline controller clears immediately, even inside the grace window.
    clock.now = T0 + 76_000;
    controller.setHosts([{ serverId: "srv-home", label: "家-pc 主控", status: "offline" }]);
    assert.equal(controller.getState().orchestratorView, null, "explicit controller offline clears immediately");
    assert.equal(controller.orchestratorControllerServerId, null);
    assert.equal(controller.orchestratorViewUpdatedAt, null);
  } finally {
    controller.dispose();
    registration.unregister();
  }
});

test("R250-09 controller snapshots: two transient failures inside 60s keep the fresh ready snapshot; third failure or age >60s exposes the real failure; offline always clears immediately", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const makeController = (root, clock) =>
    new HostResourcesController({
      root,
      now: () => clock.now,
      timeoutMs: 25,
      setIntervalFn: () => 1,
      clearIntervalFn: () => {},
    });
  const makeRegistration = (poolMod, root, modeRef) =>
    poolMod.registerHostResourcesExecutor(
      async () => {
        if (modeRef.mode === "hang") return await new Promise(() => {});
        if (modeRef.mode === "throw") throw new Error("transient jitter");
        return clientSnapshot("srv-a", { cpuPercent: modeRef.cpu, cpuUsageRatio: modeRef.cpu / 100, cpuAvg60s: modeRef.cpu / 100 });
      },
      root,
    );

  // Main sequence: ready -> timeout (1) -> error (2) -> unavailable (3).
  {
    const root = {};
    const clock = { now: T0 };
    const mode = { mode: "ready", cpu: 32 };
    const registration = makeRegistration(pool, root, mode);
    registration.setServerId("srv-a");
    const controller = makeController(root, clock);
    try {
      controller.setHosts([{ serverId: "srv-a", label: "A", status: "online" }]);
      await controller.refresh();
      let host = controller.getState().hosts[0];
      assert.equal(host.status, "ready");
      assert.equal(host.snapshot?.cpuPercent, 32);
      assert.equal(host.snapshotReceivedAt, T0, "ready view records receipt time");
      assert.ok(controller.snapshotReceivedAt instanceof Map, "controller records per-host snapshotReceivedAt");
      assert.equal(controller.snapshotReceivedAt.get("srv-a"), T0);
      assert.equal(controller.getState().onlineCount, 1);

      // Failure #1: timeout -> retain fresh ready snapshot without faking a new receipt time.
      clock.now = T0 + 10_000;
      mode.mode = "hang";
      await controller.refresh();
      host = controller.getState().hosts[0];
      assert.equal(host.status, "ready", "first transient timeout keeps ready");
      assert.equal(host.snapshot?.cpuPercent, 32);
      assert.equal(host.snapshotReceivedAt, T0);
      assert.equal(controller.getState().onlineCount, 1);
      assert.equal(controller.getState().lastUpdatedAt, T0, "retained data does not pretend to be newly updated");

      // Failure #2: RPC error -> still within the two-failure grace.
      clock.now = T0 + 20_000;
      mode.mode = "throw";
      await controller.refresh();
      host = controller.getState().hosts[0];
      assert.equal(host.status, "ready", "second consecutive transient failure still keeps ready");
      assert.equal(host.snapshot?.cpuPercent, 32);
      assert.equal(host.snapshotReceivedAt, T0);
      assert.equal(controller.getState().onlineCount, 1);

      // Failure #3: unavailable (executor gone) exceeds the grace -> expose the real failure state.
      clock.now = T0 + 30_000;
      registration.unregister();
      await controller.refresh();
      host = controller.getState().hosts[0];
      assert.equal(host.status, "unavailable", "third consecutive transient failure exposes the real failure status");
      assert.equal(host.snapshot, undefined);
      assert.equal(host.snapshotReceivedAt, undefined);
      assert.equal(controller.getState().onlineCount, 0);
    } finally {
      controller.dispose();
      try {
        registration.unregister();
      } catch {
        /* already unregistered */
      }
    }
  }

  // Age boundary: <= 60s retained, > 60s clears even before the failure count exceeds two.
  {
    const root = {};
    const clock = { now: T0 };
    const mode = { mode: "ready", cpu: 44 };
    const registration = makeRegistration(pool, root, mode);
    registration.setServerId("srv-a");
    const controller = makeController(root, clock);
    try {
      controller.setHosts([{ serverId: "srv-a", label: "A", status: "online" }]);
      await controller.refresh();
      assert.equal(controller.getState().hosts[0].snapshot?.cpuPercent, 44);
      clock.now = T0 + 60_000;
      mode.mode = "throw";
      await controller.refresh();
      assert.equal(controller.getState().hosts[0].status, "ready", "exactly 60s old snapshot still inside grace");
      assert.equal(controller.getState().hosts[0].snapshot?.cpuPercent, 44);
      clock.now = T0 + 60_001;
      await controller.refresh();
      assert.equal(controller.getState().hosts[0].status, "error", "older than 60s exposes the transient error");
      assert.equal(controller.getState().hosts[0].snapshot, undefined);
      assert.equal(controller.getState().onlineCount, 0);
    } finally {
      controller.dispose();
      registration.unregister();
    }
  }

  // Red line: directory says offline -> immediate offline + snapshot cleared, no grace applies.
  {
    const root = {};
    const clock = { now: T0 };
    const mode = { mode: "ready", cpu: 37 };
    const registration = makeRegistration(pool, root, mode);
    registration.setServerId("srv-a");
    const controller = makeController(root, clock);
    try {
      controller.setHosts([{ serverId: "srv-a", label: "A", status: "online" }]);
      await controller.refresh();
      assert.equal(controller.getState().hosts[0].status, "ready");
      controller.setHosts([{ serverId: "srv-a", label: "A", status: "offline" }]);
      const offline = controller.getState().hosts[0];
      assert.equal(offline.status, "offline", "explicit offline is immediate");
      assert.equal(offline.snapshot, undefined, "offline never keeps or resurrects a snapshot");
      assert.equal(controller.getState().onlineCount, 0);
      assert.equal(controller.snapshotReceivedAt.get("srv-a"), undefined, "offline clears remembered snapshot receipt");

      // A late successful response from the previous online epoch still cannot resurrect an offline host.
      controller.applyHostResult(
        { serverId: "srv-a", label: "A", status: "ready", snapshot: clientSnapshot("srv-a") },
        controller.hostEpochs.get("srv-a") - 1,
      );
      assert.equal(controller.getState().hosts[0].status, "offline");
      assert.equal(controller.getState().hosts[0].snapshot, undefined);
      assert.equal(controller.getState().onlineCount, 0);
    } finally {
      controller.dispose();
      registration.unregister();
    }
  }
});

/* ---------------------------------------------------------------------------------------------- */
/* 5. Directory-driven wake for unbound executors                                                 */
/* ---------------------------------------------------------------------------------------------- */

test("R250-10 pool wake: setHosts broadcasts to every unbound resolver when an online host lacks a bound executor; bound/offline never wake; unregister removes the callback", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const root = {};
  let wakeA = 0;
  let wakeB = 0;
  const regA = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-a"), root, { onWake: () => { wakeA += 1; } });
  const regB = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-b"), root, { onWake: () => { wakeB += 1; } });
  const controller = new HostResourcesController({ root });
  try {
    controller.setHosts([{ serverId: "srv-a", label: "A", status: "offline" }]);
    assert.equal(wakeA, 0, "offline hosts never wake resolvers");
    assert.equal(wakeB, 0);

    controller.setHosts([{ serverId: "srv-a", label: "A", status: "online" }]);
    assert.equal(wakeA, 1, "online host without a bound executor wakes unbound resolvers immediately");
    assert.equal(wakeB, 1, "all unbound resolvers are woken");

    controller.setHosts([{ serverId: "srv-a", label: "A", status: "online" }]);
    assert.equal(wakeA, 1, "unchanged directory signature does not re-broadcast");

    regA.setServerId("srv-a");
    controller.setHosts([{ serverId: "srv-a", label: "A", status: "online" }, { serverId: "srv-b", label: "B", status: "offline" }]);
    assert.equal(wakeA, 1, "a bound executor is not an unbound resolver");
    assert.equal(wakeB, 1, "offline hosts do not trigger a wake even when another host is bound");

    controller.setHosts([{ serverId: "srv-a", label: "A", status: "online" }, { serverId: "srv-b", label: "B", status: "online" }]);
    assert.equal(wakeA, 1, "already resolved registration is skipped");
    assert.equal(wakeB, 2, "still-unbound resolver is woken for the newly online unbound host");

    regB.unregister();
    controller.setHosts([{ serverId: "srv-c", label: "C", status: "online" }]);
    assert.equal(wakeB, 2, "unregister removes the wake callback with the pool entry");
  } finally {
    controller.dispose();
    regA.unregister();
    regB.unregister();
  }
  // No callback leak into a later controller sharing the same runtime root.
  const later = new HostResourcesController({ root });
  try {
    later.setHosts([{ serverId: "srv-never-bound", label: "N", status: "online" }]);
    assert.equal(wakeA, 1);
    assert.equal(wakeB, 2);
  } finally {
    later.dispose();
  }
});

test("R250-11 wake integration: an unbound resolver woken by the directory re-queries hosts.list() immediately, binds, and the existing incremental sampler fills the row without the 5s backoff", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const { createServerIdResolver } = await import("../client/server-id-resolver.ts");
  const root = {};
  let attempts = 0;
  let resolved = null;
  let registration;
  const resolver = createServerIdResolver({
    retryDelaysMs: [5_000],
    maxRetryDelayMs: 5_000,
    fetchSelfServerId: async () => {
      attempts += 1;
      return attempts >= 2 ? "srv-home" : null;
    },
    onResolved: (id) => {
      resolved = id;
      registration.setServerId(id);
    },
  });
  registration = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-home"), root, {
    onWake: () => resolver.refresh(),
  });
  resolver.start();
  await flush(8);
  assert.equal(attempts, 1, "first lookup failed and the resolver is sleeping on its 5s backoff");
  assert.equal(resolved, null);
  assert.equal(pool.getHostResourcesPoolEntries(root)[0].serverId, null);

  const controller = new HostResourcesController({
    root,
    timeoutMs: 200,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    directoryDebounceMs: 10,
    maxDirectoryDebounceMs: 30,
  });
  const token = Symbol("consumer");
  try {
    controller.attachConsumer(token);
    controller.setConsumerForeground(token, true);
    await flush(6);
    const startedAt = Date.now();
    controller.setHosts([{ serverId: "srv-home", label: "家-pc", status: "online" }]);
    while (controller.getState().hosts[0]?.status !== "ready" && Date.now() - startedAt < 400) await sleep(5);
    const elapsed = Date.now() - startedAt;
    assert.equal(resolved, "srv-home", "directory-driven wake re-queries hosts.list immediately");
    assert.equal(attempts, 2, "no extra polling loop: exactly one immediate retry");
    assert.ok(elapsed < 300, `binding + incremental sample must not wait for the 5s backoff, took ${elapsed}ms`);
    assert.equal(pool.getHostResourcesPoolEntries(root)[0].serverId, "srv-home");
    const host = controller.getState().hosts[0];
    assert.equal(host.status, "ready");
    assert.equal(host.snapshot?.cpuPercent, 32);
    assert.equal(controller.getState().onlineCount, 1);
  } finally {
    controller.detachConsumer(token);
    controller.dispose();
    resolver.cancel();
    registration.unregister();
  }
});

/* ---------------------------------------------------------------------------------------------- */
/* 6. Documentation sync + version/protected-file contract                                         */
/* ---------------------------------------------------------------------------------------------- */

test("R250-12 docs sync: REQUIREMENTS records REQ-37 and full test bindings, CHANGELOG top is the single Unreleased section, OVERVIEW records R250, version stays 0.14.2", async () => {
  const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
  const requirements = read("REQUIREMENTS.md");
  assert.ok(requirements.includes("### REQ-37：R250 "), "REQ-37 heading exists");
  for (const binding of [
    "tests/r250-resource-bar-resilience.test.mjs",
    "tests/ui-structure/r250-resource-bar-resilience.test.ts",
    "tests/ui-browser/r250-resource-bar-resilience-ui.mjs",
  ]) {
    assert.ok(requirements.includes(binding), `REQUIREMENTS binds ${binding}`);
  }
  for (const title of [
    "R250-01 capacity model",
    "R250-04 defaults",
    "R250-05 server remote",
    "R250-06 server self",
    "R250-08 controller view retention",
    "R250-09 controller snapshots",
    "R250-11 wake integration",
  ]) {
    assert.ok(requirements.includes(title), `REQUIREMENTS binds title ${title}`);
  }

  const changelog = read("CHANGELOG.md");
  // Development keeps `## Unreleased`; official release.mjs promotes it to a dated release
  // heading (v0.14.3, v0.14.4, ...). R250 was released in v0.14.3, so later promotions move a
  // newer release heading above it while `## v0.14.3` must remain a valid R250 section.
  const firstHeadingMatch = /^## .+$/m.exec(changelog);
  assert.ok(firstHeadingMatch, "CHANGELOG has a level-2 release section");
  const topHeadingLine = firstHeadingMatch[0].trim();
  assert.match(topHeadingLine, /^## (?:Unreleased|v\d+\.\d+\.\d+(?:（[^）]+）)?)$/, "CHANGELOG top heading is either Unreleased or a dated released version");
  const headings = [...changelog.matchAll(/^## (.+)$/gm)].map((match) => match[1].trim());
  if (topHeadingLine === "## Unreleased") {
    assert.equal(headings.filter((heading) => heading === "Unreleased").length, 1, "only one Unreleased section in development");
  } else {
    const promotedTop = /^## v(\d+\.\d+\.\d+)(?:（[^）]+）)?$/.exec(topHeadingLine);
    assert.ok(promotedTop, "promoted CHANGELOG top heading must carry a stable version");
  }
  const v0143HeadingMatch = /^## v0\.14\.3(?:（[^）]+）)?[ \t]*$/m.exec(changelog);
  assert.ok(v0143HeadingMatch, "CHANGELOG contains a legal v0.14.3 release section");
  assert.ok(v0143HeadingMatch.index >= firstHeadingMatch.index, "v0.14.3 section sits at or below the top CHANGELOG heading");
  const afterV0143 = changelog.slice(v0143HeadingMatch.index + v0143HeadingMatch[0].length);
  const nextAfterV0143 = /^## /m.exec(afterV0143);
  const v0143Block = afterV0143.slice(0, nextAfterV0143 ? nextAfterV0143.index : afterV0143.length);
  for (const marker of ["R250", "REQ-37", "R250-R2", "R250-R3", "M-1", "S-1", "R2-M1", "R2-M2"]) {
    assert.ok(v0143Block.includes(marker), `v0.14.3 CHANGELOG section records ${marker}`);
  }
  const v0142HeadingIndex = changelog.search(/^## v0\.14\.2(?:[ \t（]|$)/m);
  assert.ok(v0142HeadingIndex > v0143HeadingMatch.index, "## v0.14.3 sits strictly before ## v0.14.2");

  const overview = read("OVERVIEW.md");
  assert.ok(overview.includes("R250"), "OVERVIEW current summary records R250");
  assert.equal(/^#{1,6}\s+Unreleased\b/m.test(overview), false, "OVERVIEW keeps no Unreleased heading");

  const pkg = JSON.parse(read("package.json"));
  if (topHeadingLine === "## Unreleased") {
    // R252 (REQ-38) targets v0.14.4 on a feature branch while the baseline release stays 0.14.3:
    // the single top Unreleased section records R252 without bumping package.json.version.
    const nextHeading = /^## /m.exec(changelog.slice(firstHeadingMatch.index + firstHeadingMatch[0].length));
    const unreleasedBlock = nextHeading
      ? changelog.slice(firstHeadingMatch.index, firstHeadingMatch.index + firstHeadingMatch[0].length + nextHeading.index)
      : changelog.slice(firstHeadingMatch.index);
    assert.ok(unreleasedBlock.includes("R252") && unreleasedBlock.includes("REQ-38"), "development Unreleased section records R252/REQ-38");
    assert.ok(["0.14.2", "0.14.3"].includes(pkg.version), "development Unreleased heading keeps the last released version (0.14.2 R250 or 0.14.3 R252)");
  } else {
    const topVersion = /^## v(\d+\.\d+\.\d+)(?:（[^）]+）)?$/.exec(topHeadingLine)?.[1];
    assert.equal(pkg.version, topVersion, "promoted CHANGELOG top heading matches package.json version");
  }
});

/* ---------------------------------------------------------------------------------------------- */
/* R250 Round 2 (independent review 68876e59): M-1 .. M-4 + S-1                                    */
/* ---------------------------------------------------------------------------------------------- */

function controllerViewWithHost(serverId, label, summaryLine, overrides = {}) {
  const host = {
    serverId,
    label,
    isLocal: true,
    isController: true,
    online: true,
    cpuReady: true,
    cpuPercent: 10,
    cpuAvg60s: 0.1,
    cpuCores: 8,
    cpuUsedCores: 0.8,
    memPercent: 39,
    memUsedGB: 12.8,
    memTotalGB: 32,
    availMemMB: 40000,
    runningCount: 0,
    dshRunningCount: 0,
    stale: false,
    error: null,
    statusText: "可承接",
    statusTone: "ok",
    ...overrides,
  };
  return {
    ...clientView(false, summaryLine),
    hosts: [host],
  };
}

test("R250-R2-M1 controller non-online statuses and directory removal clear the view immediately", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const root = {};
  const clock = { now: T0 };
  let viewHandler = async () => clientView(false, "fresh");
  const registration = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-home"), root, {
    invokeView: async () => await viewHandler(),
  });
  registration.setServerId("srv-home");
  const controller = new HostResourcesController({ root, now: () => clock.now, timeoutMs: 25 });
  try {
    controller.setHosts([{ serverId: "srv-home", label: "家-pc 主控", status: "online" }]);
    for (const status of ["offline", "error", "connecting", "idle"]) {
      clock.now += 1_000;
      viewHandler = async () => clientView(false, `fresh-${status}`);
      await controller.refreshOrchestratorView();
      assert.equal(controller.getState().orchestratorView?.summaryLine, `fresh-${status}`, `${status}: seed view accepted while online`);
      assert.equal(controller.orchestratorViewUpdatedAt, clock.now);
      controller.setHosts([{ serverId: "srv-home", label: "家-pc 主控", status }]);
      assert.equal(controller.orchestratorView, null, `${status}: non-online controller clears orchestratorView immediately`);
      assert.equal(controller.orchestratorViewUpdatedAt, null, `${status}: clears receipt time`);
      assert.equal(controller.orchestratorControllerServerId, null, `${status}: clears controller server id`);
      assert.equal(controller.orchestratorControllerEntryId, null, `${status}: clears controller entry id`);
      assert.equal(controller.getState().orchestratorView, null, `${status}: state snapshot is immediately null`);
      assert.equal(controller.getState().orchestratorViewUpdatedAt, null, `${status}: state receipt time is immediately null`);
      // Restore online for the next status case.
      controller.setHosts([{ serverId: "srv-home", label: "家-pc 主控", status: "online" }]);
    }

    // Removed from the directory (other online hosts remain): never treat it as online.
    clock.now += 1_000;
    viewHandler = async () => clientView(false, "before-removal");
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView?.summaryLine, "before-removal");
    controller.setHosts([{ serverId: "srv-other", label: "其他主机", status: "online" }]);
    assert.equal(controller.orchestratorView, null, "removed controller host clears immediately even while other hosts are online");
    assert.equal(controller.orchestratorViewUpdatedAt, null);
    assert.equal(controller.orchestratorControllerServerId, null);
    assert.equal(controller.orchestratorControllerEntryId, null);
    assert.equal(controller.getState().orchestratorView, null);
  } finally {
    controller.dispose();
    registration.unregister();
  }
});

test("R250-R2-M2 switching to an unbound controller B derives B's own identity and never inherits old controller A; offline clears precisely", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const root = {};
  const clock = { now: T0 };
  let viewA = async () => controllerViewWithHost("srv-a", "主控 A", "view-A");
  const viewB = async () => controllerViewWithHost("srv-b", "主控 B", "view-B", { isLocal: false, isController: true });
  const registrationA = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-a"), root, {
    invokeView: async () => await viewA(),
  });
  registrationA.setServerId("srv-a");
  // B is deliberately still unbound: its pool entry has serverId === null.
  const registrationB = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-b"), root, {
    invokeView: async () => await viewB(),
  });
  const entryIdOf = (predicate) => pool.getHostResourcesPoolEntries(root).find(predicate)?.id ?? null;
  const entryAId = entryIdOf((entry) => entry.serverId === "srv-a");
  const entryBId = entryIdOf((entry) => entry.serverId === null);
  assert.ok(entryAId && entryBId, "both executor entry ids exist");
  const controller = new HostResourcesController({ root, now: () => clock.now, timeoutMs: 25 });
  try {
    controller.setHosts([
      { serverId: "srv-a", label: "主控 A", status: "online" },
      { serverId: "srv-b", label: "主控 B", status: "online" },
    ]);
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView?.summaryLine, "view-A");
    assert.equal(controller.orchestratorControllerServerId, "srv-a");
    assert.equal(controller.orchestratorControllerEntryId, entryAId);

    // A stops being the controller endpoint; unbound B is now the controller response.
    viewA = async () => ({ ...controllerViewWithHost("srv-a", "主控 A", "worker-A"), role: "worker" });
    clock.now += 1_000;
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView?.summaryLine, "view-B");
    assert.equal(controller.orchestratorControllerServerId, "srv-b", "falls back to the response's isController/isLocal host, never old A");
    assert.equal(controller.orchestratorControllerEntryId, entryBId, "records B's source executor entry id");
    assert.equal(controller.orchestratorViewUpdatedAt, clock.now);
    const updatedAfterB = controller.orchestratorViewUpdatedAt;

    // A offline must NOT clear B's view.
    controller.setHosts([
      { serverId: "srv-a", label: "主控 A", status: "offline" },
      { serverId: "srv-b", label: "主控 B", status: "online" },
    ]);
    assert.equal(controller.getState().orchestratorView?.summaryLine, "view-B", "old controller A offline never clears B");
    assert.equal(controller.orchestratorControllerServerId, "srv-b");
    assert.equal(controller.orchestratorViewUpdatedAt, updatedAfterB);

    // B offline must clear B's view precisely even while A is online again.
    controller.setHosts([
      { serverId: "srv-a", label: "主控 A", status: "online" },
      { serverId: "srv-b", label: "主控 B", status: "offline" },
    ]);
    assert.equal(controller.orchestratorView, null, "B offline clears B's view immediately");
    assert.equal(controller.orchestratorViewUpdatedAt, null);
    assert.equal(controller.orchestratorControllerServerId, null);
    assert.equal(controller.orchestratorControllerEntryId, null);
    assert.equal(controller.getState().orchestratorView, null);
  } finally {
    controller.dispose();
    registrationA.unregister();
    registrationB.unregister();
  }
});

test("R250-R2-M2 unresolved controller id tracks the source entry id: unregister, non-online binding, or no online hosts clear the view", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const makeView = () => clientView(false, "unresolved-controller");

  // (a) Source executor unregistered -> clear even when directory signature is unchanged.
  {
    const root = {};
    const registration = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-b"), root, {
      invokeView: async () => makeView(),
    });
    const entryId = pool.getHostResourcesPoolEntries(root).find((entry) => entry.serverId === null)?.id ?? null;
    assert.ok(entryId);
    const controller = new HostResourcesController({ root, now: () => T0, timeoutMs: 25 });
    try {
      const hosts = [{ serverId: "srv-b", label: "主控 B", status: "online" }];
      controller.setHosts(hosts);
      await controller.refreshOrchestratorView();
      assert.equal(controller.getState().orchestratorView?.summaryLine, "unresolved-controller");
      assert.equal(controller.orchestratorControllerServerId, null, "no serverId inherited from anywhere");
      assert.equal(controller.orchestratorControllerEntryId, entryId);
      registration.unregister();
      controller.setHosts(hosts);
      assert.equal(controller.orchestratorView, null, "unregistered source executor clears the unresolved view");
      assert.equal(controller.orchestratorViewUpdatedAt, null);
      assert.equal(controller.orchestratorControllerEntryId, null);
    } finally {
      controller.dispose();
      registration.unregister();
    }
  }

  // (b) Entry later binds a serverId whose directory status is not online -> clear immediately.
  {
    const root = {};
    const registration = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-b"), root, {
      invokeView: async () => makeView(),
    });
    const entryId = pool.getHostResourcesPoolEntries(root).find((entry) => entry.serverId === null)?.id ?? null;
    assert.ok(entryId);
    const controller = new HostResourcesController({ root, now: () => T0, timeoutMs: 25 });
    try {
      controller.setHosts([
        { serverId: "srv-b", label: "主控 B", status: "connecting" },
        { serverId: "srv-other", label: "其他在线机", status: "online" },
      ]);
      await controller.refreshOrchestratorView();
      assert.equal(controller.getState().orchestratorView?.summaryLine, "unresolved-controller");
      assert.equal(controller.orchestratorControllerEntryId, entryId);
      // Binding notifies the controller's executor-binding listener synchronously.
      registration.setServerId("srv-b");
      assert.equal(controller.orchestratorView, null, "bound serverId that is non-online clears unresolved view immediately");
      assert.equal(controller.orchestratorViewUpdatedAt, null);
      assert.equal(controller.orchestratorControllerServerId, null);
      assert.equal(controller.orchestratorControllerEntryId, null);
    } finally {
      controller.dispose();
      registration.unregister();
    }
  }

  // (c) Directory moves to no online hosts -> unresolved view is cleared.
  {
    const root = {};
    const registration = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-b"), root, {
      invokeView: async () => makeView(),
    });
    const controller = new HostResourcesController({ root, now: () => T0, timeoutMs: 25 });
    try {
      controller.setHosts([{ serverId: "srv-b", label: "主控 B", status: "online" }]);
      await controller.refreshOrchestratorView();
      assert.equal(controller.getState().orchestratorView?.summaryLine, "unresolved-controller");
      controller.setHosts([{ serverId: "srv-b", label: "主控 B", status: "error" }]);
      assert.equal(controller.orchestratorView, null, "no online hosts clears unresolved view immediately");
      assert.equal(controller.orchestratorViewUpdatedAt, null);
      assert.equal(controller.orchestratorControllerEntryId, null);
    } finally {
      controller.dispose();
      registration.unregister();
    }
  }
});

test("R250-R2-M3 deferred pre-offline refresh and control responses cannot revive the offline controller view", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const root = {};
  const clock = { now: T0 };
  let viewHandler = async () => clientView(false, "seed");
  let controlHandler = async (input) => clientView(input?.paused === true, "control-ok");
  const registration = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-home"), root, {
    invokeView: async () => await viewHandler(),
    invokeControl: async (input) => await controlHandler(input),
  });
  registration.setServerId("srv-home");
  const controller = new HostResourcesController({ root, now: () => clock.now, timeoutMs: 25 });
  try {
    controller.setHosts([{ serverId: "srv-home", label: "家-pc 主控", status: "online" }]);
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView?.summaryLine, "seed");

    // Deferred read-only refresh in flight when the controller goes offline.
    const readGate = deferred();
    viewHandler = async () => await readGate.promise;
    const pendingRead = controller.refreshOrchestratorView();
    await flush(6);
    assert.equal(controller.getState().orchestratorLoading, true);
    const seqBeforeOffline = controller.orchestratorRequestSeq;
    controller.setHosts([{ serverId: "srv-home", label: "家-pc 主控", status: "offline" }]);
    assert.ok(controller.orchestratorRequestSeq > seqBeforeOffline, "offline cleanup advances request seq");
    assert.equal(controller.orchestratorInFlight, null, "offline cleanup drops the in-flight slot");
    assert.equal(controller.orchestratorLoading, false, "offline cleanup clears loading immediately");
    assert.equal(controller.orchestratorView, null);
    readGate.resolve(clientView(false, "revived-refresh"));
    await pendingRead;
    assert.equal(controller.getState().orchestratorView, null, "late pre-offline refresh response is rejected");
    assert.equal(controller.orchestratorViewUpdatedAt, null, "late refresh never advances receipt time");
    assert.equal(controller.orchestratorControllerServerId, null);
    assert.equal(controller.orchestratorControllerEntryId, null);
    assert.equal(controller.getState().orchestratorLoading, false);

    // A fresh read-only response arriving while the directory says the controller is offline is also rejected.
    clock.now += 1_000;
    viewHandler = async () => clientView(false, "while-offline");
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView, null, "write-time directory validation rejects offline controller response");
    assert.equal(controller.orchestratorViewUpdatedAt, null);
    assert.equal(controller.orchestratorControllerServerId, null);

    // Re-seed while online, then hold a control mutation in flight and take the controller offline.
    controller.setHosts([{ serverId: "srv-home", label: "家-pc 主控", status: "online" }]);
    clock.now += 1_000;
    viewHandler = async () => clientView(false, "seed-control");
    await controller.refreshOrchestratorView();
    assert.equal(controller.orchestratorView?.summaryLine, "seed-control");
    assert.equal(controller.orchestratorViewUpdatedAt, clock.now);
    const seedUpdatedAt = controller.orchestratorViewUpdatedAt;
    const controlGate = deferred();
    controlHandler = async () => await controlGate.promise;
    const pendingControl = controller.controlScheduler({ action: "set_paused", paused: true });
    await flush(6);
    assert.equal(controller.getState().orchestratorControlPending, true);
    controller.setHosts([{ serverId: "srv-home", label: "家-pc 主控", status: "offline" }]);
    assert.equal(controller.orchestratorView, null);
    assert.equal(controller.orchestratorViewUpdatedAt, null);
    assert.equal(controller.orchestratorLoading, false);
    assert.equal(controller.orchestratorInFlight, null);
    controlGate.resolve(clientView(true, "revived-control"));
    assert.equal(await pendingControl, false, "late pre-offline control response returns false");
    assert.equal(controller.getState().orchestratorView, null, "late control response never revives the offline view");
    assert.equal(controller.orchestratorViewUpdatedAt, null, "late control never advances receipt time");
    assert.notEqual(controller.orchestratorViewUpdatedAt, seedUpdatedAt);
    assert.equal(controller.orchestratorControllerServerId, null);
    assert.equal(controller.orchestratorControllerEntryId, null);
    assert.equal(controller.getState().orchestratorControlPending, false);
  } finally {
    controller.dispose();
    registration.unregister();
  }
});

test("R250-R2-M4 facts success clears the backoff ladder even when agents fails; pure agents failure never records a facts failure; pre-facts connect failure does", async () => {
  const { createHostLoadService } = await loadHostLoad();
  const { crossHostOrchestratorSettingsSchema } = await loadSettings();
  const company = "pc-company";
  const settings = crossHostOrchestratorSettingsSchema.parse({
    enabled: true,
    controllerLabel: "主控",
    targetHosts: [{ label: "公司-pc", serverId: company, os: "windows" }],
  });
  const makeHarness = () => {
    const h = {
      clock: { now: T0 },
      agentsMode: "ok",
      factsMode: "ok",
      clientMode: "ok",
      factsCalls: 0,
      service: null,
    };
    const paseo = {
      hosts: {
        list: async () => ({
          self: { serverId: "pc-local", label: "主控" },
          hosts: [{ serverId: company, label: "公司-pc", enabled: true, status: "online" }],
        }),
        client: async () => {
          if (h.clientMode === "fail") throw new Error("connect refused");
          return {
            agents: {
              list: async () => {
                if (h.agentsMode === "fail") throw new Error("agents rpc failed");
                return remoteAgentsPage();
              },
            },
            dispose: async () => {},
          };
        },
      },
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
    };
    h.service = createHostLoadService({
      getSettings: () => settings,
      now: () => h.clock.now,
      readHostFacts: async ({ serverId }) => {
        h.factsCalls += 1;
        if (h.factsMode === "fail") throw new Error("facts rpc failed");
        return serverFacts(serverId, "公司-pc", { runningCount: 1, dshRunningCount: 0, sampledAt: h.clock.now });
      },
      factsBackoffScheduleMs: [1_000, 5_000],
      perHostTimeoutMs: 200,
      overallTimeoutMs: 1_000,
    });
    h.scan = async () => {
      const snap = await h.service.getSnapshot(paseo, { fresh: true, taskWeight: "heavy" });
      return snap.hosts.find((entry) => entry.serverId === company);
    };
    return h;
  };

  // (1) failure -> facts success + agents failure -> facts failure again -> must be allowed after the first tier (1s), not jump to 5s.
  {
    const h = makeHarness();
    try {
      h.clock.now = T0;
      h.agentsMode = "ok";
      h.factsMode = "fail";
      let host = await h.scan();
      assert.equal(host?.status, "error");
      assert.equal(host.backoff, true, "first facts failure enters backoff tier 1");
      assert.equal(h.factsCalls, 1);

      h.clock.now = T0 + 1_000;
      h.agentsMode = "fail";
      h.factsMode = "ok";
      host = await h.scan();
      assert.equal(host?.status, "error", "agents failure alone still marks the host error");
      assert.notEqual(host.backoff, true, "facts success + agents failure is not a facts failure/backoff");
      assert.equal(h.factsCalls, 2);

      h.clock.now = T0 + 1_000;
      h.agentsMode = "ok";
      h.factsMode = "fail";
      host = await h.scan();
      assert.equal(host?.status, "error");
      assert.equal(host.backoff, true);
      assert.equal(h.factsCalls, 3);

      h.clock.now = T0 + 2_100;
      h.agentsMode = "ok";
      h.factsMode = "ok";
      host = await h.scan();
      assert.equal(host?.status, "ok", "facts success cleared the prior failure ladder; next facts failure is tier 1 (1s), not tier 2 (5s)");
      assert.equal(h.factsCalls, 4, "host is not still blocked by a jumped backoff deadline");
    } finally {
      h.service.dispose();
    }
  }

  // (2) repeated pure agents failures never record a facts failure, so the next real facts failure still starts at tier 1.
  {
    const h = makeHarness();
    try {
      h.clock.now = T0;
      h.agentsMode = "fail";
      h.factsMode = "ok";
      let host = await h.scan();
      assert.equal(host?.status, "error");
      assert.notEqual(host.backoff, true);
      host = await h.scan();
      assert.equal(host?.status, "error");
      assert.equal(h.factsCalls, 2);

      h.clock.now = T0 + 100;
      h.agentsMode = "ok";
      h.factsMode = "fail";
      host = await h.scan();
      assert.equal(host?.status, "error");
      assert.equal(host.backoff, true);
      assert.equal(h.factsCalls, 3);

      h.clock.now = T0 + 1_200;
      h.agentsMode = "ok";
      h.factsMode = "ok";
      host = await h.scan();
      assert.equal(host?.status, "ok", "pure agents failures did not advance the facts backoff ladder");
      assert.equal(h.factsCalls, 4);
    } finally {
      h.service.dispose();
    }
  }

  // (3) overall connect failure before any facts read counts as a facts failure for backoff.
  {
    const h = makeHarness();
    try {
      h.clock.now = T0;
      h.clientMode = "fail";
      h.agentsMode = "ok";
      h.factsMode = "ok";
      let host = await h.scan();
      assert.equal(host?.status, "error");
      assert.equal(h.factsCalls, 0, "facts RPC never started before connect failure");

      h.clock.now = T0 + 500;
      h.clientMode = "ok";
      host = await h.scan();
      assert.equal(host?.status, "error");
      assert.equal(host.backoff, true, "connect failure before facts armed the facts backoff window");
      assert.match(host.error ?? "", /退避中/);
      assert.equal(h.factsCalls, 0, "host in backoff is not queried before the first-tier deadline");
    } finally {
      h.service.dispose();
    }
  }
});

test("R250-R2-S1 returning to foreground prunes overage orchestrator view and ready snapshots to pending before refreshing", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const root = {};
  const clock = { now: T0 };
  const registration = pool.registerHostResourcesExecutor(
    async () => clientSnapshot("srv-home", { sampledAt: clock.now }),
    root,
    { invokeView: async () => clientView(false, "fresh-view") },
  );
  registration.setServerId("srv-home");
  const controller = new HostResourcesController({
    root,
    now: () => clock.now,
    timeoutMs: 100,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  const token = Symbol("consumer");
  try {
    controller.setHosts([{ serverId: "srv-home", label: "家-pc", status: "online" }]);
    await controller.refresh();
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().hosts[0]?.status, "ready");
    assert.equal(controller.getState().hosts[0]?.snapshotReceivedAt, T0);
    assert.equal(controller.orchestratorViewUpdatedAt, T0);
    assert.equal(controller.getState().orchestratorView?.summaryLine, "fresh-view");

    // Establish active foreground, then move to background while time passes beyond the 60s grace.
    controller.attachConsumer(token);
    controller.setConsumerForeground(token, true);
    await controller.refresh();
    controller.setConsumerForeground(token, false);
    assert.equal(controller.getState().foreground, false);
    clock.now = T0 + 61_000;
    controller.setConsumerForeground(token, true);
    // The cleanup happens synchronously before the newly triggered refresh can resolve.
    let state = controller.getState();
    assert.equal(state.orchestratorView, null, "overage orchestrator view is pruned before foreground refresh");
    assert.equal(state.orchestratorViewUpdatedAt, null);
    assert.equal(state.orchestratorView?.summaryLine, undefined);
    assert.equal(controller.orchestratorControllerServerId, null);
    assert.equal(controller.orchestratorControllerEntryId, null);
    assert.equal(state.hosts[0]?.status, "pending", "overage ready host view is reset to pending");
    assert.equal(state.hosts[0]?.snapshot, undefined, "overage snapshot values are not shown on return to foreground");
    assert.equal(state.hosts[0]?.snapshotReceivedAt, undefined);
    assert.equal(state.onlineCount, 0);
    assert.equal(state.peakCpuPercent, null);
    assert.equal(state.peakMemPercent, null);
    assert.equal(controller.snapshotReceivedAt.size, 0);
    assert.equal(controller.consecutiveHostFailures.size, 0);

    // The foreground refresh fills fresh data at the new receipt time.
    await controller.refresh();
    state = controller.getState();
    assert.equal(state.hosts[0]?.status, "ready");
    assert.equal(state.hosts[0]?.snapshotReceivedAt, T0 + 61_000);
    assert.equal(state.onlineCount, 1);
    await controller.refreshOrchestratorView();
    assert.equal(controller.orchestratorViewUpdatedAt, T0 + 61_000);

    // Exactly 60_000ms old is not overage (> grace): kept until the refresh replaces it.
    controller.setConsumerForeground(token, false);
    clock.now = T0 + 61_000 + 60_000;
    controller.setConsumerForeground(token, true);
    state = controller.getState();
    assert.equal(state.orchestratorView?.summaryLine, "fresh-view", "exact 60s boundary view is still fresh");
    assert.equal(state.orchestratorViewUpdatedAt, T0 + 61_000);
    assert.equal(state.hosts[0]?.status, "ready", "exact 60s boundary snapshot is still fresh");
    assert.equal(state.hosts[0]?.snapshotReceivedAt, T0 + 61_000);
    await controller.refresh();
    assert.equal(controller.getState().hosts[0]?.snapshotReceivedAt, T0 + 61_000 + 60_000);
  } finally {
    controller.detachConsumer(token);
    controller.dispose();
    registration.unregister();
  }
});

test("R250-R2-S1 dispose clears orchestrator view/identity, hostViews and failure tracking and refreshes getState()", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const root = {};
  const clock = { now: T0 };
  let mode = "ready";
  const registration = pool.registerHostResourcesExecutor(
    async () => {
      if (mode === "throw") throw new Error("transient failure for tracking");
      return clientSnapshot("srv-home", { sampledAt: clock.now });
    },
    root,
    { invokeView: async () => clientView(false, "fresh-view") },
  );
  registration.setServerId("srv-home");
  const controller = new HostResourcesController({
    root,
    now: () => clock.now,
    timeoutMs: 50,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  try {
    controller.setHosts([{ serverId: "srv-home", label: "家-pc", status: "online" }]);
    await controller.refresh();
    await controller.refreshOrchestratorView();
    mode = "throw";
    clock.now = T0 + 1_000;
    await controller.refresh();
    assert.equal(controller.getState().hosts[0]?.status, "ready", "precondition: retained ready snapshot");
    assert.equal(controller.consecutiveHostFailures.get("srv-home"), 1, "precondition: failure tracking populated");
    assert.ok(controller.snapshotReceivedAt.has("srv-home"));
    assert.ok(controller.orchestratorView);
    assert.ok(controller.orchestratorControllerServerId);
    assert.ok(controller.orchestratorControllerEntryId);
    assert.equal(controller.hostViews.size, 1);

    controller.dispose();
    assert.equal(controller.orchestratorView, null, "dispose clears orchestratorView");
    assert.equal(controller.orchestratorViewUpdatedAt, null, "dispose clears orchestratorViewUpdatedAt");
    assert.equal(controller.orchestratorControllerServerId, null, "dispose clears controller server id");
    assert.equal(controller.orchestratorControllerEntryId, null, "dispose clears controller entry id");
    assert.equal(controller.orchestratorLoading, false);
    assert.equal(controller.orchestratorControlPending, false);
    assert.equal(controller.orchestratorInFlight, null);
    assert.equal(controller.hostViews.size, 0, "dispose clears hostViews");
    assert.equal(controller.snapshotReceivedAt.size, 0, "dispose clears snapshot receipt tracking");
    assert.equal(controller.consecutiveHostFailures.size, 0, "dispose clears failure tracking");

    const state = controller.getState();
    assert.strictEqual(state, controller.state, "getState returns the refreshed post-dispose state");
    assert.equal(state.orchestratorView, null);
    assert.equal(state.orchestratorViewUpdatedAt, null);
    assert.deepEqual(state.hosts, []);
    assert.equal(state.onlineCount, 0);
    assert.equal(state.peakCpuPercent, null);
    assert.equal(state.peakMemPercent, null);
    assert.equal(state.lastUpdatedAt, null, "dispose clears the stale last-updated timestamp");
    assert.equal(state.refreshing, false);
    assert.equal(state.foreground, false);
    assert.equal(state.orchestratorLoading, false);
    assert.equal(state.orchestratorControlPending, false);
    controller.dispose(); // idempotent second dispose keeps the cleared state
    assert.equal(controller.getState().orchestratorView, null);
    assert.equal(controller.getState().orchestratorViewUpdatedAt, null);
  } finally {
    controller.dispose();
    registration.unregister();
  }
});

/* ---------------------------------------------------------------------------------------------- */
/* R250 Round 3 — remaining boundary races in client/host-resources-store.ts only                  */
/* ---------------------------------------------------------------------------------------------- */

test("R250-R3-R2-M1a real controller view with a derived id clears immediately when its source entry unregisters (same-signature setHosts and failed refresh)", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const hosts = [{ serverId: "srv-b", label: "主控 B", status: "online" }];

  // (a) Unregister + same-signature setHosts must clear despite the derived non-null serverId.
  {
    const root = {};
    const clock = { now: T0 };
    const registration = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-b"), root, {
      // Real controller view: hosts[] carries isController:true and isLocal:true, so the store
      // derives a non-null serverId even while the executor itself is still unbound.
      invokeView: async () => controllerViewWithHost("srv-b", "主控 B", "view-B", { isController: true, isLocal: true }),
    });
    const entryId = pool.getHostResourcesPoolEntries(root).find((entry) => entry.serverId === null)?.id ?? null;
    assert.ok(entryId);
    const controller = new HostResourcesController({ root, now: () => clock.now, timeoutMs: 25 });
    try {
      controller.setHosts(hosts);
      await controller.refreshOrchestratorView();
      assert.equal(controller.getState().orchestratorView?.summaryLine, "view-B");
      assert.equal(controller.orchestratorControllerServerId, "srv-b", "derived from the real isController/isLocal host");
      assert.equal(controller.orchestratorControllerEntryId, entryId);
      registration.unregister();
      assert.equal(controller.controllerDirectoryStatus().entryExists, false, "unregistered source entry is never reported alive");
      controller.setHosts(hosts); // identical directory signature
      assert.equal(controller.orchestratorView, null, "same-signature setHosts clears when the derived-id source entry vanished");
      assert.equal(controller.orchestratorViewUpdatedAt, null);
      assert.equal(controller.orchestratorControllerServerId, null);
      assert.equal(controller.orchestratorControllerEntryId, null);
      assert.equal(controller.getState().orchestratorView, null);
      // A subsequent failed refresh must also keep it cleared.
      await controller.refreshOrchestratorView();
      assert.equal(controller.orchestratorView, null);
      assert.equal(controller.orchestratorViewUpdatedAt, null);
    } finally {
      controller.dispose();
      registration.unregister();
    }
  }

  // (b) Unregister + failed refresh directly (no intermediate setHosts) must clear inside the 60s window.
  {
    const root = {};
    const clock = { now: T0 };
    const registration = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-b"), root, {
      invokeView: async () => controllerViewWithHost("srv-b", "主控 B", "view-B-direct", { isController: true, isLocal: true }),
    });
    const entryId = pool.getHostResourcesPoolEntries(root).find((entry) => entry.serverId === null)?.id ?? null;
    assert.ok(entryId);
    const controller = new HostResourcesController({ root, now: () => clock.now, timeoutMs: 25 });
    try {
      controller.setHosts(hosts);
      await controller.refreshOrchestratorView();
      assert.equal(controller.getState().orchestratorView?.summaryLine, "view-B-direct");
      assert.equal(controller.orchestratorControllerServerId, "srv-b");
      assert.equal(controller.orchestratorControllerEntryId, entryId);
      registration.unregister();
      clock.now = T0 + 1_000; // well inside the 60s freshness grace
      await controller.refreshOrchestratorView();
      assert.equal(controller.orchestratorView, null, "failed refresh clears immediately when the derived-id source entry is unregistered");
      assert.equal(controller.orchestratorViewUpdatedAt, null);
      assert.equal(controller.orchestratorControllerServerId, null);
      assert.equal(controller.orchestratorControllerEntryId, null);
      assert.equal(controller.getState().orchestratorView, null);
    } finally {
      controller.dispose();
      registration.unregister();
    }
  }
});

test("R250-R3-R2-M1b real controller view with a derived id lets the entry's real bound serverId override verification and clears when that bound host is non-online", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();

  // (a) Derived srv-b is online, but the entry binds to non-online srv-x -> authoritative bound id wins and clears.
  {
    const root = {};
    const clock = { now: T0 };
    const registration = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-b"), root, {
      invokeView: async () => controllerViewWithHost("srv-b", "主控 B", "view-B", { isController: true, isLocal: true }),
    });
    const entryId = pool.getHostResourcesPoolEntries(root).find((entry) => entry.serverId === null)?.id ?? null;
    assert.ok(entryId);
    const controller = new HostResourcesController({ root, now: () => clock.now, timeoutMs: 25 });
    try {
      controller.setHosts([
        { serverId: "srv-b", label: "视图内派生主机", status: "online" },
        { serverId: "srv-x", label: "真实绑定但异常的主机", status: "error" },
      ]);
      await controller.refreshOrchestratorView();
      assert.equal(controller.getState().orchestratorView?.summaryLine, "view-B");
      assert.equal(controller.orchestratorControllerServerId, "srv-b");
      assert.equal(controller.orchestratorControllerEntryId, entryId);
      // Binding notifies handleExecutorBound synchronously and must re-verify against srv-x, not srv-b.
      registration.setServerId("srv-x");
      assert.equal(controller.orchestratorView, null, "binding the source entry to a non-online serverId clears immediately even when the derived id is online");
      assert.equal(controller.orchestratorViewUpdatedAt, null);
      assert.equal(controller.orchestratorControllerServerId, null);
      assert.equal(controller.orchestratorControllerEntryId, null);
      assert.equal(controller.getState().orchestratorView, null);
    } finally {
      controller.dispose();
      registration.unregister();
    }
  }

  // (b) When the entry's real bound host is online, that authoritative id replaces the derived one.
  {
    const root = {};
    const clock = { now: T0 };
    const registration = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-b"), root, {
      invokeView: async () => controllerViewWithHost("srv-b", "主控 B", "view-B-promote", { isController: true, isLocal: true }),
    });
    const controller = new HostResourcesController({ root, now: () => clock.now, timeoutMs: 25 });
    try {
      controller.setHosts([
        { serverId: "srv-b", label: "视图内派生主机", status: "online" },
        { serverId: "srv-real-bound", label: "真实绑定在线主机", status: "online" },
      ]);
      await controller.refreshOrchestratorView();
      assert.equal(controller.getState().orchestratorView?.summaryLine, "view-B-promote");
      assert.equal(controller.orchestratorControllerServerId, "srv-b");
      registration.setServerId("srv-real-bound");
      assert.equal(controller.getState().orchestratorView?.summaryLine, "view-B-promote", "online real bound host keeps the view");
      assert.equal(controller.orchestratorControllerServerId, "srv-real-bound", "real entry.serverId overrides the derived controller id");
      // Now the authoritative bound host goes offline while the old derived host stays online -> clears.
      controller.setHosts([
        { serverId: "srv-b", label: "视图内派生主机", status: "online" },
        { serverId: "srv-real-bound", label: "真实绑定在线主机", status: "offline" },
      ]);
      assert.equal(controller.orchestratorView, null, "bound real host offline clears even though the old derived host is online");
      assert.equal(controller.orchestratorViewUpdatedAt, null);
      assert.equal(controller.orchestratorControllerServerId, null);
      assert.equal(controller.orchestratorControllerEntryId, null);
    } finally {
      controller.dispose();
      registration.unregister();
    }
  }
});

test("R250-R3-R2-M2 foreground overage prune invalidates in-flight control from before background; old response returns false and never revives, normal foreground control still works", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const root = {};
  const clock = { now: T0 };
  let viewHandler = async () => clientView(false, "seed-r3");
  const controlGate = deferred();
  let controlHandler = async () => await controlGate.promise;
  const registration = pool.registerHostResourcesExecutor(async () => clientSnapshot("srv-home", { sampledAt: clock.now }), root, {
    invokeView: async () => await viewHandler(),
    invokeControl: async (input) => await controlHandler(input),
  });
  registration.setServerId("srv-home");
  const controller = new HostResourcesController({
    root,
    now: () => clock.now,
    timeoutMs: 5_000,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  const token = Symbol("consumer");
  try {
    controller.setHosts([{ serverId: "srv-home", label: "家-pc 主控", status: "online" }]);
    controller.attachConsumer(token);
    controller.setConsumerForeground(token, true);
    await controller.refresh();
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView?.summaryLine, "seed-r3");
    assert.equal(controller.orchestratorViewUpdatedAt, T0);
    const generationBefore = controller.generation;

    // T0: control mutation is in flight (deferred response).
    const pendingControl = controller.controlScheduler({ action: "set_paused", paused: true });
    await flush(6);
    assert.equal(controller.getState().orchestratorControlPending, true);
    const epochBeforePrune = controller.orchestratorControllerEpoch;
    const seqBeforePrune = controller.orchestratorRequestSeq;

    // Background, then return at T0+120000 with the view and snapshot both overage.
    controller.setConsumerForeground(token, false);
    assert.equal(controller.generation, generationBefore + 1, "background bumps generation");
    clock.now = T0 + 120_000;
    controller.setConsumerForeground(token, true);
    const stateAfterPrune = controller.getState();
    assert.equal(stateAfterPrune.orchestratorView, null, "overage view pruned on foreground return");
    assert.equal(stateAfterPrune.orchestratorViewUpdatedAt, null);
    assert.equal(stateAfterPrune.orchestratorControlPending, false, "prune invalidates the pending control state");
    assert.ok(controller.orchestratorControllerEpoch > epochBeforePrune, "prune bumps controller epoch");
    assert.ok(controller.orchestratorRequestSeq > seqBeforePrune, "prune bumps request seq");
    assert.equal(controller.orchestratorInFlight, null);
    assert.equal(controller.orchestratorLoading, false);

    // The pre-background deferred control response resolves after prune: rejected, no revival, no timestamps advanced.
    controlGate.resolve(clientView(true, "revived-control-after-background"));
    assert.equal(await pendingControl, false, "stale pre-background control response returns false");
    const afterOldControl = controller.getState();
    assert.equal(afterOldControl.orchestratorView, null, "old control response never revives the pruned view");
    assert.equal(afterOldControl.orchestratorViewUpdatedAt, null, "old control never advances receipt time");
    assert.equal(controller.orchestratorControllerServerId, null);
    assert.equal(controller.orchestratorControllerEntryId, null);
    assert.equal(afterOldControl.orchestratorControlPending, false);

    // Ordinary foreground control (generation unchanged) still works exactly as before.
    await controller.refresh();
    clock.now = T0 + 121_000;
    viewHandler = async () => clientView(false, "fresh-after-prune");
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView?.summaryLine, "fresh-after-prune");
    assert.equal(controller.orchestratorViewUpdatedAt, T0 + 121_000);
    const generationBeforeNormalControl = controller.generation;
    controlHandler = async (input) => clientView(input?.paused === true, "control-foreground-ok");
    assert.equal(await controller.controlScheduler({ action: "set_paused", paused: true }), true, "normal foreground control still returns true");
    assert.equal(controller.generation, generationBeforeNormalControl, "foreground control keeps generation unchanged");
    assert.equal(controller.getState().orchestratorView?.summaryLine, "control-foreground-ok");
    assert.equal(controller.orchestratorViewUpdatedAt, T0 + 121_000);
  } finally {
    controller.detachConsumer(token);
    controller.dispose();
    registration.unregister();
  }
});
