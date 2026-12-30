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
  const headings = [...changelog.matchAll(/^## (.+)$/gm)].map((match) => match[1].trim());
  assert.equal(headings[0], "Unreleased", "CHANGELOG top heading is the single Unreleased section");
  assert.equal(headings.filter((heading) => heading === "Unreleased").length, 1, "only one Unreleased section");
  const unreleasedBlock = changelog.slice(changelog.indexOf("## Unreleased"), changelog.indexOf("## v0.14.2"));
  assert.ok(unreleasedBlock.includes("R250"), "Unreleased records R250");
  assert.ok(unreleasedBlock.includes("REQ-37"), "Unreleased references REQ-37");

  const overview = read("OVERVIEW.md");
  assert.ok(overview.includes("R250"), "OVERVIEW current summary records R250");
  assert.equal(/^#{1,6}\s+Unreleased\b/m.test(overview), false, "OVERVIEW keeps no Unreleased heading");

  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.version, "0.14.2", "package.json version stays 0.14.2");
});
