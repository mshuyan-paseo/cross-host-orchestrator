import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * R253 (REQ-39) — resource bar style/interval device persistence.
 *
 * The R253 production modules are loaded lazily so the pre-implementation red baseline reports
 * explicit per-test failures instead of a single import-time crash.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
async function load(relativePath) {
  try {
    return await import(relativePath);
  } catch (error) {
    return { __loadError: error };
  }
}
function need(mod, label) {
  assert.equal(mod.__loadError, undefined, `${label} must be loadable: ${mod.__loadError?.message ?? "unknown import failure"}`);
  return mod;
}

const deviceContract = await load("../shared/device-preferences.ts");
const syncModule = await load("../client/device-preferences-sync.ts");
const mobileStyle = await import("../client/mobile-resource-bar-style.ts");
const hostStore = await import("../client/host-resources-store.ts");

const OWN_STYLE_KEY = "paseo.cross-host-orchestrator.mobile-resource-bar-style.v1";
const LEGACY_RWS_KEY = "paseo.remote-workspaces-sidebar.preferences.v1";
const LEGACY_HOST_RESOURCES_KEY = "paseo.cross-host-orchestrator.host-resources.v1";

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const flush = async (rounds = 6) => {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) { return map.has(String(key)) ? map.get(String(key)) : null; },
    setItem(key, value) { map.set(String(key), String(value)); },
    removeItem(key) { map.delete(String(key)); },
    clear() { map.clear(); },
    key(index) { return [...map.keys()][index] ?? null; },
    get length() { return map.size; },
    dump() { return Object.fromEntries(map); },
  };
}

function installLocalStorage(storage) {
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
}
function removeLocalStorage() {
  try { delete globalThis.localStorage; } catch { /* ignore */ }
}

function resetDeviceRuntimes() {
  mobileStyle.resetMobileResourceBarStyleRuntime();
  hostStore.resetSharedHostResourcesRuntime();
  syncModule.resetSharedResourceBarDevicePreferencesSync?.();
}

/** Faithful optimistic-lock device settings host used by pure R253 tests. */
function createFakeDeviceHost({ initial = {}, schema = null } = {}) {
  let stored = clone(initial);
  let revision = 1;
  const listeners = new Set();
  const saveCalls = [];
  const pendingSaves = [];
  let holdSaves = false;
  const snapshot = () => ({
    status: "ready",
    values: clone(stored),
    revision: String(revision),
    saving: false,
    saveError: null,
    save: (values, expectedRevision) => save(values, expectedRevision),
    reload: async () => {},
    reset: async () => true,
  });
  const emit = () => {
    const snap = snapshot();
    for (const listener of [...listeners]) listener(snap);
  };
  function commit(entry) {
    if (String(entry.expected) !== String(revision)) {
      entry.attempt.result = false;
      return false;
    }
    const parsed = schema ? schema.parse(entry.values) : entry.values;
    entry.attempt.result = true;
    stored = clone(parsed);
    revision += 1;
    emit();
    return true;
  }
  function save(values, expectedRevision) {
    const entry = { values: clone(values), expected: String(expectedRevision), attempt: { values: clone(values), expected: String(expectedRevision), result: null } };
    saveCalls.push(entry.attempt);
    if (holdSaves) {
      return new Promise((resolve) => { pendingSaves.push({ ...entry, resolve }); });
    }
    return Promise.resolve(commit(entry));
  }
  return {
    snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    saveCalls,
    pendingSaves,
    getValues: () => clone(stored),
    getRevision: () => String(revision),
    setHoldSaves(value) { holdSaves = Boolean(value); },
    releaseNextSave() {
      const entry = pendingSaves.shift();
      if (!entry) return false;
      const result = commit(entry);
      entry.resolve(result);
      return true;
    },
    releaseNextSaveWithResult(result) {
      const entry = pendingSaves.shift();
      if (!entry) return false;
      entry.attempt.result = Boolean(result);
      entry.resolve(Boolean(result));
      return true;
    },
    externalWrite(nextValues) {
      stored = clone(nextValues);
      revision += 1;
      emit();
    },
  };
}

function createSyncHarness(host, options = {}) {
  const mod = need(syncModule, "client/device-preferences-sync.ts");
  const sync = mod.createResourceBarDevicePreferencesSync({ bindMobileStyleSetter: true, ...options });
  if (host) {
    host.subscribe((snapshot) => sync.syncFromSettingsState(snapshot));
    sync.syncFromSettingsState(host.snapshot());
  }
  return sync;
}

// ---------------------------------------------------------------------------------------------
// Shared device preferences contract
// ---------------------------------------------------------------------------------------------

