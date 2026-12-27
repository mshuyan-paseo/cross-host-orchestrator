import assert from "node:assert/strict";
import test from "node:test";

/**
 * R168 — hot-reload singleton self-heal. Paseo updates a plugin bundle without restarting the
 * desktop renderer; a Symbol.for singleton left by an older bundle may lack new methods.
 */
const loadStore = () => import("../client/host-resources-store.ts");

test("R168 runtime self-heal: incomplete legacy singleton is disposed, intervalSec migrated and replaced in place", async () => {
  const mod = await loadStore();
  const root = {};
  let disposed = 0;
  const legacy = {
    intervalSec: 15,
    collapsed: false,
    getState: () => ({ hosts: [] }),
    subscribe: () => () => {},
    // Deliberately missing refreshOrchestratorView, controlScheduler, refresh, getSnapshot.
    dispose() { disposed += 1; },
  };
  root[mod.HOST_RESOURCES_RUNTIME_KEY] = legacy;
  const runtime = mod.getSharedHostResourcesRuntime({ root });
  assert.notEqual(runtime, legacy, "stale singleton must not be returned");
  assert.equal(root[mod.HOST_RESOURCES_RUNTIME_KEY], runtime, "new runtime is written back in place");
  assert.equal(disposed, 1, "legacy timers/subscriptions are disposed exactly once");
  assert.equal(mod.HOST_RESOURCES_RUNTIME_API_VERSION, 2);
  assert.equal(runtime.apiVersion, 2);
  for (const method of ["refreshOrchestratorView", "controlScheduler", "refresh", "getSnapshot", "subscribe", "getState"]) {
    assert.equal(typeof runtime[method], "function", `${method} must be present on healed runtime`);
  }
  assert.equal(runtime.getSnapshot(), runtime.getState());
  assert.equal(runtime.intervalSec, 15, "valid legacy refresh interval survives hot update");
  assert.equal(runtime.collapsed, false, "existing preference survives hot update");
  assert.equal(mod.getSharedHostResourcesRuntime({ root }), runtime, "healthy runtime is reused unchanged");
  runtime.dispose();
});

test("R168 runtime self-heal: throwing/broken legacy dispose never blocks recovery and invalid interval falls back", async () => {
  const mod = await loadStore();
  const root = {};
  const legacy = {
    apiVersion: 1,
    intervalSec: 7,
    getSnapshot: () => ({}),
    subscribe: () => () => {},
    dispose() { throw new Error("legacy timer cleanup failed"); },
  };
  root[mod.HOST_RESOURCES_RUNTIME_KEY] = legacy;
  const runtime = mod.getSharedHostResourcesRuntime({ root });
  assert.notEqual(runtime, legacy);
  assert.equal(root[mod.HOST_RESOURCES_RUNTIME_KEY], runtime);
  assert.equal(runtime.apiVersion, 2);
  assert.equal(runtime.intervalSec, mod.DEFAULT_HOST_RESOURCES_INTERVAL_SEC);
  assert.equal(typeof runtime.refreshOrchestratorView, "function");
  assert.equal(typeof runtime.controlScheduler, "function");
  assert.equal(typeof runtime.refresh, "function");
  runtime.dispose();
});

test("R168 runtime self-heal: apiVersion 2 impostor missing a required method is still rejected", async () => {
  const mod = await loadStore();
  const root = {};
  let disposed = 0;
  const broken = {
    apiVersion: 2,
    intervalSec: 30,
    refresh: async () => {},
    controlScheduler: async () => true,
    getSnapshot: () => ({}),
    subscribe: () => () => {},
    dispose() { disposed += 1; },
  };
  root[mod.HOST_RESOURCES_RUNTIME_KEY] = broken;
  const runtime = mod.getSharedHostResourcesRuntime({ root });
  assert.notEqual(runtime, broken);
  assert.equal(disposed, 1);
  assert.equal(typeof runtime.refreshOrchestratorView, "function");
  assert.equal(runtime.intervalSec, 30);
  runtime.dispose();
});

