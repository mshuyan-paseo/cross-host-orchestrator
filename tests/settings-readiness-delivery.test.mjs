import assert from "node:assert/strict";
import { test } from "node:test";
import contribute from "../index.server.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

/**
 * Dispatch 240-L: the plugin must never interrupt a controller with the schema defaults
 * ("delivery on, 120s") while its saved settings are still loading or are invalid.
 * Delivery is enabled only while the settings state is `ready`; registration/attach keeps
 * running regardless; once the initial read resolves to ready, settingsChanged() applies
 * the real saved values immediately to controllers registered in the meantime.
 *
 * These are real-timer integration tests through the plugin entry (index.server.ts). An
 * overdue queued item (age > both the 3s grace and the 120s default) would fire a 0ms
 * force timer immediately under the old default fallback, so no long sleeps are needed.
 */

const DEFAULT_VALUES = crossHostOrchestratorSettingsSchema.parse({});
const values = (overrides = {}) => ({ ...DEFAULT_VALUES, ...overrides });
const ready = (overrides = {}, revision = "1") => ({ status: "ready", revision, values: values(overrides) });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createDeferredSettingsServer() {
  const readGate = deferred();
  const hooks = [];
  const listeners = [];
  const settings = {
    read: () => readGate.promise,
    subscribe: (listener) => {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index !== -1) listeners.splice(index, 1);
      };
    },
  };
  const delivery = makeDeliveryPaseo();
  const server = {
    paseo: delivery.paseo,
    registerSettings: () => settings,
    addHook: (name, handler) => {
      hooks.push({ name, handler });
      return () => {
        const index = hooks.findIndex((h) => h.name === name && h.handler === handler);
        if (index !== -1) hooks.splice(index, 1);
      };
    },
  };
  return {
    server,
    delivery,
    hooks,
    listeners,
    resolveRead: (state) => readGate.resolve(state),
    rejectRead: (error) => readGate.reject(error),
    publish: (state) => {
      for (const listener of [...listeners]) listener(state);
    },
  };
}

/** PaseoApi double faithful to the delivery surface used by notification-delivery. */
function makeDeliveryPaseo() {
  const counters = { queueSubscribe: 0, timelineSubscribe: 0, refresh: 0, dispose: 0 };
  const queueListeners = new Set();
  const promoteCalls = [];
  const handle = {
    get status() { return "running"; },
    refresh: async () => {
      counters.refresh += 1;
      return { agent: { id: "agent-1", status: "running", labels: {} } };
    },
    queue: {
      subscribe: (listener) => {
        counters.queueSubscribe += 1;
        queueListeners.add(listener);
        return () => queueListeners.delete(listener);
      },
      list: async () => ({ held: false, items: [] }),
      promote: async (messageId, behavior) => {
        promoteCalls.push({ messageId, behavior });
        return { promoted: true };
      },
    },
    timeline: {
      subscribe: () => {
        counters.timelineSubscribe += 1;
        const unsubscribe = () => {};
        unsubscribe.ready = Promise.resolve();
        return unsubscribe;
      },
    },
    subscribe: () => () => {},
  };
  return {
    counters,
    promoteCalls,
    emitQueue: (state) => { for (const listener of [...queueListeners]) listener(state); },
    paseo: { agents: { ref: () => handle } },
  };
}

function queuedResult(id, ageMs = 200_000) {
  return {
    id,
    seq: 1,
    enqueuedAt: new Date(Date.now() - ageMs).toISOString(),
    text: "sub-session result",
    sender: { kind: "agent_notification", agentId: "child-1" },
    held: false,
    state: "queued",
  };
}

async function enterTurn(hooks, paseo) {
  const turnBefore = hooks.find((h) => h.name === "agent.turn.before");
  assert.ok(turnBefore, "agent.turn.before hook is registered");
  // A hot-reloaded controller enters turn.before directly: auto-registration/attach is a
  // lifecycle fact and must happen even while settings are loading/invalid or delivery is off.
  await turnBefore.handler({ agent: { id: "agent-1", background: false, parentAgentId: null }, turnId: "t" }, { paseo });
  await sleep(10); // attach's refresh answer (microtasks) + any due 0ms timer
}

test("240-L loading: an overdue queued result cannot interrupt before settings are ready; registration continues; initial ready applies immediately", async (t) => {
  const mock = createDeferredSettingsServer();
  const cleanup = contribute(mock.server);
  t.after(() => cleanup());
  const { counters, paseo, emitQueue, promoteCalls } = mock.delivery;

  await enterTurn(mock.hooks, paseo);
  assert.equal(counters.queueSubscribe, 1, "registration/attach continues while settings are still loading");
  assert.equal(counters.timelineSubscribe, 1);
  emitQueue({ held: false, items: [queuedResult("m1")] });
  await sleep(60);
  assert.equal(promoteCalls.length, 0, "no default-enabled/default-120s interrupt while settings are loading");

  mock.resolveRead(ready({ notificationDeliveryEnabled: true, notificationForceWaitSeconds: 30 }));
  await sleep(60);
  assert.equal(promoteCalls.length, 1, "initial read success applies the saved settings immediately through settingsChanged()");
  assert.deepEqual(promoteCalls[0], { messageId: "m1", behavior: "interrupt" });
});