test("R253-01 shared device settings contract defines optional device-scoped style and interval fields", () => {
  const m = need(deviceContract, "shared/device-preferences.ts");
  assert.equal(m.HOST_RESOURCES_DEVICE_PREFERENCES_ID, "host-resources-device");
  assert.equal(m.hostResourcesDevicePreferences.id, "host-resources-device");
  assert.equal(m.hostResourcesDevicePreferences.scope, "device");
  assert.equal(m.hostResourcesDevicePreferences.version, 1);
  const schema = m.hostResourcesDevicePreferencesSchema;
  assert.deepEqual(schema.parse({}), {});
  const empty = schema.parse({});
  assert.equal(empty.style, undefined);
  assert.equal(empty.intervalSec, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(empty, "style"), false, "absent style must stay absent, not defaulted to bars");
  assert.equal(Object.prototype.hasOwnProperty.call(empty, "intervalSec"), false);
  assert.deepEqual(schema.parse({ style: "rings" }), { style: "rings" });
  assert.deepEqual(schema.parse({ style: "bars" }), { style: "bars" });
  assert.deepEqual([...m.RESOURCE_BAR_DEVICE_INTERVALS], [5, 10, 15, 30]);
  assert.deepEqual([...hostStore.HOST_RESOURCES_INTERVALS], [5, 10, 15, 30]);
  assert.deepEqual(m.RESOURCE_BAR_DEVICE_INTERVALS, hostStore.HOST_RESOURCES_INTERVALS, "runtime/UI/device schema share the single authoritative interval enum");
  for (const interval of [5, 10, 15, 30]) {
    assert.deepEqual(schema.parse({ intervalSec: interval }), { intervalSec: interval });
  }
  for (const bad of ["neon", "RINGS", "", null, 1, true]) {
    assert.equal(schema.safeParse({ style: bad }).success, false, `style ${JSON.stringify(bad)} must be rejected`);
  }
  for (const bad of [3, 99, 0, 7, "10", null, "3", 3.5, 999]) {
    assert.equal(schema.safeParse({ intervalSec: bad }).success, false, `intervalSec ${JSON.stringify(bad)} must be rejected`);
  }
  assert.equal(m.DEFAULT_RESOURCE_BAR_DEVICE_STYLE, "bars");
  assert.equal(m.DEFAULT_RESOURCE_BAR_DEVICE_INTERVAL_SEC, 10);
  assert.deepEqual(m.DEFAULT_HOST_RESOURCES_DEVICE_PREFERENCES, {});
  assert.equal(hostStore.sanitizeHostResourcesPreferences({ intervalSec: 3 }).intervalSec, 10, "runtime rejects removed 3s option");
  assert.equal(hostStore.sanitizeHostResourcesPreferences({ intervalSec: 15 }).intervalSec, 15, "runtime keeps canonical 15s option");
});

test("R253-02 applyResourceBarDevicePreferencePatch merges only safe fields and never injects defaults", () => {
  const m = need(deviceContract, "shared/device-preferences.ts");
  assert.deepEqual(m.applyResourceBarDevicePreferencePatch({}, {}), {});
  assert.deepEqual(m.applyResourceBarDevicePreferencePatch(undefined, { style: "rings" }), { style: "rings" });
  assert.deepEqual(m.applyResourceBarDevicePreferencePatch({ style: "rings" }, { intervalSec: 5 }), { style: "rings", intervalSec: 5 });
  assert.deepEqual(m.applyResourceBarDevicePreferencePatch({ style: "rings", intervalSec: 5 }, { style: "bars" }), { style: "bars", intervalSec: 5 });
  assert.deepEqual(m.applyResourceBarDevicePreferencePatch({ style: "rings" }, { style: undefined }), { style: "rings" }, "undefined patch field must not erase an explicit choice");
  assert.deepEqual(m.applyResourceBarDevicePreferencePatch({ style: "rings" }, { style: "neon" }), { style: "rings" });
  assert.deepEqual(m.applyResourceBarDevicePreferencePatch({ style: "rings" }, { intervalSec: 15 }), { style: "rings", intervalSec: 15 });
  assert.deepEqual(m.applyResourceBarDevicePreferencePatch({ style: "rings", intervalSec: 15 }, { intervalSec: 3 }), { style: "rings", intervalSec: 15 }, "removed 3s value must not overwrite canonical 15s");
  assert.deepEqual(m.applyResourceBarDevicePreferencePatch({ style: "rings", intervalSec: 15 }, { intervalSec: 99 }), { style: "rings", intervalSec: 15 });
  assert.deepEqual(m.applyResourceBarDevicePreferencePatch({ style: "rings" }, null), { style: "rings" });
  assert.deepEqual(m.applyResourceBarDevicePreferencePatch({ style: "rings" }, []), { style: "rings" });
  assert.deepEqual(m.applyResourceBarDevicePreferencePatch("corrupt", { intervalSec: 30, extra: "ignored" }), { intervalSec: 30 });
  assert.deepEqual(m.sanitizeResourceBarDevicePreferences({ style: "rings", intervalSec: 30, unknown: true }), { style: "rings", intervalSec: 30 });
  assert.deepEqual(m.sanitizeResourceBarDevicePreferences({ style: "bogus", intervalSec: 15 }), { intervalSec: 15 });
  assert.deepEqual(m.sanitizeResourceBarDevicePreferences({ style: "rings", intervalSec: 3 }), { style: "rings" });
  assert.equal(m.sanitizeResourceBarDeviceStyle("rings"), "rings");
  assert.equal(m.sanitizeResourceBarDeviceStyle("bars"), "bars");
  assert.equal(m.sanitizeResourceBarDeviceStyle("other"), undefined);
  assert.equal(m.sanitizeResourceBarDeviceIntervalSec(15), 15);
  assert.equal(m.sanitizeResourceBarDeviceIntervalSec(30), 30);
  assert.equal(m.sanitizeResourceBarDeviceIntervalSec(3), undefined);
  assert.equal(m.sanitizeResourceBarDeviceIntervalSec(99), undefined);
  assert.equal(m.sanitizeResourceBarDeviceIntervalSec("10"), undefined);
});

// ---------------------------------------------------------------------------------------------
// Core regression, explicit choice authority, migration
// ---------------------------------------------------------------------------------------------

