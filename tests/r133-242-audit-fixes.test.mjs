import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostLoadReminder } from "../server/host-load-reminder.ts";
import {
  REQUIREMENT_WAKE_PROJECTION_METADATA_KEY,
  REQUIREMENT_WAKE_LEASE_METADATA_KEY,
  REQUIREMENT_WAKE_PROJECTION_SCHEMA,
  REQUIREMENT_WAKE_PROJECTION_CAPABILITIES,
} from "../shared/requirement-wake.ts";
import { createNotificationDelivery } from "../server/notification-delivery.ts";
import { buildHostTelemetrySignal } from "../server/host-telemetry.ts";
import {
  HOST_TELEMETRY_METADATA_KEY,
  createWorkspaceMetadataTelemetryTransport,
} from "../server/telemetry-transport.ts";

/**
 * Dispatch 242-CHO-r133: one-round root-cause fixes for the three actionable findings of the
 * independent read-only deep audit of cross-host-orchestrator v0.9.0 (a54f1a3):
 *   - CHO-S1: bounded concurrent controller refresh (no global freeze behind one hung controller).
 *   - CHO-O1: a successful promote(targetSeq) retires the whole local seq <= targetSeq prefix.
 *   - CHO-O2: telemetry carrier workspaceId is cached per normalized preferredDirectory.
 * Every scenario below must fail on the unmodified a54f1a3 production code first.
 */

const BASE = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const flush = async (rounds = 24) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createClock(start = BASE) {
  let current = start;
  let nextId = 1;
  const timers = new Map();
  const created = [];
  const cleared = [];
  return {
    now: () => current,
    setTimer: (callback, ms) => {
      const id = nextId++;
      const delay = Math.max(0, ms);
      const timer = { callback, at: current + delay, id, ms: delay, createdAt: current };
      timers.set(id, timer);
      created.push({ id, ms: delay, createdAt: current, dueAt: timer.at });
      return id;
    },
    clearTimer: (id) => {
      cleared.push(id);
      timers.delete(id);
    },
    advance: (ms) => {
      const target = current + ms;
      for (;;) {
        let earliest = null;
        for (const timer of timers.values()) {
          if (timer.at <= target && (earliest === null || timer.at < earliest.at || (timer.at === earliest.at && timer.id < earliest.id))) {
            earliest = timer;
          }
        }
        if (!earliest) break;
        current = earliest.at;
        timers.delete(earliest.id);
        earliest.callback();
      }
      current = target;
    },
    pending: () => timers.size,
    active: () => Array.from(timers.values()).map((timer) => ({ ...timer })),
    created,
    cleared,
  };
}

/* --------------------------------------------------------------------------------------------- */
/* CHO-S1: bounded concurrent managed-controller refresh                                          */
/* --------------------------------------------------------------------------------------------- */

