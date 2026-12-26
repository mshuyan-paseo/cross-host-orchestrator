import assert from "node:assert/strict";
import { test } from "node:test";
import { createNotificationDelivery } from "../server/notification-delivery.ts";

const flush = () => new Promise((resolve) => setImmediate(resolve));
// Lets real macrotask timers (setTimeout-0 establishment failures) land, then drains microtasks.
const settleReal = async () => {
  for (let i = 0; i < 4; i++) await flush();
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (let i = 0; i < 4; i++) await flush();
};
const GRACE = 3000;
const BACKOFF = 5000;
const ATTACH_BACKOFF = 5000;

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

/**
 * Mock agent modeling daemon registration timing: at open the agent is NOT registered, so a
 * subscription fails with "Unknown agent" (onError / rejected ready); once `reg.registered` is set
 * (turn.before) subscriptions succeed. `reg.failSubscribe` forces N subscribe calls to fail even
 * while registered, to exercise attach failure recovery. `reg.syncThrowQueue` makes
 * `queue.subscribe` throw synchronously BEFORE registering anything (the SDK path
 * `agentQueue(id)` → `assertAgentMessageQueueSupported()` throws before `store.subscribe`);
 * `reg.syncThrowTimeline` does the same for `timeline.subscribe` after the queue subscription
 * already succeeded (CH-R3-2).
 * `reg.asyncFailSubscribe` forces N rounds of ASYNC establishment failure (dispatch 47): the
 * queue subscription registers normally, but `timeline.ready` and `refresh()` reject on a real
 * setTimeout(0) macrotask — the timing of a real RPC failure, which lands AFTER any microtask
 * queued at the end of attach. `reg.refreshGate` ({ promise }) makes the NEXT refresh() return
 * that externally controlled promise, so a test can land a stale rejection late.
 */
function makeMockAgent(agentId, promote) {
  const reg = { registered: false, failSubscribe: 0, syncThrowQueue: 0, syncThrowTimeline: 0, asyncFailSubscribe: 0, asyncRound: false, refreshGate: null, syncThrowRefresh: false, nullRefresh: false };
  const queueListeners = new Set();
  const timelineListeners = new Set();
  const updateListeners = new Set();
  const counters = { queueSubscribe: 0, timelineSubscribe: 0 };
  let snapshot = { id: agentId, provider: "antigravity", status: "idle", labels: {} };
  const handle = {
    id: agentId,
    get status() {
      return snapshot.status;
    },
    current: () => snapshot,
    // Non-async so `reg.syncThrowRefresh` throws SYNCHRONOUSLY (the defensive contract G1-02 guards);
    // every other path returns a promise exactly like the real 0.22.0 async refresh.
    refresh: () => {
      if (reg.refreshGate) {
        const gate = reg.refreshGate;
        reg.refreshGate = null;
        return gate.promise;
      }
      if (reg.syncThrowRefresh) throw new Error("sync refresh boom");
      if (reg.nullRefresh) return Promise.resolve(null);
      if (!reg.registered) return Promise.reject(new Error(`Unknown agent '${agentId}'`));
      if (reg.asyncRound) {
        return new Promise((_, reject) => setTimeout(() => reject(new Error(`Unknown agent '${agentId}'`)), 0));
      }
      return Promise.resolve({ agent: snapshot });
    },
    queue: {
      subscribe: (listener, options) => {
        counters.queueSubscribe++;
        if (reg.syncThrowQueue > 0) {
          reg.syncThrowQueue--;
          throw new Error("Update the host to view or manage an agent's message queue.");
        }
        // Mark this attach round async-failing BEFORE timeline.subscribe/refresh run (attach order).
        reg.asyncRound = reg.asyncFailSubscribe > 0;
        if (reg.asyncRound) reg.asyncFailSubscribe--;
        if (!reg.registered || reg.failSubscribe > 0) {
          if (reg.failSubscribe > 0) reg.failSubscribe--;
          const error = new Error(`Unknown agent '${agentId}'`);
          queueMicrotask(() => options?.onError?.(error));
          return () => {};
        }
        queueListeners.add(listener);
        return () => queueListeners.delete(listener);
      },
      promote: (messageId, behavior) => promote(messageId, behavior),
      list: async () => ({ held: false, items: [] }),
    },
    timeline: {
      subscribe: (handler) => {
        counters.timelineSubscribe++;
        if (reg.syncThrowTimeline > 0) {
          reg.syncThrowTimeline--;
          throw new Error("Update the host to see an agent's timeline.");
        }
        const unsubscribe = () => timelineListeners.delete(handler);
        unsubscribe.release = async () => unsubscribe();
        if (reg.asyncRound) {
          // Establishment fails on a macrotask, like a real RPC answer (dispatch 47).
          const error = new Error(`Unknown agent '${agentId}'`);
          const asyncUnsub = () => {};
          asyncUnsub.ready = new Promise((_, reject) => setTimeout(() => reject(error), 0));
          return asyncUnsub;
        }
        if (!reg.registered || reg.failSubscribe > 0) {
          const error = new Error(`Unknown agent '${agentId}'`);
          unsubscribe.ready = Promise.reject(error);
          unsubscribe.ready.catch(() => {});
          queueMicrotask(() => handler({ agentId, event: { type: "error", error: error.message } }));
          return unsubscribe;
        }
        timelineListeners.add(handler);
        unsubscribe.ready = Promise.resolve();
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
    reg,
    counters,
    emitQueue: (state) => {
      for (const listener of [...queueListeners]) listener(state);
    },
    emitTimeline: (event) => {
      for (const listener of [...timelineListeners]) listener(event);
    },
    emitUpdate: (update) => {
      for (const listener of [...updateListeners]) listener(update);
    },
    // G1-00: handle.subscribe does NOT push server updates, so the module no longer subscribes to it;
    // emitUpdate is inert. Tests drive running via agent.turn.before/turn.after hooks, and set the
    // authoritative live status/labels here so attach's handle.refresh() observes them.
    setLiveStatus: (status) => {
      snapshot = { ...snapshot, status };
    },
    setLabels: (labels) => {
      snapshot = { ...snapshot, labels };
    },
    listeners: () => ({ queue: queueListeners.size, timeline: timelineListeners.size, update: updateListeners.size }),
  };
}

function createHarness(opts = {}) {
  const clock = createClock();
  const hooks = [];
  const mockAgents = new Map();
  const refCalls = [];
  const promoteCalls = [];
  const promoteFn =
    opts.promote ??
    (async (agentId, messageId, behavior) => {
      promoteCalls.push({ agentId, messageId, behavior, at: clock.now() });
      return { promoted: true };
    });
  const mockAgent = (agentId) => {
    if (!mockAgents.has(agentId)) {
      mockAgents.set(agentId, makeMockAgent(agentId, (messageId, behavior) => promoteFn(agentId, messageId, behavior)));
    }
    return mockAgents.get(agentId);
  };
  const paseo = {
    agents: {
      ref: (agentId) => {
        refCalls.push(agentId);
        return mockAgent(agentId).handle;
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
    ...(opts.getSettings ? { getSettings: opts.getSettings } : { getSettings: () => values }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...(opts.log ? { log: opts.log } : {}),
    ...(opts.logError ? { logError: opts.logError } : {}),
  });
  return {
    delivery,
    hooks,
    clock,
    paseo,
    promoteCalls,
    refCalls,
    values,
    controller: mockAgent,
    track: (agentId) => delivery.trackController(agentId, paseo),
    fireHook: async (name, payload) => {
      for (const hook of hooks.filter((h) => h.name === name)) {
        await hook.handler(payload, { paseo, signal: new AbortController().signal });
      }
    },
  };
}

async function runningController(harness, agentId) {
  const controller = harness.controller(agentId);
  harness.track(agentId);
  await flush();
  controller.reg.registered = true;
  // G1-00: turn.before authoritatively sets running=true (handle.subscribe never pushes).
  await harness.fireHook("agent.turn.before", { agent: { id: agentId }, turnId: "t" });
  await flush();
  return controller;
}

function toolGap(callId = "call-1") {
  return { agentId: "agent-1", event: { type: "timeline", item: { type: "tool_call", callId, name: "pwsh", status: "completed", detail: { type: "shell", command: "x" }, error: null }, provider: "antigravity" } };
}

const interrupts = (harness) => harness.promoteCalls.filter((c) => c.behavior === "interrupt");

// ---- Dispatch 44 finding 3: failure/recovery logging (throttled, sanitized) ----

test("finding 3: attach failures log one sanitized line per streak and a recovery line on success", async () => {
  const logs = [];
  const errors = [];
  const harness = createHarness({ log: (l) => logs.push(l), logError: (l) => errors.push(l) });
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  controller.reg.registered = true;
  controller.reg.failSubscribe = 3; // attach rounds 1..3 fail, round 4 succeeds
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await flush();
  assert.equal(errors.length, 1, "first failure of the streak is logged");
  assert.match(errors[0], /notification-delivery/);
  assert.match(errors[0], /agent-1/);
  assert.match(errors[0], /Unknown agent/);
  harness.clock.advance(ATTACH_BACKOFF);
  await flush(); // failure 2
  harness.clock.advance(ATTACH_BACKOFF);
  await flush(); // failure 3
  assert.equal(errors.length, 1, "retries within the streak do not spam the log");
  harness.clock.advance(ATTACH_BACKOFF);
  await flush(); // success
  assert.equal(controller.listeners().queue, 1, "re-attached");
  assert.ok(logs.some((l) => l.includes("recovered") && l.includes("attach")), "recovery is logged once");
  harness.delivery.dispose();
});

test("finding 3: persistent attach failures throttle to first + every 10th, then log recovery", async () => {
  const logs = [];
  const errors = [];
  const harness = createHarness({ log: (l) => logs.push(l), logError: (l) => errors.push(l) });
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  controller.reg.registered = true;
  controller.reg.failSubscribe = 25; // rounds 1..25 fail, round 26 succeeds
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await flush();
  for (let i = 0; i < 24; i++) {
    harness.clock.advance(ATTACH_BACKOFF);
    await flush();
  }
  assert.equal(errors.length, 3, "logged at streak 1, 10 and 20 only");
  harness.clock.advance(ATTACH_BACKOFF);
  await flush();
  assert.equal(controller.listeners().queue, 1, "eventually re-attached");
  assert.ok(logs.some((l) => l.includes("recovered")), "recovery logged after the long streak");
  harness.delivery.dispose();
});

test("finding 3: promote failure logs a sanitized line; the successful retry logs recovery", async () => {
  const logs = [];
  const errors = [];
  let calls = 0;
  const harness = createHarness({
    log: (l) => logs.push(l),
    logError: (l) => errors.push(l),
    promote: async (agentId, messageId, behavior) => {
      calls++;
      if (calls === 1) throw new Error("daemon timeout");
      harness.promoteCalls.push({ agentId, messageId, behavior, at: harness.clock.now() });
      return { promoted: true };
    },
  });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(errors.length, 1, "promote failure logged once");
  assert.match(errors[0], /promote/);
  assert.match(errors[0], /daemon timeout/);
  harness.clock.advance(BACKOFF);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "retry delivered");
  assert.ok(logs.some((l) => l.includes("recovered") && l.includes("promote")), "promote recovery logged");
  harness.delivery.dispose();
});

test("finding 3: timeline subscription error logs and the re-attach recovery logs", async () => {
  const logs = [];
  const errors = [];
  const harness = createHarness({ log: (l) => logs.push(l), logError: (l) => errors.push(l) });
  const controller = await runningController(harness, "agent-1");
  controller.emitTimeline({ agentId: "agent-1", event: { type: "error", error: "stream broke" } });
  await flush();
  assert.equal(errors.length, 1, "subscription failure logged");
  assert.match(errors[0], /stream broke/);
  harness.clock.advance(ATTACH_BACKOFF);
  await flush();
  assert.equal(controller.listeners().queue, 1, "re-attached after the backoff");
  assert.ok(logs.some((l) => l.includes("recovered")), "recovery logged");
  harness.delivery.dispose();
});

// ---- Subscription lifecycle (REWORK-4) ----

test("open stage only registers; no subscription is attempted", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  assert.equal(controller.counters.queueSubscribe, 0);
  assert.equal(controller.counters.timelineSubscribe, 0);
  assert.equal(controller.listeners().queue, 0);
  assert.deepEqual(harness.refCalls, []);
  harness.delivery.dispose();
});

test("a subscription at open would fail with Unknown agent (registration timing modeled)", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  // Not registered yet: a direct subscribe goes to onError, exactly the S1 failure.
  let received = null;
  controller.handle.queue.subscribe(() => {}, { onError: (error) => (received = error) });
  await flush();
  assert.ok(received instanceof Error);
  assert.match(received.message, /Unknown agent/);
  harness.delivery.dispose();
});

test("turn.before attaches once registered and delivery works", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  assert.equal(controller.counters.queueSubscribe, 1);
  assert.equal(controller.listeners().queue, 1);
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  harness.delivery.dispose();
});

