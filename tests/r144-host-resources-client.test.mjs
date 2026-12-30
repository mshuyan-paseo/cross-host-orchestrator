import assert from "node:assert/strict";
import { test } from "node:test";

const loadPool = () => import("../client/host-resources-pool.ts");
const loadStore = () => import("../client/host-resources-store.ts");

const flush = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function snapshot(serverId, overrides = {}) {
  return {
    serverId,
    hostname: `${serverId}-host`,
    platform: "win32",
    cpuCores: 8,
    cpuUsageRatio: 0.32,
    cpuUsedCores: 2.6,
    cpuPercent: 32,
    cpuReady: true,
    totalMemMB: 32768,
    availMemMB: 15401,
    usedMemMB: 17367,
    memUsageRatio: 0.53,
    memPercent: 53,
    containerCapped: false,
    capacityState: "open",
    sampledAt: 1_000,
    ...overrides,
  };
}

test("R144 pool: globalThis Symbol.for key, per-host executor registration, serverId binding and unregistration", async () => {
  const pool = await loadPool();
  assert.equal(pool.HOST_RESOURCES_POOL_KEY, Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-pool.v1"));
  // R250: direct per-host budget raised 4s -> 6s; the orchestrator view has its own 10s budget.
  assert.equal(pool.DEFAULT_HOST_RESOURCES_TIMEOUT_MS, 6000);
  const root = {};
  assert.deepEqual(pool.getHostResourcesPoolEntries(root), []);
  const first = pool.registerHostResourcesExecutor(async () => snapshot("srv-a"), root);
  const second = pool.registerHostResourcesExecutor(async () => snapshot("srv-b"), root);
  let entries = pool.getHostResourcesPoolEntries(root);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].serverId, null);
  assert.equal(entries[0].invoke instanceof Function, true);
  first.setServerId("  srv-a  ");
  second.setServerId("srv-b");
  entries = pool.getHostResourcesPoolEntries(root);
  // r2 M-05: LIFO snapshot order — the newest registration is first.
  assert.equal(entries[0].serverId, "srv-b");
  assert.equal(entries[1].serverId, "srv-a");
  const frozenView = entries[1];
  first.setServerId("srv-renamed");
  assert.equal(frozenView.serverId, "srv-a", "returned pool snapshots are immutable views");
  assert.equal(pool.getHostResourcesPoolEntries(root)[1].serverId, "srv-renamed");
  first.setServerId("   ");
  assert.equal(pool.getHostResourcesPoolEntries(root)[1].serverId, "srv-renamed", "blank ids are ignored");
  first.unregister();
  first.setServerId("resurrect");
  entries = pool.getHostResourcesPoolEntries(root);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].serverId, "srv-b");
  second.unregister();
  assert.deepEqual(pool.getHostResourcesPoolEntries(root), []);
});

test("R144 poll: concurrent per-host requests isolate offline/unavailable/timeout/error/invalid results", async () => {
  const pool = await loadPool();
  const root = {};
  let slowStarted = false;
  let fastStarted = false;
  let errorStarted = false;
  pool.registerHostResourcesExecutor(async () => {
    fastStarted = true;
    return snapshot("srv-fast", { cpuPercent: 32, cpuUsageRatio: 0.32 });
  }, root).setServerId("srv-fast");
  pool.registerHostResourcesExecutor(async () => {
    errorStarted = true;
    throw new Error("stderr C:\\secret\\openai-key path /home/private");
  }, root).setServerId("srv-error");
  pool.registerHostResourcesExecutor(async () => new Promise(() => { slowStarted = true; }), root).setServerId("srv-slow");
  pool.registerHostResourcesExecutor(async () => ({ ...snapshot("srv-invalid"), cpuPercent: 999 }), root).setServerId("srv-invalid");
  const hosts = [
    { serverId: "srv-fast", label: "快速机", status: "online" },
    { serverId: "srv-error", label: "报错机", status: "online" },
    { serverId: "srv-slow", label: "慢机", status: "online" },
    { serverId: "srv-missing", label: "未装插件", status: "online" },
    { serverId: "srv-invalid", label: "畸形输出", status: "online" },
    { serverId: "srv-off", label: "离线机", status: "offline" },
  ];
  const updates = [];
  const startedAt = Date.now();
  const pending = pool.pollHostResources({
    hosts,
    root,
    timeoutMs: 35,
    onHostUpdate: (result) => updates.push({ at: Date.now() - startedAt, result }),
  });
  await delay(5);
  assert.equal(fastStarted, true);
  assert.equal(errorStarted, true);
  assert.equal(slowStarted, true);
  assert.ok(updates.some((item) => item.result.serverId === "srv-fast" && item.result.status === "ready"), "fast host updates before slow host times out");
  const results = await pending;
  const byId = Object.fromEntries(results.map((result) => [result.serverId, result]));
  assert.equal(byId["srv-fast"].status, "ready");
  assert.equal(byId["srv-fast"].snapshot.cpuPercent, 32);
  assert.equal(byId["srv-error"].status, "error");
  assert.equal(byId["srv-slow"].status, "timeout");
  assert.equal(byId["srv-missing"].status, "unavailable");
  assert.equal(byId["srv-invalid"].status, "error");
  assert.equal(byId["srv-off"].status, "offline");
  assert.equal(results.length, hosts.length);
  const serialized = JSON.stringify(results);
  assert.equal(serialized.includes("secret"), false, "raw errors/paths are never surfaced in results");
  assert.equal(serialized.includes("stderr"), false);
  assert.equal(serialized.includes("openai-key"), false);
  // The missing host had no executor, so only the four registered executors were invoked.
  assert.equal(updates.filter((item) => item.result.status === "ready").length, 1);
});