function target(label, serverId) {
  return { label, serverId, os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" };
}

function reminderSettings() {
  return {
    enabled: true,
    targetHosts: [target("家-pc", "srv-home"), target("公司-pc", "srv-company")],
    pathMappings: [],
    notificationDeliveryEnabled: false,
    notificationForceWaitSeconds: 120,
  };
}

function wakeProjection(overrides = {}) {
  return {
    schema: REQUIREMENT_WAKE_PROJECTION_SCHEMA,
    instanceId: "sw-r133",
    seq: 1,
    publishedAt: BASE - 1000,
    validUntil: BASE + 899_000,
    capabilities: [...REQUIREMENT_WAKE_PROJECTION_CAPABILITIES],
    hasDispatchableWork: true,
    emptyIds: ["R133"],
    emptyWakeEligible: true,
    fingerprint: "fp-r133",
    ...overrides,
  };
}

function validControllerMetadata(overrides = {}) {
  return {
    "session-workbench-goal": { id: "goal-r133", status: "active" },
    [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: wakeProjection(overrides),
  };
}

function admittedHost(serverId = "srv-home", label = "家-pc") {
  return {
    serverId,
    label,
    online: true,
    reachable: true,
    runningCount: 0,
    truncated: false,
    elasticState: "open",
    telemetryStatus: "valid",
    taskWeight: "heavy",
    admitted: true,
    eligible: true,
    capacityAdmitted: true,
    rank: 1,
    reason: "可承接(净余6.4核/24.0GB)",
  };
}

function makeAdmittedSnapshot(evaluations = [admittedHost()]) {
  const admitted = evaluations.filter((host) => host.admitted === true);
  const hosts = evaluations.map((host) => ({
    label: host.label,
    serverId: host.serverId,
    online: true,
    reachable: true,
    status: "ok",
    runningCount: host.runningCount,
    idleCount: 0,
    totalRunningCount: host.runningCount,
    controllerRunningCount: 0,
    truncated: false,
    elasticState: host.elasticState,
    telemetryStatus: host.telemetryStatus,
    reason: host.reason,
    admitted: host.admitted,
    taskWeight: host.taskWeight,
  }));
  return {
    generatedAt: iso(BASE),
    source: "live",
    onlineRegisteredCount: hosts.length,
    reachableRegisteredCount: hosts.length,
    completeRegisteredCount: hosts.length,
    hosts,
    recommendedTargets: admitted.map((host) => ({ label: host.label, serverId: host.serverId, runningCount: host.runningCount })),
    idleTargets: [],
    lowLoadTargets: admitted.map((host) => ({ label: host.label, serverId: host.serverId, runningCount: host.runningCount })),
    canAcceptTargets: admitted.map((host) => ({ label: host.label, serverId: host.serverId, runningCount: host.runningCount })),
    hasSlack: false,
    loadGap: 0,
    controllerRunningSignature: "",
    controllerSignatures: {},
    imbalanced: false,
    imbalanceKind: null,
    warnings: [],
    recommendedOrder: admitted,
    dispatchOrder: admitted,
    elasticSummary: "[弹性调度] R133 测试快照",
    elasticSchedule: {
      now: BASE,
      taskWeight: "heavy",
      requireLocal: false,
      hosts: evaluations,
      recommendedOrder: admitted,
      recommended: admitted,
      order: admitted,
      recommendedServerIds: admitted.map((host) => host.serverId),
      reasonCodes: Object.fromEntries(evaluations.map((host) => [host.serverId, host.reason])),
      summary: "[弹性调度] R133 测试快照",
    },
  };
}

function createReminderWorld(options = {}) {
  const clock = createClock(BASE);
  const metadata = new Map();
  const handles = new Map();
  const writes = [];
  const sends = [];
  const snapshotCalls = [];
  const refreshCalls = new Map();
  const logs = { log: [], logError: [] };
  const settings = reminderSettings();
  const snapshot = makeAdmittedSnapshot();

  function ensureAgent(agentId, init = {}) {
    if (handles.has(agentId)) return handles.get(agentId);
    metadata.set(agentId, validControllerMetadata());
    const handle = {
      id: agentId,
      status: "idle",
      current: () => ({ id: agentId, status: "idle", metadata: metadata.get(agentId), labels: {} }),
      refresh: () => {
        refreshCalls.set(agentId, (refreshCalls.get(agentId) ?? 0) + 1);
        if (init.hangRefresh === true) return new Promise(() => {});
        if (init.refreshError) return Promise.reject(init.refreshError);
        return Promise.resolve({
          agent: {
            id: agentId,
            status: "idle",
            metadata: metadata.get(agentId),
            labels: {},
            nextTurnPending: false,
            activeTurn: null,
            pendingPermissions: [],
            archivedAt: null,
          },
        });
      },
      setMetadata: async (patch) => {
        const at = clock.now();
        writes.push({ agentId, patch: structuredClone(patch), at });
        const next = { ...(metadata.get(agentId) ?? {}) };
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) delete next[key];
          else next[key] = structuredClone(value);
        }
        metadata.set(agentId, next);
        return next;
      },
      queue: { withdraw: async () => ({ withdrawn: true }) },
      send: async (text, sendOptions) => {
        sends.push({ agentId, text, options: sendOptions, at: clock.now() });
      },
    };
    handles.set(agentId, handle);
    return handle;
  }
  for (const agentId of options.agentIds ?? []) ensureAgent(agentId);
  const paseo = { agents: { ref: (agentId) => handles.get(agentId) }, id: "paseo-r133" };
  const reminderOptions = {
    service: {
      getSnapshot: async (p, opts) => {
        snapshotCalls.push({ paseo: p, opts });
        return snapshot;
      },
    },
    getSettings: () => settings,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: (line) => logs.log.push(line),
    logError: (line) => logs.logError.push(line),
    requirementLeaseInstanceId: "cho-r133-test",
    sendReminder: async (p, agentId, text, meta) => {
      sends.push({ agentId, text, meta, at: clock.now() });
      return { outcome: "sent" };
    },
  };
  if (options.controllerRefreshTimeoutMs !== undefined) reminderOptions.controllerRefreshTimeoutMs = options.controllerRefreshTimeoutMs;
  if (options.readController) reminderOptions.readController = options.readController;
  const reminder = createHostLoadReminder(reminderOptions);
  return {
    clock,
    metadata,
    handles,
    writes,
    sends,
    snapshotCalls,
    refreshCalls,
    logs,
    paseo,
    reminder,
    ensureAgent,
    async settle(rounds = 6) {
      for (let i = 0; i < rounds; i += 1) {
        await flush(24);
        clock.advance(0);
        await flush(24);
      }
    },
    dispose() {
      reminder.dispose();
    },
  };
}