test("attach failure tears down and re-attaches after the fixed backoff, then succeeds", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  controller.reg.registered = true;
  controller.reg.failSubscribe = 1; // first attach fails
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await flush();
  assert.equal(controller.listeners().queue, 0, "failed attach is torn down");
  harness.clock.advance(ATTACH_BACKOFF - 1);
  await flush();
  assert.equal(controller.listeners().queue, 0, "no re-attach before the backoff elapses");
  harness.clock.advance(1);
  await flush();
  assert.equal(controller.listeners().queue, 1, "re-attached after the backoff");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  harness.delivery.dispose();
});

test("consecutive attach failures retry no faster than the backoff (no tight loop)", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  controller.reg.registered = true;
  controller.reg.failSubscribe = Number.POSITIVE_INFINITY;
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await flush();
  let previous = controller.counters.queueSubscribe;
  for (let i = 0; i < 3; i++) {
    harness.clock.advance(ATTACH_BACKOFF - 1);
    await flush();
    assert.equal(controller.counters.queueSubscribe, previous, "no retry before the backoff elapses");
    harness.clock.advance(1);
    await flush();
    assert.equal(controller.counters.queueSubscribe, previous + 1, "exactly one retry per backoff window");
    previous = controller.counters.queueSubscribe;
  }
  harness.delivery.dispose();
});

test("repeated turn.before is idempotent (no duplicate subscription)", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t2" });
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t3" });
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1);
  assert.equal(controller.listeners().queue, 1);
  harness.delivery.dispose();
});

test("turn end keeps subscriptions for the next turn", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  await harness.fireHook("agent.turn.after", { agent: { id: "agent-1" }, turnId: "t", outcome: { kind: "completed" } });
  await flush();
  assert.equal(controller.listeners().queue, 1, "subscriptions survive turn end");
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t2" });
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1, "next turn reuses the attachment");
  harness.delivery.dispose();
});

test("a background/child turn.before does not attach (G1-00 auto-register only covers eligible roots)", async () => {
  const harness = createHarness();
  await runningController(harness, "agent-1");
  await harness.fireHook("agent.turn.before", { agent: { id: "other", background: true }, turnId: "t" });
  await harness.fireHook("agent.turn.before", { agent: { id: "child", parentAgentId: "agent-1" }, turnId: "t" });
  await flush();
  assert.ok(!harness.refCalls.includes("other"));
  assert.ok(!harness.refCalls.includes("child"));
  harness.delivery.dispose();
});

test("close/archive/dispose clear subscriptions and the attach backoff timer", async () => {
  for (const hook of ["agent.close.after", "agent.archive.after", "dispose"]) {
    const harness = createHarness();
    const controller = harness.controller("agent-1");
    harness.track("agent-1");
    await flush();
    controller.reg.registered = true;
    controller.reg.failSubscribe = Number.POSITIVE_INFINITY;
    await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
    await flush();
    assert.ok(harness.clock.pending() > 0, "an attach backoff timer is armed");
    if (hook === "dispose") harness.delivery.dispose();
    else await harness.fireHook(hook, { agent: { id: "agent-1" }, archivedAt: new Date().toISOString() });
    await flush();
    assert.equal(harness.clock.pending(), 0, `${hook} clears the backoff timer`);
    const counts = controller.listeners();
    assert.equal(counts.queue + counts.timeline + counts.update, 0, `${hook} releases subscriptions`);
    harness.delivery.dispose();
  }
});

// ---- Delivery strategy (unchanged from v0.4.2) ----

test("candidates within the grace window are not acted on", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  controller.emitTimeline(toolGap());
  harness.clock.advance(GRACE - 1);
  controller.emitTimeline(toolGap("call-2"));
  await flush();
  assert.equal(harness.promoteCalls.length, 0);
  harness.delivery.dispose();
});

test("a steerable item that leaves within grace triggers no action", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(1000);
  controller.emitQueue({ held: false, items: [] });
  harness.clock.advance(200000);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(harness.promoteCalls.length, 0);
  harness.delivery.dispose();
});

test("after grace, delivery waits for a tool gap", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  await flush();
  assert.equal(interrupts(harness).length, 0);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  harness.delivery.dispose();
});

test("with no gap, force delivery fires at enqueuedAt + wait seconds", async () => {
  const harness = createHarness({ settings: { notificationForceWaitSeconds: 120 } });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() })] });
  await flush();
  harness.clock.advance(GRACE);
  await flush();
  assert.equal(interrupts(harness).length, 0);
  harness.clock.advance(120000 - GRACE);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  harness.delivery.dispose();
});

test("force wait respects a custom setting and is measured from enqueuedAt", async () => {
  const harness = createHarness({ settings: { notificationForceWaitSeconds: 30 } });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(-10000).toISOString() })] });
  await flush();
  harness.clock.advance(19999);
  await flush();
  assert.equal(interrupts(harness).length, 0);
  harness.clock.advance(1);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  harness.delivery.dispose();
});