test("R253-03 native phone without localStorage keeps rings after runtime reset and device rehydration", async () => {
  const contract = need(deviceContract, "shared/device-preferences.ts");
  const syncMod = need(syncModule, "client/device-preferences-sync.ts");
  removeLocalStorage();
  resetDeviceRuntimes();
  const host = createFakeDeviceHost({ schema: contract.hostResourcesDevicePreferencesSchema });
  const sync = createSyncHarness(host);
  try {
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "bars");
    assert.equal(mobileStyle.setMobileResourceBarStyle("rings"), "rings");
    await sync.whenIdle();
    assert.deepEqual(host.getValues(), { style: "rings" });
    assert.equal(host.saveCalls.length, 1);
    assert.deepEqual(host.saveCalls[0].values, { style: "rings" });
    assert.equal(host.saveCalls[0].expected, "1");
    // Simulated kill/restart: wipe every in-memory runtime; only the persisted device document remains.
    resetDeviceRuntimes();
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "bars", "fresh process memory starts at bars");
    const restartedHost = createFakeDeviceHost({ initial: host.getValues(), schema: contract.hostResourcesDevicePreferencesSchema });
    // Keep the fake host's persisted revision/revision sequence realistic for the restarted process.
    const restartedSync = syncMod.createResourceBarDevicePreferencesSync({ bindMobileStyleSetter: true });
    restartedHost.subscribe((snapshot) => restartedSync.syncFromSettingsState(snapshot));
    restartedHost.setHoldSaves(true);
    // Simulate a host whose persisted document already carries the saved rings value at revision 1.
    const ready = restartedHost.snapshot();
    ready.values = { style: "rings" };
    restartedSync.syncFromSettingsState(ready);
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings", "device snapshot must rehydrate rings after restart");
    assert.equal(restartedSync.getSnapshot().optimistic.style, "rings");
    assert.equal(restartedHost.saveCalls.length, 0, "rehydration is read-only");
    restartedSync.dispose();
    sync.dispose();
  } finally {
    sync.dispose();
    removeLocalStorage();
    resetDeviceRuntimes();
  }
});

test("R253-04 explicit device bars beats legacy localStorage rings across restart hydration", async () => {
  const contract = need(deviceContract, "shared/device-preferences.ts");
  resetDeviceRuntimes();
  installLocalStorage(makeStorage({ [OWN_STYLE_KEY]: JSON.stringify({ mobileResourceBarStyle: "rings" }), [LEGACY_RWS_KEY]: JSON.stringify({ mobileResourceBarStyle: "rings" }) }));
  try {
    // Fresh process would read legacy localStorage and show rings until the device snapshot arrives.
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings");
    const host = createFakeDeviceHost({ initial: { style: "bars" }, schema: contract.hostResourcesDevicePreferencesSchema });
    const sync = createSyncHarness(host);
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "bars", "explicit device bars must override old localStorage rings");
    assert.equal(host.saveCalls.length, 0, "an explicit device choice must never be overwritten from localStorage");
    await sync.whenIdle();
    assert.equal(host.saveCalls.length, 0);
    // Restart again: wipe runtime, reload legacy localStorage rings, re-mount device snapshot bars.
    sync.dispose();
    resetDeviceRuntimes();
    installLocalStorage(makeStorage({ [OWN_STYLE_KEY]: JSON.stringify({ mobileResourceBarStyle: "rings" }), [LEGACY_RWS_KEY]: JSON.stringify({ mobileResourceBarStyle: "rings" }) }));
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings");
    const restartedSync = createSyncHarness(host);
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "bars");
    assert.equal(host.saveCalls.length, 0);
    restartedSync.dispose();
  } finally {
    removeLocalStorage();
    resetDeviceRuntimes();
  }
});

test("R253-05 first-run migration reads old localStorage once and only migrates rings or explicit own bars", async () => {
  const contract = need(deviceContract, "shared/device-preferences.ts");
  const syncMod = need(syncModule, "client/device-preferences-sync.ts");

  // (a) CHO own rings -> migrate to device settings.
  resetDeviceRuntimes();
  installLocalStorage(makeStorage({ [OWN_STYLE_KEY]: JSON.stringify({ mobileResourceBarStyle: "rings" }) }));
  let host = createFakeDeviceHost({ schema: contract.hostResourcesDevicePreferencesSchema });
  let sync = createSyncHarness(host);
  await sync.whenIdle();
  assert.deepEqual(host.getValues(), { style: "rings" });
  assert.equal(host.saveCalls.length, 1);
  assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings");
  assert.equal(sync.getSnapshot().queueLength, 0);
  // Feeding another ready snapshot (same or new revision) never repeats migration writes.
  const secondReady = host.snapshot();
  sync.syncFromSettingsState(secondReady);
  await sync.whenIdle();
  assert.equal(host.saveCalls.length, 1);
  sync.dispose();

  // (b) CHO own bars explicitly present -> migrate bars.
  resetDeviceRuntimes();
  installLocalStorage(makeStorage({ [OWN_STYLE_KEY]: JSON.stringify({ mobileResourceBarStyle: "bars" }) }));
  host = createFakeDeviceHost({ schema: contract.hostResourcesDevicePreferencesSchema });
  sync = createSyncHarness(host);
  await sync.whenIdle();
  assert.deepEqual(host.getValues(), { style: "bars" });
  assert.equal(host.saveCalls.length, 1);
  sync.dispose();

  // (c) legacy RWS read-only key rings -> migrate rings without writing RWS key.
  resetDeviceRuntimes();
  const legacyStorage = makeStorage({ [LEGACY_RWS_KEY]: JSON.stringify({ mobileResourceBarStyle: "rings" }) });
  installLocalStorage(legacyStorage);
  const beforeLegacy = legacyStorage.getItem(LEGACY_RWS_KEY);
  host = createFakeDeviceHost({ schema: contract.hostResourcesDevicePreferencesSchema });
  sync = createSyncHarness(host);
  await sync.whenIdle();
  assert.deepEqual(host.getValues(), { style: "rings" });
  assert.equal(host.saveCalls.length, 1);
  assert.equal(legacyStorage.getItem(LEGACY_RWS_KEY), beforeLegacy, "legacy RWS key stays read-only");
  sync.dispose();

  // (d) legacy RWS only bars -> NOT migrated (no explicit CHO choice).
  resetDeviceRuntimes();
  installLocalStorage(makeStorage({ [LEGACY_RWS_KEY]: JSON.stringify({ mobileResourceBarStyle: "bars" }) }));
  host = createFakeDeviceHost({ schema: contract.hostResourcesDevicePreferencesSchema });
  sync = createSyncHarness(host);
  await sync.whenIdle();
  assert.deepEqual(host.getValues(), {});
  assert.equal(host.saveCalls.length, 0);
  assert.equal(mobileStyle.getMobileResourceBarStyle(), "bars");
  sync.dispose();

  removeLocalStorage();
  resetDeviceRuntimes();
});