function healthyReadResult(agentId, metadata) {
  return {
    ok: true,
    metadata,
    agent: {
      status: "idle",
      metadata,
      nextTurnPending: false,
      activeTurn: null,
      pendingPermissions: [],
      archivedAt: null,
      id: agentId,
    },
  };
}

test("R133 CHO-S1: a hung default controller refresh times out at the 5000ms plugin bound and healthy peers still refresh leases and wake", async () => {
  const world = createReminderWorld({ agentIds: ["ctrl-hung", "ctrl-healthy"] });
  // Make the hung controller's public handle.refresh() never settle.
  const hungHandle = world.handles.get("ctrl-hung");
  hungHandle.refresh = () => {
    world.refreshCalls.set("ctrl-hung", (world.refreshCalls.get("ctrl-hung") ?? 0) + 1);
    return new Promise(() => {});
  };
  try {
    world.reminder.onVerified("ctrl-hung", world.paseo);
    world.reminder.onVerified("ctrl-healthy", world.paseo);
    world.clock.advance(0);
    await flush(40);

    assert.equal(world.refreshCalls.get("ctrl-hung"), 1, "the hung controller refresh was started");
    assert.equal(world.refreshCalls.get("ctrl-healthy"), 1, "the healthy controller refresh starts concurrently instead of waiting behind the hung one");
    assert.equal(world.sends.length, 0, "no wake is granted while the hung refresh is still pending inside the bounded window");
    const timeoutTimers = world.clock.created.filter((timer) => timer.ms === 5000);
    assert.equal(timeoutTimers.length, 2, "each default refresh arms a 5000ms timeout timer");
    assert.equal(world.clock.active().filter((timer) => timer.ms === 5000).length, 1, "the healthy refresh cleared its own timeout timer in finally");

    world.clock.advance(4999);
    await flush(30);
    assert.equal(world.sends.length, 0, "the default plugin timeout must not fire before 5000ms");

    world.clock.advance(1);
    await world.settle();

    assert.deepEqual(world.sends.map((send) => send.agentId), ["ctrl-healthy"], "the healthy peer is woken after the hung refresh degrades");
    const diagnostics = world.reminder.getDiagnostics();
    assert.equal(diagnostics.controllers.find((controller) => controller.agentId === "ctrl-hung")?.projectionStatus, "unknown");
    assert.equal(diagnostics.controllers.find((controller) => controller.agentId === "ctrl-healthy")?.projectionStatus, "valid");
    assert.equal(diagnostics.grantSeq, 1);
    assert.equal(diagnostics.lease?.agentId, "ctrl-healthy");
    assert.ok(world.snapshotCalls.length >= 1, "target scanning still ran after the degraded timeout");
    const leaseWrites = world.writes.filter(
      (write) => write.agentId === "ctrl-healthy" && Object.prototype.hasOwnProperty.call(write.patch, REQUIREMENT_WAKE_LEASE_METADATA_KEY) && write.patch[REQUIREMENT_WAKE_LEASE_METADATA_KEY] !== null,
    );
    assert.ok(leaseWrites.length >= 1, "the healthy controller's SW yield lease was synced");
    assert.equal(
      world.writes.some((write) => write.agentId === "ctrl-hung" && Object.prototype.hasOwnProperty.call(write.patch, REQUIREMENT_WAKE_LEASE_METADATA_KEY) && write.patch[REQUIREMENT_WAKE_LEASE_METADATA_KEY] !== null),
      false,
      "a metadata-unavailable controller never receives a yield lease",
    );
    assert.equal(world.clock.active().filter((timer) => timer.ms === 5000).length, 0, "the timed-out refresh timer is cleared, zero timeout timers leak");
  } finally {
    world.dispose();
  }
});

