import assert from "node:assert/strict";
import { test } from "node:test";
import { createNotificationDelivery } from "../server/notification-delivery.ts";

const flush = () => new Promise((resolve) => setImmediate(resolve));

function createClock() {
  let current = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    setTimer: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { callback, at: current + Math.max(0, ms) });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    advance: (ms) => {
      const target = current + ms;
      for (;;) {
        let earliest = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (earliest === null || timer.at < earliest.at)) earliest = { id, ...timer };
        }
        if (!earliest) break;
        current = earliest.at;
        timers.delete(earliest.id);
        earliest.callback();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

function qItem(id, opts = {}) {
  const kind = opts.kind ?? "agent_notification";
  const sender =
    kind === "user"
      ? { kind: "user" }
      : kind === "change_request_update"
        ? { kind: "change_request_update", url: "https://example/pr/1" }
        : { kind, agentId: "child-1" };
  return {
    id,
    seq: opts.seq ?? 0,
    enqueuedAt: opts.enqueuedAt ?? new Date(0).toISOString(),
    text: "sub-session result",
    sender,
    held: opts.held ?? false,
    state: opts.state ?? "queued",
  };
}

function makeHandle(agentId, promote) {
  const queueListeners = new Set();
  const timelineListeners = new Set();
  const updateListeners = new Set();
  let snapshot = { id: agentId, provider: "claude", status: "idle" };
  const handle = {
    id: agentId,
    get status() {
      return snapshot.status;
    },
    current: () => snapshot,
    refresh: async () => ({ agent: snapshot }),
    queue: {
      subscribe: (listener) => {
        queueListeners.add(listener);
        return () => queueListeners.delete(listener);
      },
      promote: (messageId, behavior) => promote(messageId, behavior),
      list: async () => ({ held: false, items: [] }),
    },
    timeline: {
      subscribe: (handler) => {
        timelineListeners.add(handler);
        const unsubscribe = () => timelineListeners.delete(handler);
        unsubscribe.ready = Promise.resolve();
        unsubscribe.release = async () => unsubscribe();
        return unsubscribe;
      },
    },
    subscribe: (handler) => {
      updateListeners.add(handler);
      return () => updateListeners.delete(handler);
    },
  };
  return {
    handle,
    emitQueue: (state) => {
      for (const listener of [...queueListeners]) listener(state);
    },
    emitTimeline: (event) => {
      for (const listener of [...timelineListeners]) listener(event);
    },
    emitUpdate: (update) => {
      for (const listener of [...updateListeners]) listener(update);
    },
    listeners: () => ({ queue: queueListeners.size, timeline: timelineListeners.size, update: updateListeners.size }),
  };
}

function createHarness(opts = {}) {
  const clock = createClock();
  const hooks = [];
  const handles = new Map();
  const promoteCalls = [];
  const promoteFn =
    opts.promote ??
    (async (agentId, messageId, behavior) => {
      promoteCalls.push({ agentId, messageId, behavior });
      return { promoted: true };
    });
  const paseo = {
    agents: {
      ref: (agentId) => {
        if (!handles.has(agentId)) {
          handles.set(agentId, makeHandle(agentId, (messageId, behavior) => promoteFn(agentId, messageId, behavior)));
        }
        return handles.get(agentId).handle;
      },
    },
  };
  const values = { notificationDeliveryEnabled: true, notificationForceWaitSeconds: 120, ...(opts.settings ?? {}) };
  const delivery = createNotificationDelivery({
    addHook: (name, handler) => {
      hooks.push({ name, handler });
      return () => {
        const index = hooks.findIndex((h) => h.name === name && h.handler === handler);
        if (index !== -1) hooks.splice(index, 1);
      };
    },
    getSettings: () => values,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return {
    delivery,
    hooks,
    clock,
    paseo,
    promoteCalls,
    values,
    controller: (agentId) => handles.get(agentId),
    track: (agentId) => delivery.trackController(agentId, paseo),
    fireHook: async (name, payload) => {
      for (const hook of hooks.filter((h) => h.name === name)) {
        await hook.handler(payload, { paseo, signal: new AbortController().signal });
      }
    },
  };
}

async function runningController(harness, agentId, provider = "claude") {
  harness.track(agentId);
  await flush();
  const controller = harness.controller(agentId);
  controller.emitUpdate({ kind: "upsert", agent: { id: agentId, provider, status: "running" } });
  await flush();
  return controller;
}

function toolGap(callId = "call-1") {
  return { agentId: "agent-1", event: { type: "timeline", item: { type: "tool_call", callId, name: "pwsh", status: "completed", detail: { type: "shell", command: "x" }, error: null }, provider: "claude" } };
}

test("steer-capable controller steers each candidate as it appears", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  assert.deepEqual(harness.promoteCalls.map((c) => [c.messageId, c.behavior]), [["a", "steer"]]);
  // Deliver `a` into the turn: it leaves the queue, confirming steer capability.
  controller.emitQueue({ held: false, items: [] });
  await flush();
  controller.emitQueue({ held: false, items: [qItem("b", { seq: 2 })] });
  await flush();
  assert.deepEqual(harness.promoteCalls.map((c) => [c.messageId, c.behavior]), [["a", "steer"], ["b", "steer"]]);
  harness.delivery.dispose();
});

test("only one in-flight promote: a second candidate waits until the first settles", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 }), qItem("b", { seq: 2 })] });
  await flush();
  assert.deepEqual(harness.promoteCalls.map((c) => c.messageId), ["a"]);
  controller.emitQueue({ held: false, items: [qItem("b", { seq: 2 })] });
  await flush();
  assert.deepEqual(harness.promoteCalls.map((c) => c.messageId), ["a", "b"]);
  harness.delivery.dispose();
});