test("R253-06 intervalSec migrates once from old hostResourcesWebStorage and device value is authoritative across restart", async () => {
  const contract = need(deviceContract, "shared/device-preferences.ts");
  resetDeviceRuntimes();
  removeLocalStorage();
  resetDeviceRuntimes();
  installLocalStorage(makeStorage({ [LEGACY_HOST_RESOURCES_KEY]: JSON.stringify({ collapsed: false, intervalSec: 15 }) }));
  let host = createFakeDeviceHost({ schema: contract.hostResourcesDevicePreferencesSchema });
  let sync = createSyncHarness(host);
  await sync.whenIdle();
  assert.deepEqual(host.getValues(), { intervalSec: 15 }, "canonical 15s option migrates from old hostResourcesWebStorage");
  assert.equal(host.saveCalls.length, 1);
  assert.equal(hostStore.getSharedHostResourcesRuntime().getState().intervalSec, 15);
  sync.dispose();

  // Explicit device interval 15 wins over a conflicting old localStorage 30; no migration write.
  resetDeviceRuntimes();
  installLocalStorage(makeStorage({ [LEGACY_HOST_RESOURCES_KEY]: JSON.stringify({ collapsed: false, intervalSec: 30 }) }));
  host = createFakeDeviceHost({ initial: { intervalSec: 15 }, schema: contract.hostResourcesDevicePreferencesSchema });
  sync = createSyncHarness(host);
  assert.equal(hostStore.getSharedHostResourcesRuntime().getState().intervalSec, 15);
  assert.equal(host.saveCalls.length, 0);
  await sync.whenIdle();
  assert.equal(host.saveCalls.length, 0);
  sync.dispose();

  // Simulated restart: runtime memory gone, old storage now has 30, device still explicit 15 -> 15.
  resetDeviceRuntimes();
  installLocalStorage(makeStorage({ [LEGACY_HOST_RESOURCES_KEY]: JSON.stringify({ collapsed: true, intervalSec: 30 }) }));
  const restartedSync = createSyncHarness(host);
  assert.equal(hostStore.getSharedHostResourcesRuntime().getState().intervalSec, 15);
  // Device settings render-time reapplication/idempotency also keeps 15.
  restartedSync.syncFromSettingsState(host.snapshot());
  assert.equal(hostStore.getSharedHostResourcesRuntime().getState().intervalSec, 15);
  restartedSync.dispose();
  removeLocalStorage();
  resetDeviceRuntimes();
});

// ---------------------------------------------------------------------------------------------
// Serial queue, rapid changes, revision conflicts
// ---------------------------------------------------------------------------------------------

test("R253-07 rapid style switches bars/rings are written serially in order without losing the final choice", async () => {
  const contract = need(deviceContract, "shared/device-preferences.ts");
  resetDeviceRuntimes();
  removeLocalStorage();
  const host = createFakeDeviceHost({ schema: contract.hostResourcesDevicePreferencesSchema });
  const sync = createSyncHarness(host);
  try {
    host.setHoldSaves(true);
    assert.equal(mobileStyle.setMobileResourceBarStyle("rings"), "rings");
    assert.equal(mobileStyle.setMobileResourceBarStyle("bars"), "bars");
    assert.equal(mobileStyle.setMobileResourceBarStyle("rings"), "rings");
    await flush();
    assert.equal(host.saveCalls.length, 1, "only one save may be in flight at a time");
    assert.deepEqual(host.saveCalls[0].values, { style: "rings" });
    assert.equal(host.pendingSaves.length, 1);
    host.releaseNextSave();
    await flush();
    assert.equal(host.saveCalls.length, 2);
    assert.deepEqual(host.saveCalls[1].values, { style: "bars" });
    assert.equal(host.saveCalls[1].expected, "2");
    host.releaseNextSave();
    await flush();
    assert.equal(host.saveCalls.length, 3);
    assert.deepEqual(host.saveCalls[2].values, { style: "rings" });
    assert.equal(host.saveCalls[2].expected, "3");
    host.releaseNextSave();
    await sync.whenIdle();
    assert.equal(host.saveCalls.length, 3);
    assert.deepEqual(host.getValues(), { style: "rings" });
    assert.equal(host.getRevision(), "4");
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings");
    assert.equal(sync.getSnapshot().queueLength, 0);
  } finally {
    sync.dispose();
    resetDeviceRuntimes();
  }
});