test("R133 CHO-S1: timed-out refreshes absorb late resolve and reject with zero unhandledRejection and clear every timeout timer", async () => {
  const readCalls = [];
  const gates = new Map([
    ["late-resolve", createDeferred()],
    ["late-reject", createDeferred()],
  ]);
  const world = createReminderWorld({
    agentIds: ["late-resolve", "late-reject"],
    controllerRefreshTimeoutMs: 37,
    readController: (_paseo, agentId) => {
      readCalls.push(agentId);
      return gates.get(agentId).promise;
    },
  });
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    world.reminder.onVerified("late-resolve", world.paseo);
    world.reminder.onVerified("late-reject", world.paseo);
    world.clock.advance(0);
    await flush(40);

    assert.deepEqual([...readCalls].sort(), ["late-reject", "late-resolve"], "both injected refreshes start concurrently");
    const timeoutTimers = world.clock.created.filter((timer) => timer.ms === 37);
    assert.equal(timeoutTimers.length, 2, "the injectable controllerRefreshTimeoutMs=37ms arms one timer per in-flight refresh");
    assert.equal(world.clock.active().filter((timer) => timer.ms === 37).length, 2, "both timeout timers are pending while the refreshes hang");

    world.clock.advance(37);
    await world.settle();
    for (const timer of timeoutTimers) {
      assert.ok(world.clock.cleared.includes(timer.id), `timeout timer ${timer.id} was cleared`);
    }
    assert.equal(world.clock.active().filter((timer) => timer.ms === 37).length, 0, "zero timeout timer leaks after firing");
    const afterTimeout = world.reminder.getDiagnostics();
    assert.deepEqual(afterTimeout.controllers.map((controller) => controller.projectionStatus), ["unknown", "unknown"], "both timed-out controllers degrade to metadata_unavailable");
    assert.equal(world.sends.length, 0, "a timed-out controller is never woken");

    gates.get("late-resolve").resolve(healthyReadResult("late-resolve", validControllerMetadata()));
    gates.get("late-reject").reject(new Error("late daemon failure C:\\Users\\alice\\secret token=abc123"));
    await flush(40);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await flush(20);

    assert.equal(unhandled.length, 0, "late resolve/reject after timeout cause zero unhandledRejection");
    const afterLate = world.reminder.getDiagnostics();
    assert.deepEqual(afterLate.controllers.map((controller) => controller.projectionStatus), ["unknown", "unknown"], "late settlements never resurrect a timed-out controller");
    assert.equal(world.sends.length, 0);
    assert.equal(world.clock.active().filter((timer) => timer.ms === 37).length, 0);
  } finally {
    world.dispose();
    gates.get("late-resolve").resolve(null);
    gates.get("late-reject").resolve({ ok: false });
    process.off("unhandledRejection", onUnhandled);
    await flush(10);
  }
});

test("R133 CHO-S1: healthy refreshes run concurrently, clear timeout timers in finally, and apply in registration order regardless of completion order", async () => {
  const readCalls = [];
  const gates = new Map([
    ["ctrl-a", createDeferred()],
    ["ctrl-b", createDeferred()],
  ]);
  const world = createReminderWorld({
    agentIds: ["ctrl-a", "ctrl-b"],
    controllerRefreshTimeoutMs: 41,
    readController: (_paseo, agentId) => {
      readCalls.push(agentId);
      return gates.get(agentId).promise;
    },
  });
  try {
    world.reminder.onVerified("ctrl-a", world.paseo);
    world.reminder.onVerified("ctrl-b", world.paseo);
    world.clock.advance(0);
    await flush(40);

    assert.deepEqual(readCalls, ["ctrl-a", "ctrl-b"], "both healthy refreshes are dispatched before either one resolves");
    const timeoutTimers = world.clock.created.filter((timer) => timer.ms === 41);
    assert.equal(timeoutTimers.length, 2);

    // Complete the SECOND registered controller first: application order must not follow completion order.
    gates.get("ctrl-b").resolve(healthyReadResult("ctrl-b", validControllerMetadata()));
    await flush(40);
    assert.equal(world.sends.length, 0, "the evaluation waits for the complete concurrent refresh set before planning");
    assert.equal(world.clock.cleared.filter((id) => timeoutTimers.some((timer) => timer.id === id)).length, 1, "a resolved controller clears its own timeout timer in finally");
    assert.equal(world.clock.active().filter((timer) => timer.ms === 41).length, 1, "the still-pending controller keeps only its own timeout timer");

    gates.get("ctrl-a").resolve(healthyReadResult("ctrl-a", validControllerMetadata()));
    await world.settle();

    assert.deepEqual(world.sends.map((send) => send.agentId), ["ctrl-a"], "rotation/selection determinism is preserved: the first registered eligible controller wins, not the first completed refresh");
    const diagnostics = world.reminder.getDiagnostics();
    assert.equal(diagnostics.grantSeq, 1);
    assert.equal(diagnostics.lease?.agentId, "ctrl-a");
    assert.deepEqual(diagnostics.controllers.map((controller) => controller.agentId), ["ctrl-a", "ctrl-b"]);
    assert.deepEqual(diagnostics.controllers.map((controller) => controller.projectionStatus), ["valid", "valid"]);
    for (const timer of timeoutTimers) {
      assert.ok(world.clock.cleared.includes(timer.id), `timeout timer ${timer.id} was cleared in finally`);
    }
    assert.equal(world.clock.active().filter((timer) => timer.ms === 41).length, 0, "zero refresh timeout timers leak after all refreshes settle");
  } finally {
    world.dispose();
    gates.get("ctrl-a").resolve(null);
    gates.get("ctrl-b").resolve(null);
    await flush(10);
  }
});

