import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * R164 — generic sidebar top slot registry contract (c-25).
 *
 * Pure contract shared by CHO (publisher) and the future thin RWS shell (consumer):
 * idempotent global registry, same-id override, exact-reference cleanup, and
 * useSyncExternalStore-compatible frozen snapshots that only change on real mutations.
 */
const load = () => import("../shared/sidebar-top-slot.ts");

const CompA = () => null;
const CompB = () => null;
const CompC = () => null;
const CompA2 = () => null;

test("R164 sidebar top slot: Symbol.for global key is idempotent and exposes one registry object", async () => {
  const mod = await load();
  assert.equal(mod.SIDEBAR_TOP_SLOT_KEY, Symbol.for("paseo.plugin.sidebarTopSlot.v1"));
  const root = {};
  const first = mod.getSidebarTopSlotRegistry(root);
  const second = mod.getSidebarTopSlotRegistry(root);
  assert.equal(first, second, "same root returns the identical registry object");
  assert.equal(root[Symbol.for("paseo.plugin.sidebarTopSlot.v1")], first, "registry lives on the globalThis Symbol.for key");
  assert.equal(typeof first.register, "function");
  assert.equal(typeof first.subscribe, "function");
  assert.equal(typeof first.getSnapshot, "function");
  // Convenience functions target the same registry object.
  assert.equal(mod.getSidebarTopSlot(root), first);
  assert.equal(mod.getSidebarTopSlotSnapshot(root), first.getSnapshot());
  assert.equal(mod.getSidebarTopSlotRegistry(), mod.getSidebarTopSlotRegistry());
});

test("R164 sidebar top slot: register orders by order, snapshot is frozen and stable until a real change", async () => {
  const mod = await load();
  const registry = mod.getSidebarTopSlotRegistry({});
  const empty = registry.getSnapshot();
  assert.equal(Object.isFrozen(empty), true);
  assert.deepEqual(empty, []);
  assert.equal(registry.getSnapshot(), empty, "unchanged snapshot keeps referential identity");
  let notifications = 0;
  const unsubscribe = registry.subscribe(() => { notifications += 1; });
  const offA = registry.register({ id: "a", order: 10, Component: CompA });
  const snapA = registry.getSnapshot();
  assert.equal(notifications, 1);
  assert.notEqual(snapA, empty);
  assert.equal(Object.isFrozen(snapA), true);
  assert.equal(snapA.length, 1);
  assert.equal(snapA[0].id, "a");
  assert.equal(snapA[0].Component, CompA);
  assert.equal(registry.getSnapshot(), snapA);
  const offB = registry.register({ id: "b", order: 5, Component: CompB });
  const snapAB = registry.getSnapshot();
  assert.equal(notifications, 2);
  assert.deepEqual(snapAB.map((item) => item.id), ["b", "a"], "ascending order puts the smaller order first");
  assert.equal(Object.isFrozen(snapAB), true);
  assert.equal(notifications, 2, "getSnapshot never mutates or notifies");
  const offC = registry.register({ id: "c", order: 10, Component: CompC });
  assert.deepEqual(registry.getSnapshot().map((item) => item.id), ["b", "a", "c"], "ties keep stable registration order");
  assert.equal(notifications, 3);
  unsubscribe();
  unsubscribe();
  offA(); offB(); offC();
  assert.equal(notifications, 3, "unsubscribed listener receives no later changes");
  assert.equal(registry.getSnapshot().length, 0);
});

test("R164 sidebar top slot: same-id register overrides and cleanup only removes its own reference", async () => {
  const mod = await load();
  const registry = mod.getSidebarTopSlotRegistry({});
  let notifications = 0;
  registry.subscribe(() => { notifications += 1; });
  const offA1 = registry.register({ id: "slot", order: 10, Component: CompA });
  const snap1 = registry.getSnapshot();
  const offA2 = registry.register({ id: "slot", order: 20, Component: CompA2 });
  const snap2 = registry.getSnapshot();
  assert.equal(notifications, 2);
  assert.notEqual(snap2, snap1, "override publishes a new snapshot");
  assert.equal(snap2.length, 1, "same id never duplicates");
  assert.equal(snap2[0].Component, CompA2);
  offA1();
  assert.equal(registry.getSnapshot(), snap2, "stale cleanup from the overridden registration is a no-op");
  assert.equal(notifications, 2);
  assert.equal(registry.getSnapshot()[0].Component, CompA2);
  offA2();
  const empty = registry.getSnapshot();
  assert.equal(empty.length, 0);
  assert.equal(notifications, 3);
  offA2();
  assert.equal(registry.getSnapshot(), empty, "idempotent cleanup does not publish a duplicate snapshot");
  assert.equal(notifications, 3);
  // Re-registering the exact same contribution reference is not a content change, yet the
  // earlier cleanup token is superseded and cannot remove the newer registration.
  const item = { id: "same", order: 1, Component: CompB };
  const offSame1 = registry.register(item);
  const snapSame = registry.getSnapshot();
  const before = notifications;
  const offSame2 = registry.register(item);
  assert.equal(registry.getSnapshot(), snapSame, "identical reference keeps snapshot identity");
  assert.equal(notifications, before, "identical reference does not notify");
  offSame1();
  assert.equal(registry.getSnapshot(), snapSame, "superseded cleanup leaves the newer identical registration alive");
  offSame2();
  assert.equal(registry.getSnapshot().length, 0);
  assert.equal(notifications, before + 1);
});

test("R164 sidebar top slot: a throwing listener never blocks other subscribers", async () => {
  const mod = await load();
  const registry = mod.getSidebarTopSlotRegistry({});
  const calls = [];
  registry.subscribe(() => { calls.push("first"); });
  registry.subscribe(() => { calls.push("broken"); throw new Error("observer failed"); });
  registry.subscribe(() => { calls.push("last"); });
  const off = registry.register({ id: "x", Component: CompA });
  assert.deepEqual(calls, ["first", "broken", "last"]);
  off();
  assert.deepEqual(calls, ["first", "broken", "last", "first", "broken", "last"]);
});