test("multiple candidates produce one interrupt targeting the largest seq", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 }), qItem("b", { seq: 2 }), qItem("c", { seq: 3 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  const list = interrupts(harness);
  assert.equal(list.length, 1);
  assert.equal(list[0].messageId, "c");
  harness.delivery.dispose();
});

test("a user item interspersed among candidates still yields one interrupt at the largest candidate seq", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 }), qItem("u", { seq: 2, kind: "user" }), qItem("b", { seq: 3, kind: "agent_message" })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  const list = interrupts(harness);
  assert.equal(list.length, 1);
  assert.equal(list[0].messageId, "b");
  assert.ok(!harness.promoteCalls.some((c) => c.messageId === "u"));
  harness.delivery.dispose();
});

test("a held item before some candidates caps the target to the largest candidate before it", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 }), qItem("h", { seq: 2, held: true }), qItem("b", { seq: 3 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  const list = interrupts(harness);
  assert.equal(list.length, 1);
  assert.equal(list[0].messageId, "a");
  harness.delivery.dispose();
});

test("a held item before the earliest candidate blocks delivery entirely", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("h", { seq: 1, held: true }), qItem("a", { seq: 2 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  harness.clock.advance(200000);
  await flush();
  assert.equal(harness.promoteCalls.length, 0);
  harness.delivery.dispose();
});

test("only agent-sourced queued items are targets; user/held/dispatching/change_request are never promoted", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [
    qItem("user-1", { seq: 1, kind: "user" }),
    qItem("ok-1", { seq: 2, kind: "agent_message" }),
    qItem("held-1", { seq: 3, held: true }),
    qItem("dispatching-1", { seq: 4, state: "dispatching" }),
    qItem("cr-1", { seq: 5, kind: "change_request_update" }),
  ] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  const list = interrupts(harness);
  assert.equal(list.length, 1);
  assert.equal(list[0].messageId, "ok-1");
  assert.ok(!harness.promoteCalls.some((c) => ["user-1", "held-1", "dispatching-1", "cr-1"].includes(c.messageId)));
  harness.delivery.dispose();
});

test("not_found and already_dispatching are treated as handled without error", async () => {
  for (const reason of ["not_found", "already_dispatching"]) {
    const harness = createHarness({
      promote: async (agentId, messageId, behavior) => {
        harness.promoteCalls.push({ agentId, messageId, behavior, at: harness.clock.now() });
        return { promoted: false, reason };
      },
    });
    const controller = await runningController(harness, "agent-1");
    controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
    await flush();
    harness.clock.advance(GRACE);
    controller.emitTimeline(toolGap());
    await flush();
    assert.equal(harness.promoteCalls.length, 1);
    controller.emitQueue({ held: false, items: [] });
    harness.clock.advance(200000);
    await flush();
    assert.equal(harness.promoteCalls.length, 1);
    harness.delivery.dispose();
  }
});

test("the same item is not interrupted twice while it stays queued", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  controller.emitTimeline(toolGap("call-2"));
  controller.emitTimeline(toolGap("call-3"));
  await flush();
  assert.equal(interrupts(harness).length, 1);
  harness.delivery.dispose();
});

test("idle controller is not intervened", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  controller.reg.registered = true;
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await flush();
  // G1-00: running is driven by the lifecycle hooks, not handle.subscribe. Turn end => idle.
  await harness.fireHook("agent.turn.after", { agent: { id: "agent-1" }, turnId: "t", outcome: { kind: "completed" } });
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(200000);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(harness.promoteCalls.length, 0);
  harness.delivery.dispose();
});

test("disabling the setting stops all intervention", async () => {
  const harness = createHarness({ settings: { notificationDeliveryEnabled: false } });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(200000);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(harness.promoteCalls.length, 0);
  harness.delivery.dispose();
});

test("a promote exception retries after the fixed backoff and then succeeds", async () => {
  let calls = 0;
  const harness = createHarness({
    promote: async (agentId, messageId, behavior) => {
      harness.promoteCalls.push({ agentId, messageId, behavior, at: harness.clock.now() });
      calls++;
      if (calls === 1) throw new Error("daemon timeout");
      return { promoted: true };
    },
  });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(harness.promoteCalls.length, 1);
  harness.clock.advance(BACKOFF - 1);
  await flush();
  assert.equal(harness.promoteCalls.length, 1);
  harness.clock.advance(1);
  await flush();
  assert.equal(harness.promoteCalls.length, 2);
  assert.ok(harness.promoteCalls[1].at - harness.promoteCalls[0].at >= BACKOFF);
  harness.delivery.dispose();
});

test("consecutive promote exceptions retry no faster than the backoff (no tight loop)", async () => {
  const harness = createHarness({
    promote: async (agentId, messageId, behavior) => {
      harness.promoteCalls.push({ agentId, messageId, behavior, at: harness.clock.now() });
      throw new Error("daemon unavailable");
    },
  });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  for (let i = 0; i < 3; i++) {
    harness.clock.advance(BACKOFF - 1);
    await flush();
    const before = harness.promoteCalls.length;
    harness.clock.advance(1);
    await flush();
    assert.equal(harness.promoteCalls.length, before + 1);
  }
  for (let i = 1; i < harness.promoteCalls.length; i++) {
    assert.ok(harness.promoteCalls[i].at - harness.promoteCalls[i - 1].at >= BACKOFF);
  }
  harness.delivery.dispose();
});

test("an exception followed by not_found on retry settles without error", async () => {
  let calls = 0;
  const harness = createHarness({
    promote: async (agentId, messageId, behavior) => {
      harness.promoteCalls.push({ agentId, messageId, behavior, at: harness.clock.now() });
      calls++;
      if (calls === 1) throw new Error("daemon timeout");
      return { promoted: false, reason: "not_found" };
    },
  });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  harness.clock.advance(BACKOFF);
  await flush();
  assert.equal(harness.promoteCalls.length, 2);
  harness.clock.advance(200000);
  controller.emitTimeline(toolGap("call-2"));
  await flush();
  assert.equal(harness.promoteCalls.length, 2);
  harness.delivery.dispose();
});

test("a turn ending during promote backoff clears the retry timer", async () => {
  const harness = createHarness({
    promote: async (agentId, messageId, behavior) => {
      harness.promoteCalls.push({ agentId, messageId, behavior, at: harness.clock.now() });
      throw new Error("daemon timeout");
    },
  });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.ok(harness.clock.pending() > 0);
  await harness.fireHook("agent.turn.after", { agent: { id: "agent-1" }, turnId: "t", outcome: { kind: "completed" } });
  await flush();
  assert.equal(harness.clock.pending(), 0);
  harness.clock.advance(BACKOFF * 2);
  await flush();
  assert.equal(harness.promoteCalls.length, 1);
  harness.delivery.dispose();
});

test("turn end, close and archive clear delivery timers and subscriptions", async () => {
  for (const hook of ["agent.turn.after", "agent.close.after", "agent.archive.after"]) {
    const harness = createHarness();
    const controller = await runningController(harness, "agent-1");
    controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
    await flush();
    harness.clock.advance(GRACE);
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
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  await flush();
  assert.ok(harness.clock.pending() > 0);
  harness.delivery.dispose();
  assert.equal(harness.clock.pending(), 0);
  const counts = controller.listeners();
  assert.equal(counts.queue + counts.timeline + counts.update, 0);
  assert.equal(harness.hooks.length, 0);
});

// ---- CH-L2: settings changes recompute pending delivery immediately (C6) ----

test("settingsChanged: disabling delivery clears the pending force timer at once", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  await flush();
  assert.ok(harness.clock.pending() > 0, "a force timer is armed before the settings change");
  harness.values.notificationDeliveryEnabled = false;
  harness.delivery.settingsChanged();
  await flush();
  assert.equal(harness.clock.pending(), 0, "disabling must clear the pending force timer");
  harness.clock.advance(200000);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(harness.promoteCalls.length, 0, "a disabled delivery never promotes");
  harness.delivery.dispose();
});

test("settingsChanged: off→on recomputes the deadline and forces delivery when already past due", async () => {
  const harness = createHarness({ settings: { notificationDeliveryEnabled: false } });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() })] });
  await flush();
  harness.clock.advance(150000); // past the 120s deadline while delivery was disabled
  await flush();
  assert.equal(harness.promoteCalls.length, 0);
  assert.equal(harness.clock.pending(), 0, "no timer while disabled");
  harness.values.notificationDeliveryEnabled = true;
  harness.delivery.settingsChanged();
  await flush();
  harness.clock.advance(0); // the recomputed deadline is already reached: immediate interrupt
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  harness.delivery.dispose();
});

test("settingsChanged: off→on arms the remaining wait when the deadline is still ahead", async () => {
  const harness = createHarness({ settings: { notificationDeliveryEnabled: false, notificationForceWaitSeconds: 120 } });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() })] });
  await flush();
  harness.clock.advance(30000);
  harness.values.notificationDeliveryEnabled = true;
  harness.delivery.settingsChanged();
  await flush();
  harness.clock.advance(89999);
  await flush();
  assert.equal(harness.promoteCalls.length, 0, "not due yet under the recomputed deadline");
  harness.clock.advance(1);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  assert.equal(harness.promoteCalls[0].at, 120000);
  harness.delivery.dispose();
});