test("240-L loading: a saved 3600s wait is not replaced by the default 120s before readiness and does not interrupt after readiness", async (t) => {
  const mock = createDeferredSettingsServer();
  const cleanup = contribute(mock.server);
  t.after(() => cleanup());
  const { counters, paseo, emitQueue, promoteCalls } = mock.delivery;

  await enterTurn(mock.hooks, paseo);
  assert.equal(counters.queueSubscribe, 1);
  emitQueue({ held: false, items: [queuedResult("long", 200_000)] });
  await sleep(60);
  assert.equal(promoteCalls.length, 0, "while loading, the overdue item must not be forced under the 120s default");

  mock.resolveRead(ready({ notificationDeliveryEnabled: true, notificationForceWaitSeconds: 3600 }));
  await sleep(60);
  assert.equal(promoteCalls.length, 0, "after readiness the saved 3600s wait applies: a ~200s-old item is not due and must not be forced");
});

test("240-L invalid: a corrupted saved settings state never falls back to default-enabled delivery, while registration continues; a later ready save applies", async (t) => {
  const mock = createDeferredSettingsServer();
  const cleanup = contribute(mock.server);
  t.after(() => cleanup());
  const { counters, paseo, emitQueue, promoteCalls } = mock.delivery;

  mock.resolveRead({ status: "invalid", revision: "1", error: "saved settings failed validation" });
  await sleep(10);
  await enterTurn(mock.hooks, paseo);
  assert.equal(counters.queueSubscribe, 1, "registration continues while settings are invalid");
  emitQueue({ held: false, items: [queuedResult("m1")] });
  await sleep(60);
  assert.equal(promoteCalls.length, 0, "invalid settings must not enable default delivery or a default 120s force timer");

  mock.publish(ready({ notificationDeliveryEnabled: true, notificationForceWaitSeconds: 30 }, "2"));
  await sleep(60);
  assert.equal(promoteCalls.length, 1, "once the user saves valid ready settings they take effect immediately");
  assert.equal(promoteCalls[0].messageId, "m1");
  assert.equal(promoteCalls[0].behavior, "interrupt");
});

test("240-L invalid: a rejected initial read is treated as invalid and never enables default delivery, while registration continues", async (t) => {
  const mock = createDeferredSettingsServer();
  const cleanup = contribute(mock.server);
  t.after(() => cleanup());
  const { counters, paseo, emitQueue, promoteCalls } = mock.delivery;

  mock.rejectRead(new Error("settings read failed"));
  await sleep(10);
  await enterTurn(mock.hooks, paseo);
  assert.equal(counters.queueSubscribe, 1, "registration continues after a rejected read");
  assert.equal(counters.timelineSubscribe, 1);
  emitQueue({ held: false, items: [queuedResult("m1")] });
  await sleep(60);
  assert.equal(promoteCalls.length, 0, "a read failure is not ready and must not enable default delivery");
});

test("240-L ready+disabled: a saved delivery-off switch never interrupts an overdue queued item, while registration continues", async (t) => {
  const mock = createDeferredSettingsServer();
  const cleanup = contribute(mock.server);
  t.after(() => cleanup());
  const { counters, paseo, emitQueue, promoteCalls } = mock.delivery;

  mock.resolveRead(ready({ notificationDeliveryEnabled: false, notificationForceWaitSeconds: 30 }));
  await sleep(10);
  await enterTurn(mock.hooks, paseo);
  assert.equal(counters.queueSubscribe, 1);
  assert.equal(counters.timelineSubscribe, 1);
  emitQueue({ held: false, items: [queuedResult("m1")] });
  await sleep(60);
  assert.equal(promoteCalls.length, 0, "ready + disabled respects the saved switch");
});

test("240-L ready+3600s: a saved 3600s wait does not interrupt a 200s-old item under the 120s default", async (t) => {
  const mock = createDeferredSettingsServer();
  const cleanup = contribute(mock.server);
  t.after(() => cleanup());
  const { counters, paseo, emitQueue, promoteCalls } = mock.delivery;

  mock.resolveRead(ready({ notificationDeliveryEnabled: true, notificationForceWaitSeconds: 3600 }));
  await sleep(10);
  await enterTurn(mock.hooks, paseo);
  assert.equal(counters.queueSubscribe, 1);
  assert.equal(counters.timelineSubscribe, 1);
  emitQueue({ held: false, items: [queuedResult("long", 200_000)] });
  await sleep(60);
  assert.equal(promoteCalls.length, 0, "ready with 3600s must not interrupt a ~200s-old item as the 120s default would");
});
