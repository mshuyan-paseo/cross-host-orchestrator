import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * R164 — per-device mobileResourceBarStyle preference store.
 *
 * CHO owns its storage key, keeps an in-memory live store for native runtimes and
 * useSyncExternalStore subscribers, and reads the legacy RWS key once as a read-only
 * first-run migration fallback (never writes back to RWS).
 */
const loadStyle = () => import("../client/mobile-resource-bar-style.ts");

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(String(key), String(value)); },
    removeItem(key) { map.delete(key); },
    key(index) { return [...map.keys()][index] ?? null; },
    get length() { return map.size; },
    dump() { return Object.fromEntries(map); },
  };
}

test("R164 mobile style preference: defaults to bars, accepts rings, and sanitizes bad or missing values to bars", async () => {
  const mod = await loadStyle();
  assert.equal(mod.DEFAULT_MOBILE_RESOURCE_BAR_STYLE, "bars");
  assert.equal(mod.MOBILE_RESOURCE_BAR_STORAGE_KEY, "paseo.cross-host-orchestrator.mobile-resource-bar-style.v1");
  assert.equal(mod.sanitizeMobileResourceBarStyle("bars"), "bars");
  assert.equal(mod.sanitizeMobileResourceBarStyle("rings"), "rings");
  assert.equal(mod.sanitizeMobileResourceBarStyle({ mobileResourceBarStyle: "rings" }), "rings");
  for (const bad of [undefined, null, "", "neon", "RINGS", 1, 0, true, false, [], {}, { mobileResourceBarStyle: "neon" }, { mobileResourceBarStyle: null }, { values: [] }]) {
    assert.equal(mod.sanitizeMobileResourceBarStyle(bad), "bars", `bad stored value ${JSON.stringify(bad)} falls back to bars`);
  }
  assert.deepEqual(mod.MOBILE_RESOURCE_BAR_STYLE_OPTIONS.map((option) => option.value), ["bars", "rings"]);
  assert.ok(mod.MOBILE_RESOURCE_BAR_STYLE_OPTIONS[0].label.includes("双竖立柱"));
  assert.ok(mod.MOBILE_RESOURCE_BAR_STYLE_OPTIONS[1].label.includes("双同心圆环"));
});

test("R164 mobile style preference: memory store emits only on real changes and works without any storage", async () => {
  const mod = await loadStyle();
  const root = {};
  assert.equal(mod.getMobileResourceBarStyle(root), "bars");
  const seen = [];
  const unsubscribe = mod.subscribeMobileResourceBarStyle(() => { seen.push(mod.getMobileResourceBarStyle(root)); }, root);
  const second = [];
  const unsubscribeSecond = mod.subscribeMobileResourceBarStyle(() => { second.push("notified"); }, root);
  assert.equal(mod.setMobileResourceBarStyle("rings", root), "rings");
  assert.equal(mod.getMobileResourceBarStyle(root), "rings");
  assert.deepEqual(seen, ["rings"]);
  assert.deepEqual(second, ["notified"]);
  mod.setMobileResourceBarStyle("rings", root);
  assert.deepEqual(seen, ["rings"], "idempotent set does not notify");
  // Unknown setter values are sanitized to the safe default bars.
  assert.equal(mod.setMobileResourceBarStyle("neon", root), "bars");
  assert.deepEqual(seen, ["rings", "bars"]);
  unsubscribe();
  unsubscribe();
  mod.setMobileResourceBarStyle("rings", root);
  assert.deepEqual(seen, ["rings", "bars"], "unsubscribe is idempotent");
  assert.deepEqual(second, ["notified", "notified", "notified"], "the other subscriber stays live until its own unsubscribe");
  unsubscribeSecond();
  mod.setMobileResourceBarStyle("bars", root);
  assert.deepEqual(second, ["notified", "notified", "notified"], "second unsubscribe is idempotent too");
  mod.resetMobileResourceBarStyleRuntime(root);
  assert.equal(mod.getMobileResourceBarStyle(root), "bars", "a fresh memory runtime starts at bars");
});