test("settingsChanged: shrinking 600s→30s applies immediately when the new deadline is already reached", async () => {
  const harness = createHarness({ settings: { notificationForceWaitSeconds: 600 } });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() })] });
  await flush();
  harness.clock.advance(30000); // past the new 30s deadline, far before the old 600s one
  await flush();
  assert.equal(harness.promoteCalls.length, 0, "old 600s timer has not fired");
  harness.values.notificationForceWaitSeconds = 30;
  harness.delivery.settingsChanged();
  await flush();
  harness.clock.advance(0);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  assert.equal(harness.promoteCalls[0].at, 30000, "the interrupt happens at the moment the setting shrinks, not at 600s");
  harness.delivery.dispose();
});

test("settingsChanged: shrinking the wait re-arms the remaining time when not yet due", async () => {
  const harness = createHarness({ settings: { notificationForceWaitSeconds: 600 } });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() })] });
  await flush();
  harness.clock.advance(10000);
  harness.values.notificationForceWaitSeconds = 120;
  harness.delivery.settingsChanged();
  await flush();
  harness.clock.advance(109999);
  await flush();
  assert.equal(harness.promoteCalls.length, 0);
  harness.clock.advance(1);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  assert.equal(harness.promoteCalls[0].at, 120000);
  harness.delivery.dispose();
});

test("settingsChanged: a promote backoff timer is also cleared when delivery is disabled", async () => {
  const harness = createHarness({
    promote: async (agentId, messageId, behavior) => {
      harness.promoteCalls.push({ agentId, messageId, behavior, at: harness.clock.now() });
      throw new Error("daemon timeout");
    },
  });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(harness.promoteCalls.length, 1);
  assert.ok(harness.clock.pending() > 0, "a retry backoff timer is pending");
  harness.values.notificationDeliveryEnabled = false;
  harness.delivery.settingsChanged();
  await flush();
  assert.equal(harness.clock.pending(), 0, "disabling clears the retry backoff timer too");
  harness.clock.advance(BACKOFF * 2);
  await flush();
  assert.equal(harness.promoteCalls.length, 1, "no retry after delivery was disabled");
  harness.delivery.dispose();
});

test("settingsChanged: an idle controller keeps no delivery timers", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  controller.reg.registered = true;
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await flush();
  await harness.fireHook("agent.turn.after", { agent: { id: "agent-1" }, turnId: "t", outcome: { kind: "completed" } });
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.delivery.settingsChanged();
  await flush();
  assert.equal(harness.clock.pending(), 0);
  harness.clock.advance(200000);
  await flush();
  assert.equal(harness.promoteCalls.length, 0);
  harness.delivery.dispose();
});

// ---- CH-D1: refresh opens attach immediately; normal opens still wait for turn.before ----

test("a refresh open (immediateAttach) subscribes at once and delivers within the current turn", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  controller.reg.registered = true; // a refresh replays an already-registered session
  controller.setLiveStatus("running"); // G1-00: refresh authoritatively confirms running
  harness.delivery.trackController("agent-1", harness.paseo, { immediateAttach: true });
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1, "refresh attaches without waiting for turn.before");
  assert.equal(controller.listeners().queue, 1);
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  harness.delivery.dispose();
});

test("a normal open never attaches early even when the agent happens to be registered", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  controller.reg.registered = true;
  harness.delivery.trackController("agent-1", harness.paseo);
  await flush();
  assert.equal(controller.counters.queueSubscribe, 0, "first open must stay register-only (no v0.4.2 regression)");
  assert.deepEqual(harness.refCalls, []);
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1, "turn.before attaches as before");
  harness.delivery.dispose();
});

test("immediateAttach is idempotent with a following turn.before", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  controller.reg.registered = true;
  harness.delivery.trackController("agent-1", harness.paseo, { immediateAttach: true });
  await flush();
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1);
  harness.delivery.dispose();
});

test("a failed refresh attach recovers through the fixed backoff (no tight loop, no permanent blindness)", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  controller.reg.registered = false; // pathological: refresh replay before registration
  harness.delivery.trackController("agent-1", harness.paseo, { immediateAttach: true });
  await flush();
  assert.equal(controller.listeners().queue, 0, "failed attach is torn down");
  assert.ok(harness.clock.pending() > 0, "an attach backoff timer is armed");
  controller.reg.registered = true;
  harness.clock.advance(ATTACH_BACKOFF - 1);
  await flush();
  assert.equal(controller.listeners().queue, 0);
  harness.clock.advance(1);
  await flush();
  assert.equal(controller.listeners().queue, 1, "re-attached after the backoff");
  harness.delivery.dispose();
});

test("a refresh open attaches a controller that is registered but not yet attached", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  // First open recorded the controller; turn.before has not fired, so it is still unattached.
  harness.track("agent-1");
  await flush();
  assert.equal(controller.counters.queueSubscribe, 0, "first open stays register-only");
  // The session is in fact registered and its turn already running when the refresh replay arrives.
  controller.reg.registered = true;
  controller.setLiveStatus("running"); // G1-00: refresh authoritatively confirms running
  harness.delivery.trackController("agent-1", harness.paseo, { immediateAttach: true });
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1, "immediateAttach must attach the pending controller, not early-return");
  assert.equal(controller.listeners().queue, 1);
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "the running turn is covered without waiting for the next turn.before");
  harness.delivery.dispose();
});

test("immediateAttach on an already-attached controller does not double-subscribe", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  harness.delivery.trackController("agent-1", harness.paseo, { immediateAttach: true });
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1, "attach stays idempotent through the registered-state path");
  assert.equal(controller.listeners().queue, 1);
  harness.delivery.dispose();
});

test("a repeated normal open still leaves a pending controller unattached", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  controller.reg.registered = true;
  harness.track("agent-1");
  await flush();
  harness.delivery.trackController("agent-1", harness.paseo); // no immediateAttach
  await flush();
  assert.equal(controller.counters.queueSubscribe, 0, "only an immediateAttach replay may attach a pending controller");
  assert.deepEqual(harness.refCalls, []);
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1, "turn.before still attaches as before");
  harness.delivery.dispose();
});

test("a failed immediate attach on a pending controller recovers through the fixed backoff", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  // Pathological: the refresh replay arrives before daemon registration completed.
  harness.delivery.trackController("agent-1", harness.paseo, { immediateAttach: true });
  await flush();
  assert.equal(controller.listeners().queue, 0, "failed attach is torn down");
  assert.ok(harness.clock.pending() > 0, "an attach backoff timer is armed");
  controller.reg.registered = true;
  harness.clock.advance(ATTACH_BACKOFF - 1);
  await flush();
  assert.equal(controller.listeners().queue, 0, "no re-attach before the backoff elapses");
  harness.clock.advance(1);
  await flush();
  assert.equal(controller.listeners().queue, 1, "re-attached after the backoff");
  harness.delivery.dispose();
});

// ---- v0.5.3: force-timer early-fire / dropped-chain / invalid-timestamp boundaries ----

test("force deadline ignores already-attempted items still sitting in the local snapshot", async () => {
  const harness = createHarness(); // 120s force wait
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  // "a" stays queued in the local snapshot until the daemon dispatches it; "b" arrives later.
  controller.emitQueue({ held: false, items: [
    qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() }),
    qItem("b", { seq: 2, enqueuedAt: new Date(90000).toISOString() }),
  ] });
  await flush();
  // Old code measured the deadline from the attempted "a" (0 + 120s) and fired 30s after "b"
  // arrived; the remaining candidate must get its OWN full wait measured from its enqueuedAt.
  harness.clock.advance(120000 - GRACE); // t = 120000
  await flush();
  assert.equal(interrupts(harness).length, 1, "no early force off an attempted item's timestamp");
  harness.clock.advance(90000); // t = 210000 = b.enqueuedAt + 120s
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a", "b"]);
  assert.equal(interrupts(harness)[1].at, 210000);
  harness.delivery.dispose();
});