test("R144 controller: foreground-only fixed-interval polling, immediate refresh, interval switch, hide/show cleanup", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const root = {};
  let invocations = 0;
  pool.registerHostResourcesExecutor(async () => {
    invocations += 1;
    return snapshot("srv-a", { cpuPercent: 32, cpuUsageRatio: 0.32 });
  }, root).setServerId("srv-a");
  let tick = null;
  let intervalMs = null;
  let cleared = 0;
  const controller = new HostResourcesController({
    root,
    now: () => 5_000,
    timeoutMs: 100,
    setIntervalFn: (handler, ms) => { tick = handler; intervalMs = ms; return { id: 1 }; },
    clearIntervalFn: () => { cleared += 1; tick = null; intervalMs = null; },
  });
  controller.setHosts([{ serverId: "srv-a", label: "公司-笔记本", status: "online" }]);
  const token = Symbol("consumer");
  controller.attachConsumer(token);
  controller.setConsumerForeground(token, false);
  await flush();
  assert.equal(invocations, 0, "background/not-foreground consumer must not poll");
  assert.equal(tick, null);

  controller.setConsumerForeground(token, true);
  await flush();
  assert.equal(invocations, 1, "becoming foreground polls immediately");
  assert.equal(intervalMs, 10_000, "default interval is fixed 10s");
  let state = controller.getState();
  assert.equal(state.intervalSec, 10);
  assert.equal(state.collapsed, true, "R148: first run defaults to the collapsed one-line bar");
  assert.equal(state.foreground, true);
  assert.equal(state.onlineCount, 1);
  assert.equal(state.peakCpuPercent, 32);
  assert.equal(state.peakMemPercent, 53);
  assert.equal(state.lastUpdatedAt, 5_000);
  assert.equal(state.hosts[0].label, "公司-笔记本");
  assert.equal(state.hosts[0].status, "ready");

  assert.equal(typeof tick, "function");
  tick();
  await flush();
  assert.equal(invocations, 2, "interval tick polls again");

  controller.setIntervalSec(5);
  state = controller.getState();
  assert.equal(state.intervalSec, 5);
  assert.equal(intervalMs, 5_000, "changing interval immediately reschedules the timer");
  controller.setIntervalSec(15);
  assert.equal(controller.getState().intervalSec, 15);
  assert.equal(intervalMs, 15_000);
  controller.setIntervalSec(30);
  assert.equal(controller.getState().intervalSec, 30);
  assert.equal(intervalMs, 30_000);
  controller.setIntervalSec(10);
  assert.equal(intervalMs, 10_000);

  const beforeHide = invocations;
  controller.setConsumerForeground(token, false);
  assert.equal(tick, null, "background clears the timer immediately");
  assert.ok(cleared >= 1);
  state = controller.getState();
  assert.equal(state.foreground, false);
  await delay(15);
  assert.equal(invocations, beforeHide, "no hidden polling occurs");
  tick?.();
  await flush();
  assert.equal(invocations, beforeHide);

  controller.setConsumerForeground(token, true);
  await flush();
  assert.equal(invocations, beforeHide + 1, "returning to foreground refreshes immediately");
  assert.equal(intervalMs, 10_000);
  controller.detachConsumer(token);
  assert.equal(tick, null, "unmount/detach clears the timer");
  controller.dispose();
});

test("R144 controller: single-flight prevents overlapping manual/timer/host refreshes", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const root = {};
  let invocations = 0;
  let release = null;
  pool.registerHostResourcesExecutor(async () => {
    invocations += 1;
    return await new Promise((resolve) => { release = () => resolve(snapshot("srv-a")); });
  }, root).setServerId("srv-a");
  let tick = null;
  const controller = new HostResourcesController({
    root,
    timeoutMs: 500,
    setIntervalFn: (handler) => { tick = handler; return 1; },
    clearIntervalFn: () => { tick = null; },
  });
  controller.setHosts([{ serverId: "srv-a", label: "A", status: "online" }]);
  const token = Symbol("consumer");
  controller.attachConsumer(token);
  controller.setConsumerForeground(token, true);
  await flush();
  assert.equal(invocations, 1);
  assert.equal(controller.getState().refreshing, true);
  const p2 = controller.refresh();
  const p3 = controller.refresh();
  tick();
  await flush();
  assert.equal(invocations, 1, "manual refresh and timer tick reuse the single in-flight request");
  assert.equal(typeof release, "function");
  release();
  await Promise.all([p2, p3]);
  await flush();
  assert.equal(controller.getState().refreshing, false);
  assert.equal(controller.getState().hosts[0].status, "ready");
  tick();
  await flush();
  assert.equal(invocations, 2, "a completed poll allows the next scheduled poll");
  release();
  await flush();
  controller.detachConsumer(token);
  controller.dispose();
});