test("R164 mobile style preference: persists rings to CHO's own key and survives a fresh runtime", async () => {
  const mod = await loadStyle();
  const storage = fakeStorage();
  const root1 = { localStorage: storage };
  assert.equal(mod.getMobileResourceBarStyle(root1), "bars");
  mod.setMobileResourceBarStyle("rings", root1);
  const raw = storage.getItem(mod.MOBILE_RESOURCE_BAR_STORAGE_KEY);
  assert.ok(typeof raw === "string" && raw.length > 0);
  assert.equal(JSON.parse(raw).mobileResourceBarStyle, "rings");
  const root2 = { localStorage: storage };
  assert.equal(mod.getMobileResourceBarStyle(root2), "rings");
  mod.setMobileResourceBarStyle("bars", root2);
  assert.equal(JSON.parse(storage.getItem(mod.MOBILE_RESOURCE_BAR_STORAGE_KEY)).mobileResourceBarStyle, "bars");
  assert.equal(mod.getMobileResourceBarStyle({ localStorage: storage }), "bars");
  // Corrupt or unknown stored values always come back as bars.
  for (const bad of ['{"mobileResourceBarStyle":"neon"}', '{"mobileResourceBarStyle":null}', "{}", "", "garbage", "42", "null", '["rings"]']) {
    const store = fakeStorage({ [mod.MOBILE_RESOURCE_BAR_STORAGE_KEY]: bad });
    assert.equal(mod.getMobileResourceBarStyle({ localStorage: store }), "bars", `stored ${bad} must safely fall back to bars`);
  }
  // Accept a plain JSON string or object written by older CHO builds.
  assert.equal(mod.getMobileResourceBarStyle({ localStorage: fakeStorage({ [mod.MOBILE_RESOURCE_BAR_STORAGE_KEY]: '"rings"' }) }), "rings");
  // Storage failures never break the realtime in-memory switch.
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("quota"); } };
  const root3 = { localStorage: broken };
  assert.equal(mod.getMobileResourceBarStyle(root3), "bars");
  mod.setMobileResourceBarStyle("rings", root3);
  assert.equal(mod.getMobileResourceBarStyle(root3), "rings");
});

test("R164 mobile style preference: reads legacy RWS storage once as read-only fallback and never writes back", async () => {
  const mod = await loadStyle();
  const legacyRings = JSON.stringify({ mobileResourceBarStyle: "rings", viewMode: "host", expandedWorkspaceSessions: [] });
  const legacyKey = "paseo.remote-workspaces-sidebar.preferences.v1";
  assert.ok(mod.LEGACY_RWS_MOBILE_RESOURCE_BAR_STORAGE_KEYS.includes(legacyKey));
  const storage = fakeStorage({ [legacyKey]: legacyRings });
  const root = { localStorage: storage };
  assert.equal(mod.getMobileResourceBarStyle(root), "rings", "fresh CHO runtime inherits legacy RWS rings");
  assert.equal(storage.getItem(legacyKey), legacyRings, "legacy RWS document is untouched");
  assert.equal(storage.getItem(mod.MOBILE_RESOURCE_BAR_STORAGE_KEY), null, "read fallback does not write anything");
  // Explicit choice writes CHO's own key only; the legacy document remains byte-identical.
  mod.setMobileResourceBarStyle("bars", root);
  assert.equal(storage.getItem(legacyKey), legacyRings);
  assert.equal(JSON.parse(storage.getItem(mod.MOBILE_RESOURCE_BAR_STORAGE_KEY)).mobileResourceBarStyle, "bars");
  assert.equal(mod.getMobileResourceBarStyle({ localStorage: storage }), "bars", "CHO's own stored value wins over legacy");

  // Unknown RWS-prefixed keys are discovered and read without mutation.
  const otherRwsKey = "paseo.remote-workspaces-sidebar.host-tree-view.device";
  const otherStorage = fakeStorage({ [otherRwsKey]: JSON.stringify({ values: { mobileResourceBarStyle: "rings" } }) });
  assert.equal(mod.getMobileResourceBarStyle({ localStorage: otherStorage }), "rings");
  assert.equal(otherStorage.getItem(otherRwsKey), JSON.stringify({ values: { mobileResourceBarStyle: "rings" } }));
  assert.equal(otherStorage.getItem(mod.MOBILE_RESOURCE_BAR_STORAGE_KEY), null);
  // A legacy value of "bars" is honoured too, and clear legacy default means bars.
  assert.equal(mod.getMobileResourceBarStyle({ localStorage: fakeStorage({ [legacyKey]: JSON.stringify({ mobileResourceBarStyle: "bars" }) }) }), "bars");
  assert.equal(mod.getMobileResourceBarStyle({ localStorage: fakeStorage({ [legacyKey]: JSON.stringify({ mobileResourceBarStyle: "neon" }) }) }), "bars");
  // A present-but-corrupt CHO value falls back to bars rather than resurrecting legacy rings.
  const invalidOwn = fakeStorage({ [legacyKey]: legacyRings, [mod.MOBILE_RESOURCE_BAR_STORAGE_KEY]: "garbage" });
  assert.equal(mod.getMobileResourceBarStyle({ localStorage: invalidOwn }), "bars");
  assert.equal(invalidOwn.getItem(legacyKey), legacyRings);
});