test("force firing during an in-flight promote neither tight-loops nor drops the remaining chain", async () => {
  let resolvePromote;
  let calls = 0;
  const harness = createHarness({
    settings: { notificationForceWaitSeconds: 10 },
    promote: async (agentId, messageId, behavior) => {
      harness.promoteCalls.push({ agentId, messageId, behavior, at: harness.clock.now() });
      calls++;
      if (calls === 1) return new Promise((resolve) => { resolvePromote = resolve; });
      return { promoted: true };
    },
  });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [
    qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() }),
    qItem("b", { seq: 2, enqueuedAt: new Date(6000).toISOString() }),
  ] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap()); // promotes the largest seq ("b") and hangs
  await flush();
  assert.equal(harness.promoteCalls.length, 1);
  harness.clock.advance(10000 - GRACE); // t = 10000: the force deadline fires while busy
  await flush();
  assert.equal(harness.promoteCalls.length, 1, "no second promote while the first is in flight");
  assert.equal(harness.clock.pending(), 0, "no zero-delay re-fire loop while busy");
  // R133 CHO-O1: a later candidate c (seq 3 > targetSeq 2) arrives in a fresh snapshot while the
  // promote of b is still in flight. Once b succeeds the released prefix {a,b} is retired locally,
  // and c is the remaining chain that must still be promoted by its own force deadline.
  controller.emitQueue({ held: false, items: [
    qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() }),
    qItem("b", { seq: 2, enqueuedAt: new Date(6000).toISOString() }),
    qItem("c", { seq: 3, enqueuedAt: new Date(6000).toISOString() }),
  ] });
  await flush();
  resolvePromote({ promoted: true });
  await flush();
  // The settle path re-evaluates: earlier prefix items "a"/"b" are retired, while "c" keeps its own
  // full 10s wait measured from its enqueuedAt (6000 + 10000 = 16000).
  harness.clock.advance(0);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["b"], "released prefix items a/b are never re-promoted");
  harness.clock.advance(6000); // t = 16000 = c.enqueuedAt + 10s
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["b", "c"], "the later remaining chain c is not dropped");
  assert.equal(interrupts(harness)[1].at, 16000);
  harness.delivery.dispose();
});

test("retry backoff that finds a held target re-evaluates; delivery resumes when the hold lifts", async () => {
  let calls = 0;
  const harness = createHarness({
    promote: async (agentId, messageId, behavior) => {
      harness.promoteCalls.push({ agentId, messageId, behavior, at: harness.clock.now() });
      calls++;
      if (calls === 1) throw new Error("daemon timeout");
      return { promoted: true };
    },
  });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap()); // promote throws → fixed retry backoff
  await flush();
  assert.equal(harness.promoteCalls.length, 1);
  // A user Stop holds the item before the retry fires.
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, held: true })] });
  await flush();
  harness.clock.advance(BACKOFF);
  await flush();
  assert.equal(harness.promoteCalls.length, 1, "a held target is never promoted");
  assert.equal(harness.clock.pending(), 0, "no timer stranded while everything is held");
  // The hold lifts with a fresh snapshot → the force deadline is re-armed and delivery resumes.
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(120000);
  await flush();
  assert.equal(harness.promoteCalls.length, 2, "the failed attempt plus the resumed delivery");
  assert.equal(harness.promoteCalls[1].messageId, "a");
  assert.equal(harness.promoteCalls[1].at, 120000);
  harness.delivery.dispose();
});

test("an unparseable enqueuedAt is treated as enqueued at first observation (force path)", async () => {
  const harness = createHarness({ settings: { notificationForceWaitSeconds: 30 } });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: "not-a-timestamp" })] });
  await flush();
  assert.equal(harness.clock.pending(), 1, "a real force deadline is armed from the observation time");
  harness.clock.advance(29999);
  await flush();
  assert.equal(harness.promoteCalls.length, 0, "no NaN-driven immediate fire");
  harness.clock.advance(1);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  assert.equal(interrupts(harness)[0].at, 30000);
  harness.delivery.dispose();
});

test("an unparseable enqueuedAt still delivers through a tool gap after the grace", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: "" })] });
  await flush();
  harness.clock.advance(GRACE - 1);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(harness.promoteCalls.length, 0, "the normalized timestamp still respects the grace");
  harness.clock.advance(1);
  controller.emitTimeline(toolGap("call-2"));
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  harness.delivery.dispose();
});

// ---- v0.5.4 CH-R3-2: synchronous throws while establishing subscriptions ----

test("a synchronous queue.subscribe throw does not escape attach(); attached resets and the fixed backoff re-attaches and delivers", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  controller.reg.registered = true;
  controller.reg.syncThrowQueue = 1; // assertAgentMessageQueueSupported() throws synchronously once
  // Before the fix this hook rejected: the throw escaped attach() into agent.turn.before.
  await assert.doesNotReject(
    () => harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" }),
    "a synchronous establishment throw must not escape into the lifecycle hook",
  );
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1, "the failing subscribe was attempted once");
  const counts = controller.listeners();
  assert.equal(counts.queue + counts.timeline + counts.update, 0, "nothing stays subscribed after the throw");
  assert.ok(harness.clock.pending() > 0, "the fixed-backoff re-attach is armed instead of being lost");
  harness.clock.advance(ATTACH_BACKOFF - 1);
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1, "no re-attach before the backoff elapses");
  assert.equal(controller.listeners().queue, 0);
  harness.clock.advance(1);
  await flush();
  // `attached` was reset to false: the retry could attach (a stuck `true` would have skipped it).
  assert.equal(controller.counters.queueSubscribe, 2, "exactly one re-attach after the backoff");
  assert.deepEqual(controller.listeners(), { queue: 1, timeline: 1, update: 0 }, "fully attached after the retry");
  assert.equal(harness.clock.pending(), 0, "the attach retry timer is consumed");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "delivery works normally after the recovery");
  harness.delivery.dispose();
});

test("a synchronous throw during an immediateAttach open does not fail agent.open.before and still recovers", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  controller.reg.registered = true; // a refresh replay targets an already-registered session
  controller.setLiveStatus("running"); // G1-00: refresh authoritatively confirms running after recovery
  controller.reg.syncThrowQueue = 1;
  assert.doesNotThrow(
    () => harness.delivery.trackController("agent-1", harness.paseo, { immediateAttach: true }),
    "agent.open.before must not throw when the immediate attach fails synchronously",
  );
  await flush();
  assert.deepEqual(harness.refCalls, ["agent-1"], "the controller was resolved once");
  assert.equal(controller.listeners().queue, 0, "the failed attach is torn down");
  assert.ok(harness.clock.pending() > 0, "an attach backoff timer is armed");
  harness.clock.advance(ATTACH_BACKOFF);
  await flush();
  assert.equal(controller.counters.queueSubscribe, 2, "the retry re-attached");
  assert.deepEqual(controller.listeners(), { queue: 1, timeline: 1, update: 0 });
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "the running turn is covered after recovery");
  harness.delivery.dispose();
});

test("a synchronous throw inside the attach-retry callback is contained and the backoff cycle continues", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  controller.reg.registered = true;
  controller.reg.syncThrowQueue = Number.POSITIVE_INFINITY; // every establishment throws synchronously
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1);
  let previous = controller.counters.queueSubscribe;
  for (let i = 0; i < 3; i++) {
    // clock.advance runs the retry callback synchronously: a throw here would surface as an
    // uncaught exception and fail the test (the pre-fix behaviour from the timer callback).
    harness.clock.advance(ATTACH_BACKOFF - 1);
    await flush();
    assert.equal(controller.counters.queueSubscribe, previous, "no retry before the backoff elapses");
    harness.clock.advance(1);
    await flush();
    assert.equal(controller.counters.queueSubscribe, previous + 1, "exactly one retry per backoff window");
    assert.ok(harness.clock.pending() > 0, "the next backoff is armed again (no tight loop, no give-up)");
    previous = controller.counters.queueSubscribe;
  }
  assert.equal(controller.listeners().queue + controller.listeners().timeline + controller.listeners().update, 0);
  // Stop failing: the next retry succeeds.
  controller.reg.syncThrowQueue = 0;
  harness.clock.advance(ATTACH_BACKOFF);
  await flush();
  assert.deepEqual(controller.listeners(), { queue: 1, timeline: 1, update: 0 }, "recovers once the host supports the queue again");
  harness.delivery.dispose();
});

test("a throw after a partial establishment releases the subscriptions that did register", async () => {
  // queue.subscribe fully succeeded (its cleanup is registered), then timeline.subscribe threw
  // synchronously: the already-attached queue listener must be released by the failure path.
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  controller.reg.registered = true;
  controller.reg.syncThrowTimeline = 1;
  await assert.doesNotReject(() => harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" }));
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1, "the queue subscription was attempted before the throw");
  assert.equal(controller.counters.timelineSubscribe, 1, "the throwing timeline subscribe was attempted once");
  const counts = controller.listeners();
  assert.equal(counts.queue + counts.timeline + counts.update, 0, "the partially registered queue subscription is released");
  assert.ok(harness.clock.pending() > 0, "a re-attach is scheduled");
  harness.clock.advance(ATTACH_BACKOFF);
  await flush();
  assert.deepEqual(controller.listeners(), { queue: 1, timeline: 1, update: 0 }, "exactly one attachment after recovery (no duplicate listener)");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "delivery works after the partial-establishment recovery");
  harness.delivery.dispose();
});

// ---- Relay-recovery messages (dispatch 39 rework): plugin-owned marker, no child impersonation ----

test("a running parent's recovery-marker queued item is promoted timely", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("chnotify-recovery:parent-1:123", { seq: 1, kind: "user" })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["chnotify-recovery:parent-1:123"]);
  harness.delivery.dispose();
});