test("R168 style preference: generic PC/mobile aliases share one live store and persist rings", async () => {
  const mod = await import("../client/mobile-resource-bar-style.ts");
  assert.equal(typeof mod.useResourceBarStyle, "function");
  assert.equal(typeof mod.setResourceBarStyle, "function");
  assert.equal(mod.RESOURCE_BAR_STYLE_OPTIONS, mod.MOBILE_RESOURCE_BAR_STYLE_OPTIONS);
  const root = {};
  assert.equal(mod.getResourceBarStyle(root), "bars");
  assert.equal(mod.setResourceBarStyle("rings", root), "rings");
  assert.equal(mod.getMobileResourceBarStyle(root), "rings");
  const notifications = [];
  const off = mod.subscribeResourceBarStyle(() => { notifications.push(mod.getResourceBarStyle(root)); }, root);
  mod.setMobileResourceBarStyle("bars", root);
  assert.deepEqual(notifications, ["bars"]);
  off();
});

test("R168 r3 runtime contract: REQUIRED_RUNTIME_METHODS enumerates all 19 actually invoked capabilities and rejects any apiVersion>=2 impostor missing exactly one", async () => {
  const mod = await loadStore();
  const expected = [
    "refreshOrchestratorView", "controlScheduler", "refreshDshSupplierPolicyView", "restoreDshSupplier", "refresh", "getSnapshot", "subscribe",
    "setStorage", "getState", "setHosts", "attachConsumer", "detachConsumer",
    "setConsumerForeground", "setIntervalSec", "setCollapsed", "refreshNow", "setSchedulerPaused",
    "cancelDoorbell", "dispose",
  ];
  assert.deepEqual(mod.REQUIRED_RUNTIME_METHODS, expected, "single authoritative capability list must cover every invoked method");
  const healthy = new mod.HostResourcesController({ root: {} });
  try {
    for (const method of expected) assert.equal(typeof healthy[method], "function", `real HostResourcesController must implement ${method}`);
  } finally { healthy.dispose(); }
  for (const missing of expected) {
    const root = {};
    let disposed = 0;
    const impostor = { apiVersion: mod.HOST_RESOURCES_RUNTIME_API_VERSION, intervalSec: 15 };
    for (const method of expected) {
      impostor[method] = method === "dispose" ? () => { disposed += 1; } : () => {};
    }
    delete impostor[missing];
    root[mod.HOST_RESOURCES_RUNTIME_KEY] = impostor;
    const runtime = mod.getSharedHostResourcesRuntime({ root });
    assert.notEqual(runtime, impostor, `missing ${missing} must invalidate the singleton even with apiVersion 2`);
    assert.equal(root[mod.HOST_RESOURCES_RUNTIME_KEY], runtime, `missing ${missing}: replacement written back`);
    assert.equal(disposed, missing === "dispose" ? 0 : 1, `missing ${missing}: old dispose is best-effort exactly once when available`);
    assert.ok(runtime.apiVersion >= mod.HOST_RESOURCES_RUNTIME_API_VERSION);
    for (const method of expected) assert.equal(typeof runtime[method], "function", `healed runtime implements ${method}`);
    assert.equal(runtime.intervalSec, 15, `missing ${missing}: valid legacy interval migrated`);
    runtime.dispose();
  }
  const futureRoot = {};
  const futureCandidate = { apiVersion: mod.HOST_RESOURCES_RUNTIME_API_VERSION + 1 };
  for (const method of expected) futureCandidate[method] = () => {};
  futureRoot[mod.HOST_RESOURCES_RUNTIME_KEY] = futureCandidate;
  assert.equal(mod.getSharedHostResourcesRuntime({ root: futureRoot }), futureCandidate, "newer compatible apiVersion>=required is reused");
});