test("R253-08 same-frame style and intervalSec changes are serialized and merged without lost writes", async () => {
  const contract = need(deviceContract, "shared/device-preferences.ts");
  resetDeviceRuntimes();
  removeLocalStorage();
  const host = createFakeDeviceHost({ schema: contract.hostResourcesDevicePreferencesSchema });
  const sync = createSyncHarness(host);
  try {
    mobileStyle.setMobileResourceBarStyle("rings");
    sync.notifyHostResourcesIntervalSecChange(15);
    await sync.whenIdle();
    assert.equal(host.saveCalls.length, 2);
    assert.deepEqual(host.saveCalls[0].values, { style: "rings" });
    assert.equal(host.saveCalls[0].expected, "1");
    assert.deepEqual(host.saveCalls[1].values, { style: "rings", intervalSec: 15 });
    assert.equal(host.saveCalls[1].expected, "2");
    assert.deepEqual(host.getValues(), { style: "rings", intervalSec: 15 });
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings");
    assert.equal(hostStore.getSharedHostResourcesRuntime().getState().intervalSec, 15);
    // Removed/invalid interval values are rejected by both the coordinator and the shared runtime.
    const callsBefore = host.saveCalls.length;
    sync.notifyHostResourcesIntervalSecChange(3);
    sync.notifyHostResourcesIntervalSecChange(99);
    hostStore.getSharedHostResourcesRuntime().setIntervalSec(3);
    hostStore.getSharedHostResourcesRuntime().setIntervalSec(99);
    await sync.whenIdle();
    assert.equal(host.saveCalls.length, callsBefore);
    assert.equal(hostStore.getSharedHostResourcesRuntime().getState().intervalSec, 15);
    assert.deepEqual(host.getValues(), { style: "rings", intervalSec: 15 });
  } finally {
    sync.dispose();
    resetDeviceRuntimes();
  }
});

test("R253-09 revision conflict replays unflushed changes on the advanced document and retries once", async () => {
  const contract = need(deviceContract, "shared/device-preferences.ts");
  resetDeviceRuntimes();
  removeLocalStorage();
  const host = createFakeDeviceHost({ schema: contract.hostResourcesDevicePreferencesSchema });
  const sync = createSyncHarness(host);
  try {
    host.setHoldSaves(true);
    mobileStyle.setMobileResourceBarStyle("rings");
    await flush();
    assert.equal(host.saveCalls.length, 1);
    assert.deepEqual(host.saveCalls[0].values, { style: "rings" });
    assert.equal(host.saveCalls[0].expected, "1");
    // Another writer advances revision to 2 with a different field before our save commits.
    host.externalWrite({ intervalSec: 30 });
    await flush();
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings", "pending local choice must not be reverted by a newer external snapshot");
    // The in-flight save was against stale revision 1 -> false; coordinator replays on revision 2.
    assert.equal(host.releaseNextSave(), true);
    await flush();
    assert.equal(host.saveCalls.length, 2, "exactly one replay after the conflict");
    assert.deepEqual(host.saveCalls[1].values, { style: "rings", intervalSec: 30 });
    assert.equal(host.saveCalls[1].expected, "2");
    host.releaseNextSave();
    await sync.whenIdle();
    assert.deepEqual(host.getValues(), { style: "rings", intervalSec: 30 });
    assert.equal(host.getRevision(), "3");
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings");
    assert.equal(hostStore.getSharedHostResourcesRuntime().getState().intervalSec, 30);
    assert.equal(host.saveCalls.length, 2);
  } finally {
    sync.dispose();
    resetDeviceRuntimes();
  }
});

test("R253-10 repeated revision conflict is bounded to one retry and never loops forever", async () => {
  const contract = need(deviceContract, "shared/device-preferences.ts");
  resetDeviceRuntimes();
  removeLocalStorage();
  const host = createFakeDeviceHost({ schema: contract.hostResourcesDevicePreferencesSchema });
  const sync = createSyncHarness(host);
  try {
    host.setHoldSaves(true);
    mobileStyle.setMobileResourceBarStyle("rings");
    await flush();
    host.externalWrite({ intervalSec: 10 });
    await flush();
    host.releaseNextSave();
    await flush();
    assert.equal(host.saveCalls.length, 2, "first conflict consumes the single replay allowance");
    assert.deepEqual(host.saveCalls[1].values, { style: "rings", intervalSec: 10 });
    assert.equal(host.saveCalls[1].expected, "2");
    // Second conflict on the retried write: must drop the patch, not retry again.
    host.externalWrite({ intervalSec: 30 });
    await flush();
    assert.equal(host.releaseNextSave(), true);
    await sync.whenIdle();
    await flush();
    assert.equal(host.saveCalls.length, 2, "no second retry after the replay also conflicts");
    assert.equal(host.pendingSaves.length, 0);
    assert.equal(sync.getSnapshot().queueLength, 0);
    assert.deepEqual(host.getValues(), { intervalSec: 30 });
    assert.equal(hostStore.getSharedHostResourcesRuntime().getState().intervalSec, 30);
  } finally {
    sync.dispose();
    resetDeviceRuntimes();
  }
});