/* --------------------------------------------------------------------------------------------- */
/* CHO-O1: a successful promote(targetSeq) retires the whole local seq <= targetSeq prefix        */
/* --------------------------------------------------------------------------------------------- */

function qItem(id, opts = {}) {
  const kind = opts.kind ?? "agent_notification";
  const sender = kind === "user" ? { kind: "user" } : { kind, agentId: "child-r133" };
  return {
    id,
    seq: opts.seq ?? 0,
    enqueuedAt: opts.enqueuedAt ?? iso(0),
    text: "sub-session result",
    sender,
    held: opts.held ?? false,
    state: opts.state ?? "queued",
  };
}

function makeMockAgent(agentId, promote) {
  const reg = { registered: false, failSubscribe: 0, refreshGate: null };
  const queueListeners = new Set();
  const timelineListeners = new Set();
  let snapshot = { id: agentId, provider: "antigravity", status: "idle", labels: {} };
  const handle = {
    id: agentId,
    get status() {
      return snapshot.status;
    },
    current: () => snapshot,
    refresh: () => {
      if (reg.refreshGate) {
        const gate = reg.refreshGate;
        reg.refreshGate = null;
        return gate.promise;
      }
      if (!reg.registered) return Promise.reject(new Error(`Unknown agent '${agentId}'`));
      return Promise.resolve({ agent: snapshot });
    },
    queue: {
      subscribe: (listener, options) => {
        if (!reg.registered || reg.failSubscribe > 0) {
          if (reg.failSubscribe > 0) reg.failSubscribe -= 1;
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
        const unsubscribe = () => timelineListeners.delete(handler);
        if (!reg.registered || reg.failSubscribe > 0) {
          if (reg.failSubscribe > 0) reg.failSubscribe -= 1;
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
    subscribe: () => () => {},
  };
  return {
    handle,
    reg,
    emitQueue: (state) => {
      for (const listener of [...queueListeners]) listener(state);
    },
    emitTimeline: (event) => {
      for (const listener of [...timelineListeners]) listener(event);
    },
  };
}

function createDeliveryHarness(promoteFn) {
  const clock = createClock(0);
  const hooks = [];
  const mockAgents = new Map();
  const mockAgent = (agentId) => {
    if (!mockAgents.has(agentId)) mockAgents.set(agentId, makeMockAgent(agentId, (messageId, behavior) => promoteFn(agentId, messageId, behavior)));
    return mockAgents.get(agentId);
  };
  const paseo = { agents: { ref: (agentId) => mockAgent(agentId).handle } };
  const delivery = createNotificationDelivery({
    addHook: (name, handler) => {
      hooks.push({ name, handler });
      return () => {
        const index = hooks.findIndex((hook) => hook.name === name && hook.handler === handler);
        if (index !== -1) hooks.splice(index, 1);
      };
    },
    getSettings: () => ({ notificationDeliveryEnabled: true, notificationForceWaitSeconds: 120 }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: () => {},
    logError: () => {},
  });
  return {
    delivery,
    clock,
    paseo,
    async fireHook(name, payload) {
      for (const hook of hooks.filter((candidate) => candidate.name === name)) {
        await hook.handler(payload, { paseo, signal: new AbortController().signal });
      }
    },
    async runningController(agentId) {
      const controller = mockAgent(agentId);
      delivery.trackController(agentId, paseo);
      await flush(4);
      controller.reg.registered = true;
      await this.fireHook("agent.turn.before", { agent: { id: agentId }, turnId: "turn-r133" });
      await flush(6);
      return controller;
    },
  };
}

function toolGapEvent(agentId, callId) {
  return {
    agentId,
    event: {
      type: "timeline",
      item: { type: "tool_call", callId, name: "pwsh", status: "completed", detail: { type: "shell", command: "x" }, error: null },
      provider: "antigravity",
    },
  };
}

test("R133 CHO-O1: a successful promote retires every local candidate in the seq prefix so tool gaps and force deadlines never re-promote earlier items", async () => {
  const attempts = [];
  const firstGate = createDeferred();
  const harness = createDeliveryHarness(async (agentId, messageId, behavior) => {
    attempts.push({ agentId, messageId, behavior, at: harness.clock.now() });
    if (messageId === "m2" && attempts.length === 1) return firstGate.promise;
    return { promoted: true };
  });
  try {
    const controller = await harness.runningController("ctrl-prefix");
    harness.clock.advance(4000);
    controller.emitQueue({
      items: [
        qItem("m1", { seq: 1, enqueuedAt: iso(0) }),
        qItem("m2", { seq: 2, enqueuedAt: iso(0) }),
      ],
    });
    controller.emitTimeline(toolGapEvent("ctrl-prefix", "gap-1"));
    await flush(10);
    assert.deepEqual(attempts.map((attempt) => attempt.messageId), ["m2"], "the first stuck tool gap promotes the largest candidate seq2");

    firstGate.resolve({ promoted: true });
    await flush(20);
    // No fresh queue snapshot has arrived: the local snapshot still lists the released seq1 and seq2.
    controller.emitTimeline(toolGapEvent("ctrl-prefix", "gap-2"));
    await flush(10);
    assert.deepEqual(attempts.map((attempt) => attempt.messageId), ["m2"], "a tool gap before the next snapshot never re-promotes the released earlier seq1");

    harness.clock.advance(300_000);
    await flush(20);
    assert.deepEqual(attempts.map((attempt) => attempt.messageId), ["m2"], "force-deadline timers also never re-promote an item inside the released prefix");
    assert.equal(attempts.every((attempt) => attempt.behavior === "interrupt"), true);
  } finally {
    firstGate.resolve({ promoted: true });
    harness.delivery.dispose();
  }
});

test("R133 CHO-O1: prefix retirement leaves later seq entries eligible and a fresh snapshot still delivers them without resurrecting retired items", async () => {
  const attempts = [];
  const gate = createDeferred();
  const harness = createDeliveryHarness(async (agentId, messageId, behavior) => {
    attempts.push({ agentId, messageId, behavior, at: harness.clock.now() });
    if (messageId === "m2") return gate.promise;
    return { promoted: true };
  });
  try {
    const controller = await harness.runningController("ctrl-later");
    harness.clock.advance(4000);
    controller.emitQueue({
      items: [qItem("m1", { seq: 1, enqueuedAt: iso(0) }), qItem("m2", { seq: 2, enqueuedAt: iso(0) })],
    });
    controller.emitTimeline(toolGapEvent("ctrl-later", "gap-1"));
    await flush(10);
    assert.deepEqual(attempts.map((attempt) => attempt.messageId), ["m2"]);

    // While promote(seq2) is in flight a fresh snapshot arrives: the old prefix is still visible plus a new later seq3.
    controller.emitQueue({
      items: [
        qItem("m1", { seq: 1, enqueuedAt: iso(0) }),
        qItem("m2", { seq: 2, enqueuedAt: iso(0) }),
        qItem("m3", { seq: 3, enqueuedAt: iso(4000) }),
      ],
    });
    await flush(6);
    gate.resolve({ promoted: true });
    await flush(20);

    harness.clock.advance(4000); // seq3 is now past the stuck grace window; seq1 is far past it too.
    controller.emitTimeline(toolGapEvent("ctrl-later", "gap-2"));
    await flush(20);
    assert.deepEqual(attempts.map((attempt) => attempt.messageId), ["m2", "m3"], "the later seq3 > targetSeq stays eligible and is promoted normally");

    controller.emitTimeline(toolGapEvent("ctrl-later", "gap-3"));
    await flush(10);
    harness.clock.advance(300_000);
    await flush(20);
    assert.deepEqual(attempts.map((attempt) => attempt.messageId), ["m2", "m3"], "retired prefix entries are never resurrected after the later entry is promoted");
  } finally {
    gate.resolve({ promoted: true });
    harness.delivery.dispose();
  }
});

/* --------------------------------------------------------------------------------------------- */
/* CHO-O2: telemetry carrier workspaceId cache per normalized preferredDirectory                 */
/* --------------------------------------------------------------------------------------------- */

const T0 = 1_800_000_000_000;

function telemetrySignal(overrides = {}) {
  return buildHostTelemetrySignal({
    serverId: "srv-r133",
    state: "open",
    role: "interactive",
    cpuCores: 8,
    cpuAvg60s: 0.2,
    availMemMB: 20_000,
    sampledAt: T0,
    ...overrides,
  });
}

test("R133 CHO-O2: telemetry writes reuse the cached carrier workspaceId with zero workspaces.list calls for the same normalized preferredDirectory", async () => {
  const entries = [
    { id: "w-other", workspaceDirectory: "E:\\ai-workspace\\other", internal: false, background: false },
    { id: "w-pref", workspaceDirectory: "E:\\ai-workspace\\preferred", internal: false, background: false },
  ];
  const listCalls = [];
  const writes = [];
  const api = {
    workspaces: {
      list: async (options) => {
        listCalls.push(options);
        return { entries: structuredClone(entries), pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id) => ({
        setMetadata: async (patch) => {
          writes.push({ id, patch });
        },
      }),
    },
  };
  let preferred = "E:\\ai-workspace\\preferred";
  const transport = createWorkspaceMetadataTelemetryTransport({ getPreferredDirectory: () => preferred });
  const first = telemetrySignal({ sampledAt: T0 });
  const second = telemetrySignal({ sampledAt: T0 + 60_000 });
  const third = telemetrySignal({ sampledAt: T0 + 120_000 });

  assert.equal(await transport.write(api, first), true);
  assert.equal(listCalls.length, 1, "the first publish enumerates workspaces once");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id, "w-pref");

  // Same directory spelled with a different drive-letter case, forward slashes and a trailing slash.
  preferred = "e:/ai-workspace/PREFERRED/";
  assert.equal(await transport.write(api, second), true);
  assert.equal(listCalls.length, 1, "a cache hit performs zero workspaces.list calls");
  assert.equal(writes.length, 2);
  assert.equal(writes[1].id, "w-pref", "the cached carrier workspaceId is reused directly");
  assert.deepEqual(Object.keys(writes[1].patch), [HOST_TELEMETRY_METADATA_KEY], "only the exclusive telemetry key is patched");
  assert.deepEqual(writes[1].patch[HOST_TELEMETRY_METADATA_KEY], second, "the newest signal is written verbatim through the cached carrier");

  assert.equal(await transport.write(api, third), true);
  assert.equal(listCalls.length, 1, "every later publish on the same normalized directory stays cache-only");
  assert.equal(writes.length, 3);
  assert.equal(writes[2].id, "w-pref");
  assert.deepEqual(writes[2].patch[HOST_TELEMETRY_METADATA_KEY], third);
});

test("R133 CHO-O2: changing preferredDirectory invalidates the cached carrier and reselects through full paginated workspaces.list", async () => {
  const entries = [
    { id: "w-a", workspaceDirectory: "E:\\ai-workspace\\a" },
    { id: "w-b", workspaceDirectory: "E:\\ai-workspace\\b" },
  ];
  const listCalls = [];
  const writes = [];
  const api = {
    workspaces: {
      list: async (options) => {
        listCalls.push(options);
        return { entries, pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id) => ({
        setMetadata: async (patch) => {
          writes.push({ id, patch });
        },
      }),
    },
  };
  let preferred = "E:\\ai-workspace\\a";
  const transport = createWorkspaceMetadataTelemetryTransport({ getPreferredDirectory: () => preferred });
  assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 })), true);
  assert.equal(writes[0].id, "w-a");
  assert.equal(listCalls.length, 1);

  preferred = "E:\\ai-workspace\\b";
  assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 + 60_000 })), true);
  assert.equal(writes[1].id, "w-b", "a changed preferredDirectory selects its own carrier");
  assert.equal(listCalls.length, 2, "the old cache entry is invalidated on directory change and a fresh list is required");

  // Switching back is also a change: the previous single-entry cache must not be retained.
  preferred = "E:\\ai-workspace\\a";
  assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 + 120_000 })), true);
  assert.equal(writes[2].id, "w-a");
  assert.equal(listCalls.length, 3, "preferredDirectory changing again invalidates the previous carrier cache");
});