test("non-steer controller interrupts at the next tool gap", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1", "antigravity");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  // Probe steer stays queued; after the settle window it is downgraded to interrupt mode.
  harness.clock.advance(2000);
  await flush();
  assert.equal(harness.promoteCalls.filter((c) => c.behavior === "interrupt").length, 0);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(harness.promoteCalls.filter((c) => c.behavior === "interrupt").map((c) => c.messageId), ["a"]);
  harness.delivery.dispose();
});

test("non-steer controller force-interrupts after the configured wait when no gap occurs", async () => {
  const harness = createHarness({ settings: { notificationForceWaitSeconds: 120 } });
  const controller = await runningController(harness, "agent-1", "antigravity");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() })] });
  await flush();
  harness.clock.advance(2000); // probe settles to interrupt
  await flush();
  assert.equal(harness.promoteCalls.filter((c) => c.behavior === "interrupt").length, 0);
  harness.clock.advance(118000); // reach enqueuedAt + 120s
  await flush();
  assert.deepEqual(harness.promoteCalls.filter((c) => c.behavior === "interrupt").map((c) => c.messageId), ["a"]);
  harness.delivery.dispose();
});

test("force wait is measured from enqueuedAt and respects a custom setting", async () => {
  const harness = createHarness({ settings: { notificationForceWaitSeconds: 30 } });
  const controller = await runningController(harness, "agent-1", "antigravity");
  // Enqueued 10s before the clock origin so only 20s of waiting remain.
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(-10000).toISOString() })] });
  await flush();
  harness.clock.advance(2000);
  await flush();
  harness.clock.advance(17999);
  await flush();
  assert.equal(harness.promoteCalls.filter((c) => c.behavior === "interrupt").length, 0);
  harness.clock.advance(1);
  await flush();
  assert.deepEqual(harness.promoteCalls.filter((c) => c.behavior === "interrupt").map((c) => c.messageId), ["a"]);
  harness.delivery.dispose();
});

test("only agent-sourced queued items are promoted; user/held/dispatching are untouched", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1", "antigravity");
  controller.emitQueue({
    held: false,
    items: [
      qItem("user-1", { seq: 1, kind: "user" }),
      qItem("held-1", { seq: 2, held: true }),
      qItem("dispatching-1", { seq: 3, state: "dispatching" }),
      qItem("cr-1", { seq: 4, kind: "change_request_update" }),
      qItem("ok-1", { seq: 5, kind: "agent_message" }),
    ],
  });
  await flush();
  harness.clock.advance(2000);
  await flush();
  controller.emitTimeline(toolGap());
  await flush();
  const interrupted = harness.promoteCalls.filter((c) => c.behavior === "interrupt");
  assert.deepEqual(interrupted.map((c) => c.messageId), ["ok-1"]);
  assert.ok(!harness.promoteCalls.some((c) => ["user-1", "held-1", "dispatching-1", "cr-1"].includes(c.messageId)));
  harness.delivery.dispose();
});

test("not_found and already_dispatching are treated as handled without error", async () => {
  for (const reason of ["not_found", "already_dispatching"]) {
    const harness = createHarness({
      promote: async (agentId, messageId, behavior) => {
        harness.promoteCalls.push({ agentId, messageId, behavior });
        return { promoted: false, reason };
      },
    });
    const controller = await runningController(harness, "agent-1");
    controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
    await flush();
    assert.equal(harness.promoteCalls.length, 1);
    // The item is gone/dispatching elsewhere; a follow-up empty queue must not throw or loop.
    controller.emitQueue({ held: false, items: [] });
    await flush();
    assert.equal(harness.promoteCalls.length, 1);
    harness.delivery.dispose();
  }
});