test("a plain user-sourced queued item is NOT a candidate (only the recovery marker is exempt)", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("plain-user-message", { seq: 1, kind: "user" })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), [], "ordinary user items are never force-promoted");
  harness.delivery.dispose();
});

test("mixed queue: agent + recovery-marker items promote, plain user item stays excluded", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({
    held: false,
    items: [
      qItem("plain-user-message", { seq: 1, kind: "user" }),
      qItem("chnotify-recovery:parent-1:123", { seq: 2, kind: "user" }),
      qItem("agent-note", { seq: 3, kind: "agent_notification" }),
    ],
  });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  // The largest-seq eligible candidate (agent-note) is the interrupt target; promoting it sweeps the
  // earlier recovery item too. The plain user item at seq 1 is swept only as a prefix side effect of
  // promote's "send now" semantics, but it is never itself chosen as a candidate/target.
  const targets = interrupts(harness).map((c) => c.messageId);
  assert.ok(targets.includes("agent-note"), "agent item is a candidate");
  assert.ok(!targets.includes("plain-user-message"), "plain user item is never the interrupt target");
  harness.delivery.dispose();
});

test("recovery-marker item alone is chosen as the interrupt target when it is the largest eligible seq", async () => {
  const harness = createHarness();
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({
    held: false,
    items: [
      qItem("plain-user-message", { seq: 1, kind: "user" }),
      qItem("chnotify-recovery:parent-1:123", { seq: 2, kind: "user" }),
    ],
  });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["chnotify-recovery:parent-1:123"]);
  harness.delivery.dispose();
});

// ---- Dispatch 47 §2 (R1-1): attach recovery must be confirmed by ASYNC establishment results ----

test("dispatch 47: 25 async establishment failures log zero attach-recovered lines and throttle failures to 3", async () => {
  const logs = [];
  const errors = [];
  const harness = createHarness({ log: (l) => logs.push(l), logError: (l) => errors.push(l) });
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  controller.reg.registered = true;
  controller.reg.asyncFailSubscribe = 25; // rounds 1..25 fail on macrotask timers, round 26 succeeds
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await settleReal(); // failure 1 (streak 1 -> log 1)
  for (let i = 0; i < 24; i++) {
    harness.clock.advance(ATTACH_BACKOFF);
    await settleReal(); // failures 2..25
  }
  assert.equal(errors.length, 3, "failure logs throttled to streak 1, 10 and 20");
  assert.equal(
    logs.filter((l) => l.includes("attach recovered")).length,
    0,
    "no spurious attach-recovered while every round fails asynchronously",
  );
  harness.clock.advance(ATTACH_BACKOFF);
  await settleReal(); // round 26: ready AND refresh both resolve
  assert.equal(controller.listeners().queue, 1, "eventually re-attached");
  const recovered = logs.filter((l) => l.includes("attach recovered"));
  assert.equal(recovered.length, 1, "exactly one recovery line after true establishment");
  assert.match(recovered[0], /after 25 failure\(s\)/, "the recovery line reports the full streak");
  harness.delivery.dispose();
});

test("dispatch 47: a stale delayed refresh failure must not tear down a newer attach", async () => {
  const logs = [];
  const errors = [];
  const harness = createHarness({ log: (l) => logs.push(l), logError: (l) => errors.push(l) });
  const controller = harness.controller("agent-1");
  controller.reg.registered = true;
  let rejectStale;
  const stale = new Promise((_, reject) => { rejectStale = reject; });
  controller.reg.refreshGate = { promise: stale }; // generation 1's refresh stays pending
  harness.track("agent-1");
  await flush();
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await flush();
  // A live timeline error tears generation 1 down and arms the fixed-backoff re-attach.
  controller.emitTimeline({ agentId: "agent-1", event: { type: "error", error: "stream broke" } });
  await flush();
  assert.equal(errors.length, 1);
  harness.clock.advance(ATTACH_BACKOFF);
  await settleReal(); // generation 2 attaches successfully (the gate was consumed by gen 1)
  assert.equal(controller.listeners().queue, 1, "generation 2 is attached");
  // Generation 1's refresh rejection arrives AFTER generation 2 established.
  rejectStale(new Error("stale refresh failure"));
  await settleReal();
  assert.equal(controller.listeners().queue, 1, "the newer attach survives the stale rejection");
  assert.equal(errors.length, 1, "the stale rejection is not logged as a new failure");
  // Delivery still works on the surviving attach.
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "the surviving attach still delivers");
  harness.delivery.dispose();
});

// ---- Dispatch 51-A G1-02: zero unhandledRejection from the readyCheck/refresh establishment window ----

test("G1-02: synchronous refresh throw + delayed ready rejection causes zero unhandledRejection and still tears down/retries", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const harness = createHarness({ log: () => {}, logError: () => {} });
    const controller = harness.controller("agent-1");
    controller.reg.registered = true;
    controller.reg.asyncFailSubscribe = 1; // timeline.ready rejects on a macrotask
    controller.reg.syncThrowRefresh = true; // refresh throws SYNCHRONOUSLY (defensive contract)
    harness.track("agent-1");
    await flush();
    await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
    await settleReal(); // sync refresh throw tears down; delayed ready rejection lands afterwards
    assert.equal(unhandled.length, 0, "no unhandledRejection from the readyCheck window");
    assert.equal(controller.listeners().queue, 0, "torn down after the sync refresh failure");
    harness.clock.advance(ATTACH_BACKOFF);
    controller.reg.syncThrowRefresh = false; // next round succeeds
    await settleReal();
    assert.equal(controller.listeners().queue, 1, "re-attached after backoff");
    harness.delivery.dispose();
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
  }
  await settleReal();
  assert.equal(unhandled.length, 0, "no late unhandledRejection after dispose");
});

// ---- Dispatch 51-A G1-03: a stale promote continuation must not pollute/block a newer round ----

test("G1-03: a stale promote failure from a torn-down round does not block the new round's delivery", async () => {
  let promoteGate;
  const gate = new Promise((resolve) => { promoteGate = resolve; });
  let promoteCalls = 0;
  const records = [];
  const harness = createHarness({
    promote: async (agentId, messageId, behavior) => {
      records.push({ agentId, messageId, behavior });
      promoteCalls++;
      if (promoteCalls === 1) { await gate; throw new Error("stale promote boom"); }
      return { promoted: true };
    },
  });
  const controller = await runningController(harness, "agent-1");
  // Generation 1: stuck item "a" -> promote #1 in flight (gated).
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(promoteCalls, 1, "promote #1 in flight");
  // Tear generation 1 down and re-attach generation 2.
  controller.emitTimeline({ agentId: "agent-1", event: { type: "error", error: "stream broke" } });
  await flush();
  harness.clock.advance(ATTACH_BACKOFF);
  await flush();
  assert.equal(controller.listeners().queue, 1, "generation 2 attached");
  // Generation 2: a new stuck item "b" past grace (running already true from turn.before).
  controller.emitQueue({ held: false, items: [qItem("b", { seq: 2 })] });
  await flush();
  harness.clock.advance(GRACE);
  // The stale promote #1 now fails BEFORE generation 2 attempts its interrupt.
  promoteGate();
  await flush();
  controller.emitTimeline(toolGap("call-2"));
  await flush();
  const interrupts = records.filter((c) => c.behavior === "interrupt").map((c) => c.messageId);
  assert.deepEqual(
    interrupts,
    ["a", "b"],
    "the new round delivers b immediately; a stale-round retryTimer must not block it",
  );
  harness.delivery.dispose();
});

// ---- Dispatch 51-A G1-00: authoritative lifecycle hooks drive running (handle.subscribe never pushes) ----

test("G1-00: turn.before/turn.after alone drive gap and 120s force insertion (no handle.subscribe pushes)", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  harness.track("agent-1");
  await flush();
  controller.reg.registered = true;
  // No emitUpdate anywhere: only the lifecycle hooks drive running.
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1" }, turnId: "t" });
  await flush();
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "gap insertion driven by turn.before running");
  controller.emitQueue({ held: false, items: [qItem("b", { seq: 2 })] });
  await flush();
  harness.clock.advance(120000);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a", "b"], "120s force insertion driven by hooks");
  await harness.fireHook("agent.turn.after", { agent: { id: "agent-1" }, turnId: "t", outcome: { kind: "completed" } });
  controller.emitQueue({ held: false, items: [qItem("c", { seq: 3 })] });
  await flush();
  harness.clock.advance(200000);
  controller.emitTimeline(toolGap("call-2"));
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a", "b"], "turn.after stops further delivery");
  harness.delivery.dispose();
});

test("G1-00: a hot-reloaded controller entering turn.before without open.before is auto-registered and delivers", async () => {
  const harness = createHarness();
  const controller = harness.controller("agent-1");
  controller.reg.registered = true;
  // Hot reload: controllers Map is empty (no track / open.before replay). turn.before arrives directly.
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1", background: false, parentAgentId: null }, turnId: "t" });
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1, "auto-registered and attached at turn.before");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(GRACE);
  controller.emitTimeline(toolGap());
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "queued notice delivered after hot-reload auto-register");
  harness.delivery.dispose();
});