test("R133 CHO-O2: a failed cached carrier write invalidates the cache, falls back to fully paginated reselection and retries once to success", async () => {
  let phase = 1;
  const listCalls = [];
  const attempts = [];
  const writes = [];
  const api = {
    workspaces: {
      list: async (options) => {
        const cursor = options?.page?.cursor ?? null;
        listCalls.push({ phase, cursor });
        if (phase === 1) {
          return { entries: [{ id: "w-a", workspaceDirectory: "E:\\ai-workspace\\a" }], pageInfo: { hasMore: false, nextCursor: null } };
        }
        // w-a is archived/deleted from the fresh listing; page 1 has no usable carrier, page 2 has the fallback.
        if (!cursor) {
          return {
            entries: [
              { id: "w-archived", workspaceDirectory: "E:\\ai-workspace\\old", archivedAt: iso(T0) },
              { id: "w-archiving", workspaceDirectory: "E:\\ai-workspace\\closing", archivingAt: iso(T0) },
              { id: "w-temp", workspaceDirectory: "C:\\Users\\alice\\AppData\\Local\\Temp\\scratch" },
            ],
            pageInfo: { hasMore: true, nextCursor: "r133-page-2" },
          };
        }
        return { entries: [{ id: "w-b", workspaceDirectory: "E:\\ai-workspace\\b" }], pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id) => ({
        setMetadata: async (patch) => {
          const succeeds = !(id === "w-a" && phase !== 1);
          attempts.push({ id, succeeds, phase });
          if (!succeeds) throw new Error("workspace archived or missing: E:\\ai-workspace\\a token=abc123");
          writes.push({ id, patch });
        },
      }),
    },
  };
  const transport = createWorkspaceMetadataTelemetryTransport();
  assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 })), true);
  assert.deepEqual(attempts, [{ id: "w-a", succeeds: true, phase: 1 }]);
  assert.equal(listCalls.length, 1);

  phase = 2;
  const secondSignal = telemetrySignal({ sampledAt: T0 + 60_000 });
  assert.equal(await transport.write(api, secondSignal), true, "after the cached carrier fails, the reselected fallback carrier succeeds");
  assert.deepEqual(
    attempts.map((attempt) => `${attempt.id}:${attempt.succeeds}`),
    ["w-a:true", "w-a:false", "w-b:true"],
    "the cached write is attempted once, fails, then one full reselected pass retries and falls through to w-b",
  );
  assert.deepEqual(
    listCalls.map((call) => `${call.phase}:${call.cursor ?? "first"}`),
    ["1:first", "2:first", "2:r133-page-2"],
    "the failure fallback follows full pagination to the usable carrier on page 2",
  );
  assert.equal(writes.length, 2);
  assert.equal(writes[1].id, "w-b");
  assert.deepEqual(writes[1].patch[HOST_TELEMETRY_METADATA_KEY], secondSignal);

  // The successful fallback becomes the new cached carrier: the next publish is cache-only again.
  const thirdSignal = telemetrySignal({ sampledAt: T0 + 120_000 });
  assert.equal(await transport.write(api, thirdSignal), true);
  assert.deepEqual(
    listCalls.map((call) => `${call.phase}:${call.cursor ?? "first"}`),
    ["1:first", "2:first", "2:r133-page-2"],
    "the fallback carrier is cached, so the next publish performs zero workspaces.list calls",
  );
  assert.equal(writes[2].id, "w-b");
  assert.deepEqual(writes[2].patch[HOST_TELEMETRY_METADATA_KEY], thirdSignal);
});