// ---------------------------------------------------------------------------------------------
// Realtime bidirectional sync, fallback, dispose
// ---------------------------------------------------------------------------------------------

test("R253-11 realtime bidirectional sync keeps style and interval runtimes aligned while protecting pending local writes", async () => {
  const contract = need(deviceContract, "shared/device-preferences.ts");
  resetDeviceRuntimes();
  removeLocalStorage();
  const host = createFakeDeviceHost({ schema: contract.hostResourcesDevicePreferencesSchema });
  const sync = createSyncHarness(host);
  try {
    const styleSeen = [];
    const intervalSeen = [];
    const runtime = hostStore.getSharedHostResourcesRuntime();
    const unsubscribeStyle = mobileStyle.subscribeMobileResourceBarStyle(() => styleSeen.push(mobileStyle.getMobileResourceBarStyle()));
    const unsubscribeRuntime = runtime.subscribe(() => intervalSeen.push(runtime.getState().intervalSec));
    try {
      // Multiple surfaces (settings page / PC popover / mobile drawer) share the same runtime.
      mobileStyle.setMobileResourceBarStyle("rings");
      await sync.whenIdle();
      assert.deepEqual(styleSeen, ["rings"]);
      assert.deepEqual(host.getValues(), { style: "rings" });
      // External device document change flows back to every subscribed surface.
      host.externalWrite({ style: "bars", intervalSec: 15 });
      await flush();
      assert.equal(mobileStyle.getMobileResourceBarStyle(), "bars");
      assert.equal(runtime.getState().intervalSec, 15);
      assert.ok(styleSeen.includes("bars"));
      assert.ok(intervalSeen.includes(15));

      // A pending local choice survives both stale same-revision snapshots and a new external revision.
      host.setHoldSaves(true);
      mobileStyle.setMobileResourceBarStyle("rings");
      await flush();
      host.saveCalls.at(-1); // in-flight against current revision
      const staleSnapshot = host.snapshot();
      staleSnapshot.values = { style: "bars", intervalSec: 15 };
      sync.syncFromSettingsState(staleSnapshot);
      assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings", "stale same-revision snapshot must not revert pending rings");
      host.externalWrite({ style: "bars", intervalSec: 15 });
      await flush();
      assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings", "newer external snapshot also merges pending local rings over host bars");
      host.releaseNextSave();
      await flush();
      // Conflict replay on the advanced document persists rings + external interval 15.
      host.releaseNextSave();
      await sync.whenIdle();
      assert.deepEqual(host.getValues(), { style: "rings", intervalSec: 15 });
      assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings");
      assert.equal(runtime.getState().intervalSec, 15);
    } finally {
      unsubscribeStyle();
      unsubscribeRuntime();
    }
  } finally {
    sync.dispose();
    resetDeviceRuntimes();
  }
});

test("R253-12 without a useSettings context the memory and localStorage fallback still works and invalid state never throws", async () => {
  const syncMod = need(syncModule, "client/device-preferences-sync.ts");
  resetDeviceRuntimes();
  const storage = makeStorage();
  installLocalStorage(storage);
  const sync = syncMod.createResourceBarDevicePreferencesSync({ bindMobileStyleSetter: true });
  try {
    sync.markSettingsUnavailable();
    assert.equal(mobileStyle.setMobileResourceBarStyle("rings"), "rings");
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings");
    assert.deepEqual(JSON.parse(storage.getItem(OWN_STYLE_KEY)), { mobileResourceBarStyle: "rings" });
    await sync.whenIdle(); // no save API: must resolve rather than hang or crash
    assert.equal(sync.getSnapshot().queueLength, 1, "unsaved fallback patch waits for a ready host");
    assert.doesNotThrow(() => sync.syncFromSettingsState({ status: "invalid", error: "corrupt", revision: "1" }));
    assert.doesNotThrow(() => sync.syncFromSettingsState({ status: "loading" }));
    assert.doesNotThrow(() => sync.syncFromSettingsState({ status: "error", error: "unavailable" }));
    assert.doesNotThrow(() => sync.syncFromSettingsState(null));
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "rings");
    // Device loading/unavailable never blocks local switching back.
    assert.equal(mobileStyle.setMobileResourceBarStyle("bars"), "bars");
    assert.deepEqual(JSON.parse(storage.getItem(OWN_STYLE_KEY)), { mobileResourceBarStyle: "bars" });
  } finally {
    sync.dispose();
    removeLocalStorage();
    resetDeviceRuntimes();
  }
});

test("R253-13 dispose unbinds the style persistence bridge, clears pending work and silences late saves", async () => {
  const contract = need(deviceContract, "shared/device-preferences.ts");
  resetDeviceRuntimes();
  removeLocalStorage();
  const host = createFakeDeviceHost({ schema: contract.hostResourcesDevicePreferencesSchema });
  const sync = createSyncHarness(host);
  try {
    host.setHoldSaves(true);
    mobileStyle.setMobileResourceBarStyle("rings");
    await flush();
    assert.equal(host.pendingSaves.length, 1);
    sync.dispose();
    assert.equal(sync.getSnapshot().queueLength, 0);
    assert.equal(host.releaseNextSave(), true);
    await flush();
    // After dispose user switches still update memory/localStorage fallback but no new device writes.
    mobileStyle.setMobileResourceBarStyle("bars");
    await flush();
    assert.equal(host.saveCalls.length, 1, "disposed bridge must not enqueue new device saves");
    assert.equal(mobileStyle.getMobileResourceBarStyle(), "bars");
    assert.equal(sync.getSnapshot().queueLength, 0);
    await sync.whenIdle();
  } finally {
    sync.dispose();
    removeLocalStorage();
    resetDeviceRuntimes();
  }
});