test("G1-00: worker/sub-session turn.before is never tracked or interrupted", async () => {
  const harness = createHarness();
  // Sub-session via parentAgentId: filtered at the turn.before pre-check.
  const child = harness.controller("child-1");
  child.reg.registered = true;
  await harness.fireHook("agent.turn.before", { agent: { id: "child-1", background: false, parentAgentId: "root-1" }, turnId: "t" });
  await flush();
  assert.equal(child.counters.queueSubscribe, 0, "sub-session not attached");
  assert.ok(!harness.refCalls.includes("child-1"), "sub-session never resolved");
  // Worker via label (no parentAgentId): auto-registered then untracked on the refresh labels check.
  const worker = harness.controller("worker-1");
  worker.reg.registered = true;
  worker.setLabels({ "orchestrator.role": "worker" });
  await harness.fireHook("agent.turn.before", { agent: { id: "worker-1", background: false, parentAgentId: null }, turnId: "t" });
  await flush();
  worker.emitQueue({ held: false, items: [qItem("w", { seq: 1 })] });
  await flush();
  harness.clock.advance(200000);
  worker.emitTimeline({ agentId: "worker-1", event: { type: "timeline", item: { type: "tool_call", callId: "c", name: "pwsh", status: "completed", detail: { type: "shell", command: "x" }, error: null }, provider: "antigravity" } });
  await flush();
  assert.equal(harness.promoteCalls.length, 0, "worker/sub-session never interrupted");
  harness.delivery.dispose();
});

// ---- Dispatch 65-A R2-G1-02: turn.before registers eligible roots regardless of the delivery switch ----

test("R2-G1-02: hot-reload with delivery off still registers at turn.before; mid-turn off→on forces past-due delivery without a new turn", async () => {
  const harness = createHarness({ settings: { notificationDeliveryEnabled: false } });
  const controller = harness.controller("agent-1");
  controller.reg.registered = true;
  // Hot reload: controllers Map empty; turn.before arrives directly while delivery is OFF.
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1", background: false, parentAgentId: null }, turnId: "t" });
  await flush();
  assert.equal(controller.counters.queueSubscribe, 1, "eligible root registered+attached at turn.before even while delivery is off");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() })] });
  await flush();
  harness.clock.advance(150000); // past the 120s force deadline while delivery was off
  await flush();
  assert.equal(harness.promoteCalls.length, 0, "delivery off never promotes");
  // User enables delivery mid-turn and saves; no second turn.before arrives.
  harness.values.notificationDeliveryEnabled = true;
  harness.delivery.settingsChanged();
  await flush();
  harness.clock.advance(0); // recomputed deadline already reached → immediate interrupt
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "off→on mid-turn forces the past-due queued notice without a new turn");
  harness.delivery.dispose();
});

// ---- Dispatch 100-B G1-07: worst-case timing — the queue snapshot arrives BEFORE refresh confirms identity ----
//
// Host contract (audit 98-G1 §1.1/§3, verified against the real 0.22.1 host): attach sends
// queue.subscribe → timeline.subscribe → (microtask) refresh on the SAME connection, so the queue
// snapshot normally lands BEFORE the refresh answer. agent.turn.before carries no labels
// (PluginHookAgent), so a worker / cross-host sub-session auto-registered at turn.before can only
// be untracked by the refresh label re-check. Until that confirmation, NO promote("interrupt")
// may leave the plugin — neither via the onTimeline tool-gap path nor via the onQueue force timer.
// These tests hold refresh() pending on an external gate (reg.refreshGate), push an already-stuck
// queued snapshot and a terminal tool call FIRST, and only then let refresh answer.

test("G1-07: worker queue snapshot before refresh + tool gap never promotes (worst-case timing)", async () => {
  const harness = createHarness();
  const worker = harness.controller("worker-1");
  worker.reg.registered = true;
  worker.setLabels({ "orchestrator.role": "worker" });
  let resolveRefresh;
  const gate = new Promise((resolve) => { resolveRefresh = resolve; });
  worker.reg.refreshGate = { promise: gate }; // refresh stays pending while the snapshot arrives
  await harness.fireHook("agent.turn.before", { agent: { id: "worker-1", background: false, parentAgentId: null }, turnId: "t" });
  await flush();
  assert.equal(worker.counters.queueSubscribe, 1, "attached while refresh is still pending");
  harness.clock.advance(GRACE);
  worker.emitQueue({ held: false, items: [qItem("w", { seq: 1 })] }); // snapshot BEFORE the refresh answer
  await flush();
  worker.emitTimeline({ agentId: "worker-1", event: { type: "timeline", item: { type: "tool_call", callId: "c1", name: "pwsh", status: "completed", detail: { type: "shell", command: "x" }, error: null }, provider: "antigravity" } });
  await flush();
  assert.equal(interrupts(harness).length, 0, "tool-gap path must not promote before identity is verified");
  harness.clock.advance(200000); // past the force deadline as well
  await flush();
  assert.equal(interrupts(harness).length, 0, "force-timer path must not promote before identity is verified");
  resolveRefresh({ agent: { labels: { "orchestrator.role": "worker" }, status: "running" } });
  await flush();
  assert.equal(worker.listeners().queue, 0, "refresh confirms worker -> safely untracked");
  assert.equal(harness.promoteCalls.length, 0, "zero promote across the whole worst-case window");
  harness.delivery.dispose();
});

test("G1-07: worker queue snapshot before refresh + expired force deadline never promotes", async () => {
  const harness = createHarness();
  const worker = harness.controller("worker-1");
  worker.reg.registered = true;
  worker.setLabels({ "dsh-orchestrator.role": "worker" });
  let resolveRefresh;
  const gate = new Promise((resolve) => { resolveRefresh = resolve; });
  worker.reg.refreshGate = { promise: gate };
  await harness.fireHook("agent.turn.before", { agent: { id: "worker-1", background: false, parentAgentId: null }, turnId: "t" });
  await flush();
  harness.clock.advance(GRACE);
  worker.emitQueue({ held: false, items: [qItem("w", { seq: 1 })] });
  await flush();
  // No tool gap at all: only the force deadline could fire. The item is already past grace, so
  // the old code arms a force timer that fires inside this advance — before refresh answers.
  harness.clock.advance(200000);
  await flush();
  assert.equal(interrupts(harness).length, 0, "force deadline must not fire before identity is verified");
  resolveRefresh({ agent: { labels: { "dsh-orchestrator.role": "worker" }, status: "running" } });
  await flush();
  assert.equal(worker.listeners().queue, 0, "worker untracked after the refresh label re-check");
  assert.equal(harness.promoteCalls.length, 0, "zero promote across the whole worst-case window");
  harness.delivery.dispose();
});

test("G1-07: cross-host sub-session (parent label only) snapshot before refresh never promotes", async () => {
  const harness = createHarness();
  const child = harness.controller("child-1");
  child.reg.registered = true;
  // The hook payload has NO parentAgentId (parent lives on another host); only the refresh
  // labels re-check can reveal the paseo.parent-agent-id label.
  child.setLabels({ "paseo.parent-agent-id": "root-on-other-host" });
  let resolveRefresh;
  const gate = new Promise((resolve) => { resolveRefresh = resolve; });
  child.reg.refreshGate = { promise: gate };
  await harness.fireHook("agent.turn.before", { agent: { id: "child-1", background: false, parentAgentId: null }, turnId: "t" });
  await flush();
  harness.clock.advance(GRACE);
  child.emitQueue({ held: false, items: [qItem("c", { seq: 1 })] });
  await flush();
  child.emitTimeline({ agentId: "child-1", event: { type: "timeline", item: { type: "tool_call", callId: "c1", name: "pwsh", status: "completed", detail: { type: "shell", command: "x" }, error: null }, provider: "antigravity" } });
  await flush();
  harness.clock.advance(200000);
  await flush();
  assert.equal(harness.promoteCalls.length, 0, "sub-session never interrupted before identity verification");
  resolveRefresh({ agent: { labels: { "paseo.parent-agent-id": "root-on-other-host" }, status: "running" } });
  await flush();
  assert.equal(child.listeners().queue, 0, "refresh confirms parent label -> untracked");
  harness.delivery.dispose();
});

test("G1-07: true root defers delivery until refresh confirms identity, then delivers the past-due item", async () => {
  const harness = createHarness();
  const root = harness.controller("agent-1");
  root.reg.registered = true;
  root.setLiveStatus("running");
  let resolveRefresh;
  const gate = new Promise((resolve) => { resolveRefresh = resolve; });
  root.reg.refreshGate = { promise: gate };
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1", background: false, parentAgentId: null }, turnId: "t" });
  await flush();
  harness.clock.advance(200000); // item enqueued at epoch 0 is stuck AND past the force deadline
  root.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  root.emitTimeline(toolGap());
  await flush();
  assert.equal(interrupts(harness).length, 0, "even a true root waits for the refresh identity confirmation");
  resolveRefresh({ agent: { labels: {}, status: "running" } });
  await flush(); // verifiedRoot -> evaluate -> force deadline already past -> delay 0
  harness.clock.advance(0);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "delivered immediately after identity confirmation");
  harness.delivery.dispose();
});