test("multiple candidates produce a single interrupt targeting the earliest", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1", "antigravity");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 }), qItem("b", { seq: 2 }), qItem("c", { seq: 3 })] });
  await flush();
  harness.clock.advance(2000);
  await flush();
  controller.emitTimeline(toolGap());
  await flush();
  const interrupted = harness.promoteCalls.filter((c) => c.behavior === "interrupt");
  assert.equal(interrupted.length, 1);
  assert.equal(interrupted[0].messageId, "a");
  harness.delivery.dispose();
});

test("the same item is never interrupted twice", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1", "antigravity");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(2000);
  await flush();
  controller.emitTimeline(toolGap());
  await flush();
  // Item stays queued (e.g. handed back); further gaps must not re-interrupt it.
  controller.emitTimeline(toolGap("call-2"));
  controller.emitTimeline(toolGap("call-3"));
  await flush();
  assert.equal(harness.promoteCalls.filter((c) => c.behavior === "interrupt").length, 1);
  harness.delivery.dispose();
});

test("idle controller is not intervened; Paseo delivers on its own", async () => {
  const harness = createHarness();
  harness.track("agent-1");
  await flush();
  const controller = harness.controller("agent-1");
  controller.emitUpdate({ kind: "upsert", agent: { id: "agent-1", provider: "antigravity", status: "idle" } });
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(200000);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(harness.promoteCalls.length, 0);
  harness.delivery.dispose();
});

test("turn end, close and archive clear timers and subscriptions", async () => {
  for (const hook of ["agent.turn.after", "agent.close.after", "agent.archive.after"]) {
    const harness = createHarness();
    const controller = await runningController(harness, "agent-1", "antigravity");
    controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
    await flush();
    harness.clock.advance(2000); // interrupt mode, force timer armed
    await flush();
    assert.ok(harness.clock.pending() > 0, "a force timer should be armed before cleanup");
    await harness.fireHook(hook, { agent: { id: "agent-1" }, turnId: "t", outcome: { kind: "completed" }, archivedAt: new Date().toISOString() });
    await flush();
    assert.equal(harness.clock.pending(), 0, `${hook} must clear timers`);
    if (hook !== "agent.turn.after") {
      const counts = controller.listeners();
      assert.equal(counts.queue + counts.timeline + counts.update, 0, `${hook} must release subscriptions`);
    }
    harness.delivery.dispose();
  }
});

test("dispose clears all timers, subscriptions and hooks", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1", "antigravity");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(2000);
  await flush();
  assert.ok(harness.clock.pending() > 0);
  harness.delivery.dispose();
  assert.equal(harness.clock.pending(), 0);
  const counts = controller.listeners();
  assert.equal(counts.queue + counts.timeline + counts.update, 0);
  assert.equal(harness.hooks.length, 0);
});

test("untracked (non-controller) sessions are never affected", async () => {
  const harness = createHarness();
  await runningController(harness, "agent-1", "antigravity");
  // Hooks for an untracked agent must be a no-op and must not create a handle.
  await harness.fireHook("agent.turn.after", { agent: { id: "other" }, turnId: "t", outcome: { kind: "completed" } });
  await harness.fireHook("agent.close.after", { agent: { id: "other" } });
  assert.equal(harness.controller("other"), undefined);
  assert.equal(harness.promoteCalls.length, 0);
  harness.delivery.dispose();
});

test("disabling the setting stops all intervention", async () => {
  const harness = createHarness({ settings: { notificationDeliveryEnabled: false } });
  const controller = await runningController(harness, "agent-1", "antigravity");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(200000);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(harness.promoteCalls.length, 0);
  assert.equal(harness.clock.pending(), 0);
  harness.delivery.dispose();
});

test("re-enabling the setting resumes delivery", async () => {
  const harness = createHarness({ settings: { notificationDeliveryEnabled: false } });
  const controller = await runningController(harness, "agent-1", "antigravity");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  assert.equal(harness.promoteCalls.length, 0);
  harness.values.notificationDeliveryEnabled = true;
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  assert.equal(harness.promoteCalls.length, 1);
  harness.delivery.dispose();
});

test("a provider change resets the steer capability probe", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1", "claude");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  controller.emitQueue({ held: false, items: [] }); // steer confirmed
  await flush();
  assert.equal(harness.promoteCalls[0].behavior, "steer");
  // Switch to a non-steering provider; the next candidate must be re-probed, not assumed steerable.
  controller.emitUpdate({ kind: "upsert", agent: { id: "agent-1", provider: "antigravity", status: "running" } });
  controller.emitQueue({ held: false, items: [qItem("b", { seq: 2 })] });
  await flush();
  assert.equal(harness.promoteCalls[1].behavior, "steer"); // probe again
  harness.clock.advance(2000);
  await flush();
  controller.emitTimeline(toolGap());
  await flush();
  assert.ok(harness.promoteCalls.some((c) => c.messageId === "b" && c.behavior === "interrupt"));
  harness.delivery.dispose();
});