// ---------------------------------------------------------------------------------------------
// Wiring, mocks, docs
// ---------------------------------------------------------------------------------------------

test("R253-14 wiring mounts device preference sync on settings page, PC and mobile bars and mocks model device settings", () => {
  const syncMod = need(syncModule, "client/device-preferences-sync.ts");
  assert.equal(typeof syncMod.createResourceBarDevicePreferencesSync, "function");
  assert.equal(typeof syncMod.getSharedResourceBarDevicePreferencesSync, "function");
  const settingsSource = readFileSync(join(root, "client", "settings.tsx"), "utf8");
  assert.match(settingsSource, /useResourceBarDevicePreferencesSync/);
  const hostResourcesSource = readFileSync(join(root, "client", "host-resources.tsx"), "utf8");
  assert.match(hostResourcesSource, /useResourceBarDevicePreferencesSync/);
  const hostResourcesFunction = hostResourcesSource.slice(hostResourcesSource.indexOf("export function HostResourcesSidebarItem"));
  assert.match(hostResourcesFunction.slice(0, 600), /useResourceBarDevicePreferencesSync/);
  const mobileSlotFunction = hostResourcesSource.slice(hostResourcesSource.indexOf("export function MobileHostResourceBarSlot"));
  assert.match(mobileSlotFunction.slice(0, 800), /useResourceBarDevicePreferencesSync/);
  const useHostResourcesSource = readFileSync(join(root, "client", "use-host-resources.ts"), "utf8");
  assert.match(useHostResourcesSource, /notifyHostResourcesIntervalSecChange/);
  const hookSource = readFileSync(join(root, "client", "use-resource-bar-device-preferences.ts"), "utf8");
  assert.match(hookSource, /hostResourcesDevicePreferences/);
  assert.match(hookSource, /useSettings/);
  assert.match(hookSource, /catch/);
  const clientMock = readFileSync(join(root, "scripts", "ui-structure", "client-mock.tsx"), "utf8");
  assert.match(clientMock, /host-resources-device|def\?\.scope === "device"|def\.scope === "device"/);
  assert.match(clientMock, /expectedRevision|revision/);
  const browserHost = readFileSync(join(root, "tests", "ui-browser", "browser-host.jsx"), "utf8");
  assert.match(browserHost, /settingsStores\.get\(def\.id\)/);
});

test("R253-16 persistence handler lives on the shared symbol runtime across hot-reloaded module instances", async () => {
  resetDeviceRuntimes();
  removeLocalStorage();
  try {
    const modA = await import("../client/mobile-resource-bar-style.ts?hot-bundle=a");
    const modB = await import("../client/mobile-resource-bar-style.ts?hot-bundle=b");
    assert.notEqual(modA, modB, "two separately evaluated bundles must be simulated");
    modA.resetMobileResourceBarStyleRuntime();
    const calls = [];
    const handlerA = (style) => calls.push(["A", style]);
    const handlerB = (style) => calls.push(["B", style]);
    modA.setMobileResourceBarStylePersistenceHandler(handlerA);
    // Bundle B never registered a handler in its own module scope; it must find A's handler on the
    // global symbol runtime that Paseo hot reload preserves across client bundles.
    modB.setMobileResourceBarStyle("rings");
    assert.deepEqual(calls, [["A", "rings"]], "new bundle must invoke the persistence handler stored on the shared runtime");
    modB.setMobileResourceBarStylePersistenceHandler(handlerB);
    modA.setMobileResourceBarStyle("bars");
    assert.deepEqual(calls, [["A", "rings"], ["B", "bars"]], "latest handler on the shared runtime is visible to both bundles");
    const runtime = globalThis[modA.MOBILE_RESOURCE_BAR_STYLE_RUNTIME_KEY];
    assert.equal(runtime.persistenceHandler, handlerB);
    modA.setMobileResourceBarStylePersistenceHandler(null);
    modB.setMobileResourceBarStyle("rings");
    assert.deepEqual(calls, [["A", "rings"], ["B", "bars"]], "detaching clears the handler for every bundle");
    modB.setMobileResourceBarStylePersistenceHandler(handlerB);
    modA.resetMobileResourceBarStyleRuntime();
    assert.equal(runtime.persistenceHandler, null, "reset clears the handler field on the old shared runtime object");
    assert.equal(globalThis[modA.MOBILE_RESOURCE_BAR_STYLE_RUNTIME_KEY], undefined);
    modB.setMobileResourceBarStyle("bars");
    assert.equal(calls.length, 2, "a fresh runtime after reset has no stale persistence handler");
  } finally {
    removeLocalStorage();
    resetDeviceRuntimes();
  }
});