test("G1-07: settingsChanged during pending refresh cannot force delivery before identity confirmation", async () => {
  const harness = createHarness();
  const root = harness.controller("agent-1");
  root.reg.registered = true;
  root.setLiveStatus("running");
  let resolveRefresh;
  const gate = new Promise((resolve) => { resolveRefresh = resolve; });
  root.reg.refreshGate = { promise: gate };
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1", background: false, parentAgentId: null }, turnId: "t" });
  await flush();
  harness.clock.advance(200000);
  root.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.delivery.settingsChanged(); // settings save recomputes the force deadline mid-verification
  harness.clock.advance(0);
  await flush();
  assert.equal(interrupts(harness).length, 0, "settings recompute is gated by verifiedRoot too");
  resolveRefresh({ agent: { labels: {}, status: "running" } });
  await flush();
  harness.clock.advance(0);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "after confirmation the past-due item delivers");
  harness.delivery.dispose();
});

test("G1-07: re-attach after subscription failure re-gates delivery until refresh re-confirms identity", async () => {
  const harness = createHarness();
  const root = harness.controller("agent-1");
  root.reg.registered = true;
  root.setLiveStatus("running");
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1", background: false, parentAgentId: null }, turnId: "t" });
  await flush(); // generation 1 refresh resolves -> identity verified
  root.emitTimeline({ agentId: "agent-1", event: { type: "error", error: "stream broke" } });
  await flush(); // teardown: the reconnect must re-verify, not inherit the old confirmation
  let resolveRefresh;
  const gate = new Promise((resolve) => { resolveRefresh = resolve; });
  root.reg.refreshGate = { promise: gate };
  harness.clock.advance(ATTACH_BACKOFF);
  await flush();
  assert.equal(root.counters.queueSubscribe, 2, "re-attached with refresh pending");
  harness.clock.advance(200000);
  root.emitQueue({ held: false, items: [qItem("b", { seq: 2 })] });
  await flush();
  root.emitTimeline(toolGap("call-2"));
  await flush();
  assert.equal(interrupts(harness).length, 0, "reconnect must re-verify identity before delivering");
  resolveRefresh({ agent: { labels: {}, status: "running" } });
  await flush();
  harness.clock.advance(0);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["b"], "delivers after re-confirmation");
  harness.delivery.dispose();
});

test("G1-CHO-04: handle.refresh() returning null fails closed (never sets verifiedRoot or promotes on tool gap / force deadline)", async () => {
  const harness = createHarness();
  const suspect = harness.controller("suspect-1");
  suspect.reg.registered = true;
  suspect.reg.nullRefresh = true;
  let resolveRefresh;
  const gate = new Promise((resolve) => { resolveRefresh = resolve; });
  suspect.reg.refreshGate = { promise: gate };
  await harness.fireHook("agent.turn.before", { agent: { id: "suspect-1", background: false, parentAgentId: null }, turnId: "t" });
  await flush();
  harness.clock.advance(GRACE);
  suspect.emitQueue({ held: false, items: [qItem("q1", { seq: 1 })] });
  await flush();
  resolveRefresh(null);
  await flush();
  suspect.emitTimeline(toolGap("c1"));
  await flush();
  harness.clock.advance(200000);
  await flush();
  assert.equal(interrupts(harness).length, 0, "null refresh must never open verifiedRoot or promote");
  assert.equal(suspect.listeners().queue, 0, "null refresh must tear down subscriptions and retry fail-closed");
  harness.delivery.dispose();
});

test("G1-CHO-04: handle.refresh() returning { agent: null } fails closed and recovers once a later refresh returns a valid root snapshot", async () => {
  const harness = createHarness();
  const root = harness.controller("agent-1");
  root.reg.registered = true;
  root.setLiveStatus("running");
  let resolveRefresh;
  const gate = new Promise((resolve) => { resolveRefresh = resolve; });
  root.reg.refreshGate = { promise: gate };
  await harness.fireHook("agent.turn.before", { agent: { id: "agent-1", background: false, parentAgentId: null }, turnId: "t" });
  await flush();
  resolveRefresh({ agent: null });
  await flush();
  assert.equal(root.listeners().queue, 0, "missing agent snapshot must tear down fail-closed");
  assert.equal(interrupts(harness).length, 0);
  // Fixed backoff triggers a re-attach whose default refresh returns a valid root snapshot.
  harness.clock.advance(ATTACH_BACKOFF);
  await flush();
  assert.equal(root.counters.queueSubscribe, 2, "re-attaches after backoff");
  harness.clock.advance(200000);
  root.emitQueue({ held: false, items: [qItem("a", { seq: 1 })] });
  await flush();
  harness.clock.advance(0);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "delivers once refresh returns a real root snapshot");
  harness.delivery.dispose();
});

// ---- Dispatch 240-L: delivery is enabled only when settings are ready (null = loading/invalid) ----

test("240-L readiness: null settings never arm a timer or interrupt overdue items and tool gaps, while registration/attach still happens; ready applies immediately", async () => {
  let current = null;
  const harness = createHarness({ getSettings: () => current });
  const controller = await runningController(harness, "agent-1");
  assert.equal(controller.counters.queueSubscribe, 1, "registration and subscription attach are lifecycle facts, independent of readiness");
  assert.equal(controller.counters.timelineSubscribe, 1);
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() })] });
  await flush();
  harness.clock.advance(200000);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(harness.clock.pending(), 0, "not-ready settings arm no delivery timer");
  assert.equal(harness.promoteCalls.length, 0, "an overdue item plus a tool gap never interrupts while settings are not ready");
  assert.equal(controller.listeners().queue, 1, "subscriptions stay attached while not ready");
  assert.equal(controller.listeners().timeline, 1);
  current = { notificationDeliveryEnabled: true, notificationForceWaitSeconds: 120 };
  harness.delivery.settingsChanged();
  await flush();
  assert.ok(harness.clock.pending() > 0, "becoming ready recomputes and arms the deadline immediately");
  harness.clock.advance(0);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"], "the past-due item interrupts as soon as real settings are applied");
  harness.delivery.dispose();
});

test("240-L readiness: a ready 3600s wait is measured from enqueuedAt and does not interrupt at 120s", async () => {
  let current = null;
  const harness = createHarness({ getSettings: () => current });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("long", { seq: 1, enqueuedAt: new Date(0).toISOString() })] });
  await flush();
  current = { notificationDeliveryEnabled: true, notificationForceWaitSeconds: 3600 };
  harness.delivery.settingsChanged();
  await flush();
  harness.clock.advance(120000);
  await flush();
  assert.equal(harness.promoteCalls.length, 0, "the 120s schema default must not fire when the saved wait is 3600s");
  harness.clock.advance(3600000 - 120000 - 1);
  await flush();
  assert.equal(harness.promoteCalls.length, 0, "still not due one millisecond before enqueuedAt + 3600s");
  harness.clock.advance(1);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["long"]);
  assert.equal(harness.promoteCalls[0].at, 3600000, "forced exactly at enqueuedAt + 3600s");
  harness.delivery.dispose();
});

test("240-L readiness: ready but delivery disabled never arms a timer or interrupts overdue items/tool gaps, while registration/attach continues", async () => {
  let current = { notificationDeliveryEnabled: false, notificationForceWaitSeconds: 30 };
  const harness = createHarness({ getSettings: () => current });
  const controller = await runningController(harness, "agent-1");
  assert.equal(controller.counters.queueSubscribe, 1);
  assert.equal(controller.counters.timelineSubscribe, 1);
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() })] });
  await flush();
  harness.clock.advance(200000);
  controller.emitTimeline(toolGap());
  await flush();
  assert.equal(harness.clock.pending(), 0);
  assert.equal(harness.promoteCalls.length, 0, "a saved disabled switch is respected even for an overdue item");
  harness.delivery.dispose();
});

test("240-L readiness: a ready switch saved before disable-to-enable still recomputes correctly (null -> disabled -> enabled)", async () => {
  let current = null;
  const harness = createHarness({ getSettings: () => current });
  const controller = await runningController(harness, "agent-1");
  controller.emitQueue({ held: false, items: [qItem("a", { seq: 1, enqueuedAt: new Date(0).toISOString() })] });
  await flush();
  current = { notificationDeliveryEnabled: false, notificationForceWaitSeconds: 30 };
  harness.delivery.settingsChanged();
  await flush();
  harness.clock.advance(200000);
  await flush();
  assert.equal(harness.promoteCalls.length, 0, "ready+disabled from a not-ready start never interrupts");
  current = { notificationDeliveryEnabled: true, notificationForceWaitSeconds: 30 };
  harness.delivery.settingsChanged();
  await flush();
  harness.clock.advance(0);
  await flush();
  assert.deepEqual(interrupts(harness).map((c) => c.messageId), ["a"]);
  harness.delivery.dispose();
});