test("R144 controller: slow host shows timeout without blocking or discarding fast host data; hidden late results are ignored", async () => {
  const pool = await loadPool();
  const { HostResourcesController } = await loadStore();
  const root = {};
  let releaseSlow = null;
  pool.registerHostResourcesExecutor(async () => snapshot("srv-fast", { cpuPercent: 32 }), root).setServerId("srv-fast");
  pool.registerHostResourcesExecutor(async () => await new Promise((resolve) => { releaseSlow = () => resolve(snapshot("srv-slow")); }), root).setServerId("srv-slow");
  const controller = new HostResourcesController({
    root,
    timeoutMs: 30,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  controller.setHosts([
    { serverId: "srv-fast", label: "快", status: "online" },
    { serverId: "srv-slow", label: "慢", status: "online" },
    { serverId: "srv-off", label: "离线", status: "offline" },
  ]);
  const token = Symbol("consumer");
  controller.attachConsumer(token);
  controller.setConsumerForeground(token, true);
  await delay(5);
  let state = controller.getState();
  let fast = state.hosts.find((host) => host.serverId === "srv-fast");
  let slow = state.hosts.find((host) => host.serverId === "srv-slow");
  let off = state.hosts.find((host) => host.serverId === "srv-off");
  assert.equal(fast.status, "ready");
  assert.equal(fast.snapshot.cpuPercent, 32);
  assert.equal(slow.status, "pending");
  assert.equal(off.status, "offline");
  await delay(40);
  state = controller.getState();
  slow = state.hosts.find((host) => host.serverId === "srv-slow");
  assert.equal(slow.status, "timeout");
  assert.equal(state.onlineCount, 1);
  assert.equal(state.peakCpuPercent, 32);

  // Visibility hide during an in-flight request: late resolution must not be applied.
  releaseSlow = null;
  controller.setConsumerForeground(token, false);
  controller.setConsumerForeground(token, true);
  await delay(5);
  assert.equal(typeof releaseSlow, "function", "foreground refresh started a fresh slow request");
  controller.setConsumerForeground(token, false);
  const hiddenBefore = controller.getState().hosts.find((host) => host.serverId === "srv-slow").status;
  releaseSlow?.();
  await flush();
  assert.equal(controller.getState().hosts.find((host) => host.serverId === "srv-slow").status, hiddenBefore, "late hidden result is ignored");
  controller.detachConsumer(token);
  controller.dispose();
});

test("R144 preferences: collapsed/interval preference is sanitized, remembered across controllers and shared across hosts", async () => {
  const { HostResourcesController, getSharedHostResourcesRuntime, resetSharedHostResourcesRuntime, HOST_RESOURCES_RUNTIME_KEY, HOST_RESOURCES_INTERVALS } = await loadStore();
  assert.equal(HOST_RESOURCES_RUNTIME_KEY, Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1"));
  assert.deepEqual([...HOST_RESOURCES_INTERVALS], [5, 10, 15, 30]);
  const persisted = { collapsed: false, intervalSec: 10 };
  const writes = [];
  const storage = {
    read: () => persisted,
    write: (value) => { writes.push(value); persisted.collapsed = value.collapsed; persisted.intervalSec = value.intervalSec; },
  };
  const first = new HostResourcesController({ storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(first.getState().collapsed, false);
  assert.equal(first.getState().intervalSec, 10);
  first.setCollapsed(true);
  first.setIntervalSec(15);
  assert.deepEqual(writes.at(-1), { collapsed: true, intervalSec: 15 });
  first.dispose();

  const second = new HostResourcesController({ storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(second.getState().collapsed, true, "collapsed state is remembered");
  assert.equal(second.getState().intervalSec, 15, "refresh interval is remembered");
  second.setIntervalSec(7);
  assert.equal(second.getState().intervalSec, 15, "unsupported interval is ignored");
  second.dispose();

  const corrupt = new HostResourcesController({ storage: { read: () => ({ collapsed: "yes", intervalSec: 999 }), write: () => {} }, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(corrupt.getState().collapsed, true, "R148: invalid/missing preference falls back to collapsed");
  assert.equal(corrupt.getState().intervalSec, 10);
  corrupt.dispose();

  // Shared runtime: every host's contribute renders the same singleton controller/state.
  const root = {};
  const sharedA = getSharedHostResourcesRuntime({ root, storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  const sharedB = getSharedHostResourcesRuntime({ root, storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.strictEqual(sharedA, sharedB);
  sharedA.setCollapsed(false);
  assert.equal(sharedB.getState().collapsed, false);
  sharedB.setIntervalSec(5);
  assert.equal(sharedA.getState().intervalSec, 5);
  resetSharedHostResourcesRuntime(root);
  assert.equal(root[HOST_RESOURCES_RUNTIME_KEY], undefined);
});