test("R253-15 R252 and R253 are both recorded under the single Unreleased section while version stays 0.14.3", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const devVersion = pkg.version === "0.14.3";
  const versionParts = /^(\d+)\.(\d+)\.(\d+)$/.exec(pkg.version)?.slice(1).map(Number);
  const promotedVersion = Boolean(versionParts && (versionParts[0] > 0 || versionParts[1] > 14 || (versionParts[1] === 14 && versionParts[2] >= 4)));
  assert.ok(devVersion || promotedVersion, `package.json.version must be development 0.14.3 or promoted >= 0.14.4, got ${pkg.version}`);
  const requirements = readFileSync(join(root, "REQUIREMENTS.md"), "utf8").replace(/\r\n/g, "\n");
  assert.match(requirements, /^### REQ-39：/m);
  assert.ok(requirements.includes("R253-15 R252 and R253 are both recorded under the single Unreleased section"), "REQ-39 must bind the R253 suite");
  const reqBlock = requirements.slice(requirements.indexOf("### REQ-39："), requirements.indexOf("## 非目标与显式取舍"));
  assert.match(reqBlock, /设置页|抽屉|点击|弹层|界面|面板/, "REQ-39 must keep explicit user-visible UI acceptance wording instead of bypassing the UI heuristic");
  assert.ok(reqBlock.includes("z.literal(15)") && reqBlock.includes("[5,10,15,30]"), "REQ-39 documents canonical [5,10,15,30]");
  assert.equal(reqBlock.includes("z.literal(3)"), false, "REQ-39 must not document removed 3s schema");
  const realBrowserTitle = "R253 real Edge mobile drawer: rings and 15s interval persist through device settings after clearing runtime memory and localStorage";
  assert.ok(reqBlock.includes("`tests/ui-browser/verify-ui.mjs` :: `" + realBrowserTitle + "`"), "REQ-39 must bind the real browser click/remount persistence test");
  const verifyUiSource = readFileSync(join(root, "tests", "ui-browser", "verify-ui.mjs"), "utf8");
  assert.ok(verifyUiSource.includes(`test('${realBrowserTitle}'`), "bound real browser test must exist in verify-ui.mjs");
  assert.ok(verifyUiSource.includes("window.localStorage.clear()"), "real browser test clears localStorage before remount");
  const pureBindings = reqBlock.split("\n").filter((line) => line.startsWith("  - `tests/r253-resource-bar-device-persistence.test.mjs` :: "));
  assert.equal(pureBindings.length, 16, "REQ-39 binds all 16 R253 pure logic/contract tests");
  assert.equal(reqBlock.split("\n").filter((line) => line.startsWith("  - `tests/")).length, 17, "REQ-39 binds 1 real browser + 16 pure tests");
  assert.ok(reqBlock.includes("R253-16 persistence handler lives on the shared symbol runtime across hot-reloaded module instances"), "REQ-39 binds the S-04 hot-reload regression");
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8").replace(/\r\n/g, "\n");
  const sectionAfterHeading = (headingPattern) => {
    const heading = headingPattern.exec(changelog);
    if (!heading) return null;
    const rest = changelog.slice(heading.index + heading[0].length);
    const next = /^## /m.exec(rest);
    return rest.slice(0, next ? next.index : rest.length);
  };
  if (devVersion) {
    assert.match(changelog, /^# Changelog\n\n## Unreleased\n/);
    const unreleased = changelog.slice(changelog.indexOf("## Unreleased"), changelog.indexOf("## v0.14.3"));
    assert.ok(unreleased.includes("R252") && unreleased.includes("REQ-38"));
    assert.ok(unreleased.includes("R253") && unreleased.includes("REQ-39"));
    assert.ok(unreleased.includes("z.literal(15)") && unreleased.includes("[5,10,15,30]"));
    assert.equal(unreleased.includes("z.literal(3)"), false);
    assert.equal((changelog.match(/^## Unreleased$/gm) ?? []).length, 1, "single Unreleased heading");
  } else {
    const top = /^# Changelog\n\n## v(\d+\.\d+\.\d+)(?:（[^）]+）)?[ \t]*\n/.exec(changelog);
    assert.ok(top, "promoted CHANGELOG must start with a dated released-version heading");
    assert.equal(top[1], pkg.version, "promoted CHANGELOG top heading version must match package.json");
    assert.equal((changelog.match(/^## v0\.14\.4(?:（[^）]+）)?[ \t]*$/gm) ?? []).length, 1, "single v0.14.4 heading");
    const promoted = sectionAfterHeading(/^## v0\.14\.4(?:（[^）]+）)?[ \t]*$/m);
    assert.ok(promoted !== null, "promoted CHANGELOG must contain a ## v0.14.4 section");
    assert.ok(promoted.includes("R252") && promoted.includes("REQ-38"), "v0.14.4 section must describe R252/REQ-38");
    assert.ok(promoted.includes("R253") && promoted.includes("REQ-39"), "v0.14.4 section must describe R253/REQ-39");
    assert.ok(promoted.includes("z.literal(15)") && promoted.includes("[5,10,15,30]"), "v0.14.4 section keeps canonical interval contract");
    assert.equal(promoted.includes("z.literal(3)"), false, "v0.14.4 section must not reintroduce removed 3s schema");
  }
  const overview = readFileSync(join(root, "OVERVIEW.md"), "utf8").replace(/\r\n/g, "\n");
  assert.ok(overview.includes("R253") && overview.includes("host-resources-device"));
  assert.ok(overview.includes("[5,10,15,30]") && overview.includes("verify-ui.mjs"));
  assert.equal(overview.includes("z.literal(3)"), false);
});