test("R133 CHO-O2: a persistently failing carrier is bounded to one cached attempt plus one reselected pass, invalidates the cache, and never loops", async () => {
  let phase = 1;
  const listCalls = [];
  const attempts = [];
  const api = {
    workspaces: {
      list: async (options) => {
        listCalls.push({ phase, cursor: options?.page?.cursor ?? null });
        return { entries: [{ id: "w-a", workspaceDirectory: "E:\\ai-workspace\\a" }], pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id) => ({
        setMetadata: async (patch) => {
          const succeeds = phase !== 2;
          attempts.push({ id, succeeds, phase });
          if (!succeeds) throw new Error("EACCES transient write failure E:\\ai-workspace\\a token=abc123");
        },
      }),
    },
  };
  const transport = createWorkspaceMetadataTelemetryTransport();
  assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 })), true, "phase 1 caches w-a");
  assert.equal(listCalls.length, 1);

  phase = 2;
  assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 + 60_000 })), false, "a failing cached write and its single fallback pass degrade silently to false");
  const phase2Attempts = attempts.filter((attempt) => attempt.phase === 2);
  assert.equal(phase2Attempts.length, 2, "exactly one cached attempt plus one reselected attempt: no retry loop");
  assert.deepEqual(phase2Attempts.map((attempt) => attempt.succeeds), [false, false]);
  assert.equal(listCalls.filter((call) => call.phase === 2).length, 1, "the failure fallback reselects with one fresh bounded workspaces.list traversal");

  // Even after the workspace recovers, the next publish must start from a fresh list because the failed
  // fallback invalidated the cache instead of leaving a stale/trusted carrier behind.
  phase = 3;
  assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 + 120_000 })), true);
  assert.equal(listCalls.filter((call) => call.phase === 3).length, 1, "the cache was invalidated by the failure, so the next publish performs a fresh list");
  assert.deepEqual(
    attempts.filter((attempt) => attempt.phase === 3),
    [{ id: "w-a", succeeds: true, phase: 3 }],
  );
});
