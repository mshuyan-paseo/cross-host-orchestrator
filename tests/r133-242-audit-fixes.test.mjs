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
  let settings = reminderSettings();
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
    get settings() {
      return settings;
    },
    setSettings(next) {
      settings = next;
    },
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
        refresh: async () => structuredClone(entries.find((entry) => entry.id === id) ?? null),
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
        // R133-r2: cached hits now require an authoritative single-workspace refresh first.
        refresh: async () => ({ id, workspaceDirectory: id === "w-a" ? "E:\\ai-workspace\\a" : "E:\\ai-workspace\\b" }),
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
        // R133-r2: the cached carrier is still authoritatively present here; its metadata write fails.
        refresh: async () => ({ id, workspaceDirectory: "E:\\ai-workspace\\a" }),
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

/* --------------------------------------------------------------------------------------------- */
/* R133 r2 review fixes: F1 authoritative carrier eligibility, api isolation, generations, W-04  */
/* --------------------------------------------------------------------------------------------- */

test("R133-r2 F1: a cached carrier turned background/internal/archiving/archived/temporary is never written; the cache is invalidated and w-b is reselected", async () => {
  const scenarios = [
    { name: "background", mutate: (entry) => { entry.background = true; } },
    { name: "internal", mutate: (entry) => { entry.internal = true; } },
    { name: "archivingAt", mutate: (entry) => { entry.archivingAt = iso(T0); } },
    { name: "archivedAt", mutate: (entry) => { entry.archivedAt = iso(T0); } },
    { name: "temporary_directory", mutate: (entry) => { entry.workspaceDirectory = "C:\\Users\\alice\\AppData\\Local\\Temp\\scratch"; } },
  ];
  const failures = [];
  for (const scenario of scenarios) {
    try {
      const entries = [
        { id: "w-a", workspaceDirectory: "E:\\ai-workspace\\a" },
        { id: "w-b", workspaceDirectory: "E:\\ai-workspace\\b" },
      ];
      let listCalls = 0;
      let listAllowed = true;
      const writes = [];
      const refreshCalls = [];
      const api = {
        workspaces: {
          list: async () => {
            listCalls += 1;
            // A full list is only allowed on the first publish or after a cached hit failed its authoritative recheck.
            assert.equal(listAllowed, true, `${scenario.name}: workspaces.list must not run for a valid cache hit`);
            return { entries: structuredClone(entries), pageInfo: { hasMore: false, nextCursor: null } };
          },
          ref: (id) => ({
            refresh: async () => {
              refreshCalls.push(id);
              const entry = entries.find((candidate) => candidate.id === id);
              return entry ? structuredClone(entry) : null;
            },
            // Models real Paseo 0.22.4: metadata updates on an ineligible workspace still resolve successfully.
            setMetadata: async (patch) => {
              writes.push({ id, patch });
            },
          }),
        },
      };
      const transport = createWorkspaceMetadataTelemetryTransport();
      assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 })), true, `${scenario.name}: initial publish caches w-a`);
      assert.deepEqual(writes.map((write) => write.id), ["w-a"], `${scenario.name}: initial carrier is w-a`);
      assert.equal(listCalls, 1);

      scenario.mutate(entries[0]);
      listAllowed = true;
      const second = telemetrySignal({ sampledAt: T0 + 60_000 });
      assert.equal(await transport.write(api, second), true, `${scenario.name}: fallback carrier w-b succeeds`);
      assert.deepEqual(writes.map((write) => write.id), ["w-a", "w-b"], `${scenario.name}: the ineligible cached w-a is never written after invalidation`);
      assert.equal(listCalls, 2, `${scenario.name}: invalidated cache falls back to exactly one full list traversal`);
      assert.ok(refreshCalls.includes("w-a"), `${scenario.name}: cached hit performed the authoritative single-workspace refresh before rejecting w-a`);
      assert.deepEqual(writes[1].patch[HOST_TELEMETRY_METADATA_KEY], second);

      // The fallback carrier is now cached and legally hits on the next publish: refresh only, zero list.
      listAllowed = false;
      const wbRefreshes = refreshCalls.filter((id) => id === "w-b").length;
      const third = telemetrySignal({ sampledAt: T0 + 120_000 });
      assert.equal(await transport.write(api, third), true, `${scenario.name}: later valid w-b cache hit succeeds`);
      assert.equal(listCalls, 2, `${scenario.name}: a valid cache hit adds zero workspaces.list calls`);
      assert.equal(refreshCalls.filter((id) => id === "w-b").length, wbRefreshes + 1, `${scenario.name}: valid cache hit revalidates w-b through refresh`);
      assert.deepEqual(writes.map((write) => write.id), ["w-a", "w-b", "w-b"]);
      assert.deepEqual(writes[2].patch[HOST_TELEMETRY_METADATA_KEY], third);
    } catch (error) {
      failures.push(`${scenario.name}: ${error.message}`);
    }
  }
  assert.deepEqual(failures, [], `F1 matrix failures:\n${failures.join("\n")}`);
});

test("R133-r2 F1: a cached carrier whose authoritative refresh is missing, throws, returns null or hangs is never written and w-b is reselected", async () => {
  const scenarios = [
    { name: "refresh_missing", mode: "missing" },
    { name: "refresh_throws", mode: "throws" },
    { name: "refresh_returns_null", mode: "null" },
    { name: "refresh_hangs", mode: "hang" },
  ];
  const failures = [];
  for (const scenario of scenarios) {
    try {
      const entries = [
        { id: "w-a", workspaceDirectory: "E:\\ai-workspace\\a" },
        { id: "w-b", workspaceDirectory: "E:\\ai-workspace\\b" },
      ];
      let listCalls = 0;
      let listAllowed = true;
      const writes = [];
      const refreshCalls = [];
      const api = {
        workspaces: {
          list: async () => {
            listCalls += 1;
            assert.equal(listAllowed, true, `${scenario.name}: workspaces.list must only run on the first publish or the fail-closed fallback`);
            return { entries: structuredClone(entries), pageInfo: { hasMore: false, nextCursor: null } };
          },
          ref: (id) => {
            const handle = {
              // Real Paseo setMetadata still resolves for ineligible/invalid targets; writes are recorded.
              setMetadata: async (patch) => {
                writes.push({ id, patch });
              },
            };
            if (id === "w-a" && scenario.mode === "missing") return handle;
            handle.refresh = async () => {
              refreshCalls.push(id);
              if (id === "w-b") return structuredClone(entries[1]);
              if (scenario.mode === "throws") throw new Error("single workspace refresh failed E:\\ai-workspace\\a token=abc123");
              if (scenario.mode === "null") return null;
              if (scenario.mode === "hang") return new Promise(() => {});
              return structuredClone(entries[0]);
            };
            return handle;
          },
        },
      };
      // Short real deadline so the hanging-refresh scenario is proven bounded end-to-end.
      const transport = createWorkspaceMetadataTelemetryTransport({ timeoutMs: 25 });
      assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 })), true, `${scenario.name}: initial publish caches w-a`);
      assert.deepEqual(writes.map((write) => write.id), ["w-a"]);
      assert.equal(listCalls, 1);

      listAllowed = true;
      const second = telemetrySignal({ sampledAt: T0 + 60_000 });
      assert.equal(await transport.write(api, second), true, `${scenario.name}: fail-closed fallback reselects and writes w-b`);
      assert.deepEqual(writes.map((write) => write.id), ["w-a", "w-b"], `${scenario.name}: w-a is never written when its authoritative refresh is unavailable`);
      assert.equal(listCalls, 2, `${scenario.name}: unavailable authoritative read falls back to one full list traversal`);
      if (scenario.mode === "missing") {
        assert.equal(refreshCalls.includes("w-a"), false, `${scenario.name}: no refresh method exists on the cached handle`);
      } else {
        assert.ok(refreshCalls.includes("w-a"), `${scenario.name}: the cached hit invoked the single-workspace refresh before failing closed`);
      }
      assert.deepEqual(writes[1].patch[HOST_TELEMETRY_METADATA_KEY], second);

      listAllowed = false;
      const wbRefreshes = refreshCalls.filter((id) => id === "w-b").length;
      const third = telemetrySignal({ sampledAt: T0 + 120_000 });
      assert.equal(await transport.write(api, third), true, `${scenario.name}: later valid w-b cache hit succeeds`);
      assert.equal(listCalls, 2, `${scenario.name}: valid w-b cache hit uses refresh with zero extra workspaces.list`);
      assert.equal(refreshCalls.filter((id) => id === "w-b").length, wbRefreshes + 1);
      assert.deepEqual(writes.map((write) => write.id), ["w-a", "w-b", "w-b"]);
    } catch (error) {
      failures.push(`${scenario.name}: ${error.message}`);
    }
  }
  assert.deepEqual(failures, [], `F1 refresh-unavailable matrix failures:\n${failures.join("\n")}`);
});

test("R133-r2 F1: a cached carrier whose directory no longer matches the configured preferredDirectory is rejected and reselected", async () => {
  const entries = [
    { id: "w-a", workspaceDirectory: "E:\\ai-workspace\\a" },
    { id: "w-b", workspaceDirectory: "E:\\ai-workspace\\b" },
  ];
  let listCalls = 0;
  let listAllowed = true;
  const writes = [];
  const refreshCalls = [];
  const api = {
    workspaces: {
      list: async () => {
        listCalls += 1;
        assert.equal(listAllowed, true, "workspaces.list must not run for a valid cache hit");
        // Fresh listing ranks the new resident w-b (now at the preferred directory) first; w-a moved away.
        return { entries: [structuredClone(entries[1]), structuredClone(entries[0])], pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id) => ({
        refresh: async () => {
          refreshCalls.push(id);
          const entry = entries.find((candidate) => candidate.id === id);
          return entry ? structuredClone(entry) : null;
        },
        setMetadata: async (patch) => {
          writes.push({ id, patch });
        },
      }),
    },
  };
  let preferred = "E:\\ai-workspace\\a";
  const transport = createWorkspaceMetadataTelemetryTransport({ getPreferredDirectory: () => preferred });
  assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 })), true);
  assert.deepEqual(writes.map((write) => write.id), ["w-a"]);
  assert.equal(listCalls, 1);

  // Same preferredDirectory stays configured, but the cached workspace moved elsewhere.
  entries[0].workspaceDirectory = "E:\\ai-workspace\\moved";
  entries[1].workspaceDirectory = "E:\\ai-workspace\\a";
  listAllowed = true;
  const second = telemetrySignal({ sampledAt: T0 + 60_000 });
  assert.equal(await transport.write(api, second), true, "mismatched cached directory fails closed and reselects w-b");
  assert.deepEqual(writes.map((write) => write.id), ["w-a", "w-b"], "w-a is never written after drifting away from preferredDirectory");
  assert.equal(listCalls, 2, "preferred-directory mismatch triggers exactly one full list fallback");
  assert.ok(refreshCalls.includes("w-a"), "the cached hit first refreshed w-a and detected the directory drift");

  listAllowed = false;
  const third = telemetrySignal({ sampledAt: T0 + 120_000 });
  assert.equal(await transport.write(api, third), true);
  assert.equal(listCalls, 2, "fallback carrier w-b then serves cache hits through refresh with zero list calls");
  assert.ok(refreshCalls.filter((id) => id === "w-b").length >= 1);
  assert.deepEqual(writes.map((write) => write.id), ["w-a", "w-b", "w-b"]);
});

test("R133-r2 F1: telemetry carrier cache is isolated per api instance and apiB never reuses apiA's workspaceId", async () => {
  function makeApi(workspaceId, directory) {
    const entries = [{ id: workspaceId, workspaceDirectory: directory }];
    const state = { listCalls: 0, writes: [], refreshCalls: [] };
    const api = {
      workspaces: {
        list: async () => {
          state.listCalls += 1;
          return { entries: structuredClone(entries), pageInfo: { hasMore: false, nextCursor: null } };
        },
        ref: (id) => ({
          refresh: async () => {
            state.refreshCalls.push(id);
            return id === workspaceId ? structuredClone(entries[0]) : null;
          },
          setMetadata: async (patch) => {
            state.writes.push({ id, patch });
          },
        }),
      },
    };
    return { api, state };
  }
  const apiA = makeApi("w-a", "E:\\ai-workspace\\a");
  const apiB = makeApi("w-b", "E:\\ai-workspace\\b");
  const transport = createWorkspaceMetadataTelemetryTransport();

  assert.equal(await transport.write(apiA.api, telemetrySignal({ sampledAt: T0 })), true);
  assert.equal(await transport.write(apiB.api, telemetrySignal({ sampledAt: T0 + 60_000 })), true);
  assert.deepEqual(apiA.state.writes.map((write) => write.id), ["w-a"]);
  assert.deepEqual(apiB.state.writes.map((write) => write.id), ["w-b"], "apiB must never write apiA's cached workspaceId");
  assert.equal(apiB.state.listCalls, 1, "apiB starts with its own cache miss and enumerates its own workspaces");
  assert.equal(apiB.state.refreshCalls.includes("w-a"), false, "apiB never probes apiA's cached carrier id");
  assert.equal(apiB.state.refreshCalls.length, 0, "apiB's first write is a miss so no cached-hit refresh is needed");

  // Both api instances keep independent cached carriers and hit them with refresh only.
  const sigThird = telemetrySignal({ sampledAt: T0 + 120_000 });
  const sigFourth = telemetrySignal({ sampledAt: T0 + 180_000 });
  assert.equal(await transport.write(apiA.api, sigThird), true);
  assert.equal(await transport.write(apiB.api, sigFourth), true);
  assert.equal(apiA.state.listCalls, 1, "apiA still hits its own cache");
  assert.equal(apiB.state.listCalls, 1, "apiB still hits its own cache");
  assert.deepEqual(apiA.state.refreshCalls, ["w-a"]);
  assert.deepEqual(apiB.state.refreshCalls, ["w-b"]);
  assert.deepEqual(apiA.state.writes.map((write) => write.id), ["w-a", "w-a"]);
  assert.deepEqual(apiB.state.writes.map((write) => write.id), ["w-b", "w-b"]);
});

test("R133-r2 W-03: a late older write cannot overwrite the newer directory's cached carrier", async () => {
  const entries = [
    { id: "w-a", workspaceDirectory: "E:\\ai-workspace\\a" },
    { id: "w-b", workspaceDirectory: "E:\\ai-workspace\\b" },
  ];
  let listCalls = 0;
  const writes = [];
  const refreshCalls = [];
  const firstListGate = createDeferred();
  const api = {
    workspaces: {
      list: async () => {
        listCalls += 1;
        if (listCalls === 1) await firstListGate.promise;
        return { entries: structuredClone(entries), pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id) => ({
        refresh: async () => {
          refreshCalls.push(id);
          const entry = entries.find((candidate) => candidate.id === id);
          return entry ? structuredClone(entry) : null;
        },
        setMetadata: async (patch) => {
          writes.push({ id, patch });
        },
      }),
    },
  };
  let preferred = "E:\\ai-workspace\\a";
  const transport = createWorkspaceMetadataTelemetryTransport({ getPreferredDirectory: () => preferred });
  try {
    const oldWrite = transport.write(api, telemetrySignal({ sampledAt: T0 }));
    await flush(20);
    assert.equal(listCalls, 1, "older dir-A write is paused in its workspaces.list");

    preferred = "E:\\ai-workspace\\b";
    const newerWrite = await transport.write(api, telemetrySignal({ sampledAt: T0 + 60_000 }));
    assert.equal(newerWrite, true, "newer dir-B write completes while the older dir-A write is still pending");
    assert.deepEqual(writes.map((write) => write.id), ["w-b"], "the newer directory selects and caches w-b");

    firstListGate.resolve();
    assert.equal(await oldWrite, true, "the older dir-A write itself still completes for its own caller");
    assert.deepEqual(writes.map((write) => write.id), ["w-b", "w-a"], "older write physically targets its own dir-A carrier");
    assert.equal(listCalls, 2);

    const third = await transport.write(api, telemetrySignal({ sampledAt: T0 + 120_000 }));
    assert.equal(third, true);
    assert.equal(listCalls, 2, "late older success must not overwrite dir-B's cached w-b; next dir-B publish stays cache-only");
    assert.deepEqual(writes.map((write) => write.id), ["w-b", "w-a", "w-b"]);
    assert.ok(refreshCalls.includes("w-b"), "the third publish validated the newer cached w-b through authoritative refresh");
  } finally {
    firstListGate.resolve();
  }
});

test("R133-r2 W-03: a late failure of the older directory's write cannot clear the newer directory's cached carrier", async () => {
  const entries = [
    { id: "w-a", workspaceDirectory: "E:\\ai-workspace\\a" },
    { id: "w-b", workspaceDirectory: "E:\\ai-workspace\\b" },
  ];
  let listCalls = 0;
  const writes = [];
  const refreshCalls = [];
  let failureGate = null;
  let deferNextWAWrite = false;
  let failWrites = false;
  const api = {
    workspaces: {
      list: async () => {
        listCalls += 1;
        return { entries: structuredClone(entries), pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id) => ({
        refresh: async () => {
          refreshCalls.push(id);
          const entry = entries.find((candidate) => candidate.id === id);
          return entry ? structuredClone(entry) : null;
        },
        setMetadata: async (patch) => {
          if (id === "w-a" && deferNextWAWrite) {
            deferNextWAWrite = false;
            await failureGate.promise;
            writes.push({ id, patch, failed: true });
            throw new Error("late transient metadata failure EACCES token=abc123");
          }
          if (id === "w-a" && failWrites) {
            writes.push({ id, patch, failed: true });
            throw new Error("late transient metadata failure EACCES token=abc123");
          }
          writes.push({ id, patch });
        },
      }),
    },
  };
  let preferred = "E:\\ai-workspace\\a";
  const transport = createWorkspaceMetadataTelemetryTransport({ getPreferredDirectory: () => preferred });
  assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 })), true);
  assert.deepEqual(writes.map((write) => write.id), ["w-a"]);
  assert.equal(listCalls, 1);

  failureGate = createDeferred();
  deferNextWAWrite = true;
  failWrites = true;
  const oldFailing = transport.write(api, telemetrySignal({ sampledAt: T0 + 60_000 }));
  await flush(20);
  assert.ok(refreshCalls.includes("w-a"), "older dir-A cached write passed its authoritative refresh and is now waiting on setMetadata");
  assert.equal(listCalls, 1, "the cached hit has not enumerated the full list");

  preferred = "E:\\ai-workspace\\b";
  assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 + 120_000 })), true, "newer dir-B write succeeds and caches w-b");
  assert.deepEqual(writes.map((write) => write.id), ["w-a", "w-b"]);
  assert.equal(listCalls, 2);

  failureGate.resolve();
  assert.equal(await oldFailing, false, "the older cached write's late failure degrades to false");
  assert.deepEqual(writes.map((write) => write.id), ["w-a", "w-b", "w-a"], "the failed late write is recorded as failed and never as a success");
  assert.equal(writes[2].failed, true);

  const third = await transport.write(api, telemetrySignal({ sampledAt: T0 + 180_000 }));
  assert.equal(third, true);
  assert.equal(listCalls, 2, "late older failure must not clear newer cached w-b; next dir-B publish stays cache-only");
  assert.deepEqual(writes.filter((write) => !write.failed).map((write) => write.id), ["w-a", "w-b", "w-b"]);
  assert.ok(refreshCalls.filter((id) => id === "w-b").length >= 1, "next publish revalidated w-b through refresh");
});

test("R133-r2 W-04: drive-root preferred directories C:\\, C:/ and c:/ normalize to one lowercase cache key", async () => {
  const entries = [{ id: "w-root", workspaceDirectory: "C:\\" }];
  let listCalls = 0;
  const writes = [];
  const refreshCalls = [];
  const api = {
    workspaces: {
      list: async () => {
        listCalls += 1;
        return { entries: structuredClone(entries), pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id) => ({
        refresh: async () => {
          refreshCalls.push(id);
          return structuredClone(entries[0]);
        },
        setMetadata: async (patch) => {
          writes.push({ id, patch });
        },
      }),
    },
  };
  let preferred = "C:\\";
  const transport = createWorkspaceMetadataTelemetryTransport({ getPreferredDirectory: () => preferred });
  assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 })), true);
  assert.equal(listCalls, 1, "the first publish enumerates once");
  assert.deepEqual(writes.map((write) => write.id), ["w-root"]);

  let tick = 1;
  for (const variant of ["C:/", "c:/", "C:\\", "c:\\"]) {
    preferred = variant;
    assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 + tick * 60_000 })), true, `publish under ${variant}`);
    assert.equal(listCalls, 1, `${variant} normalizes to the same lowercase root key and stays cache-only`);
    assert.equal(writes.length, 1 + tick);
    assert.equal(writes.at(-1).id, "w-root");
    assert.equal(refreshCalls.at(-1), "w-root", `${variant} cache hit still performs authoritative refresh`);
    tick += 1;
  }
  assert.equal(refreshCalls.length, 4, "four root-spelling variants all took the validated cache-hit path");
});

/* --------------------------------------------------------------------------------------------- */
/* R133 r2 review fixes: S1 single-flight per controller + cancellable waiting timeouts           */
/* --------------------------------------------------------------------------------------------- */

test("R133-r2 S1: a timed-out underlying controller read stays single-flight across rounds and resumes only after it settles", async () => {
  const gate = createDeferred();
  let calls = 0;
  const world = createReminderWorld({
    agentIds: ["ctrl-single"],
    controllerRefreshTimeoutMs: 25,
    readController: () => {
      calls += 1;
      return gate.promise;
    },
  });
  try {
    world.reminder.onVerified("ctrl-single", world.paseo);
    world.clock.advance(0);
    await flush(40);
    assert.equal(calls, 1, "round 1 launches the underlying read once");
    assert.equal(world.clock.active().filter((timer) => timer.ms === 25).length, 1, "round 1 armed its bounded timeout");

    world.clock.advance(25);
    await world.settle();
    assert.equal(calls, 1);
    assert.equal(world.reminder.getDiagnostics().controllers.find((controller) => controller.agentId === "ctrl-single")?.projectionStatus, "unknown", "round 1 timed out fail-closed");
    assert.equal(world.clock.active().filter((timer) => timer.ms === 25).length, 0, "round 1 timeout timer is gone after timeout");

    // Round 2 starts while the sole underlying read from round 1 is still pending.
    world.reminder.settingsChanged();
    world.clock.advance(0);
    await flush(40);
    assert.equal(calls, 1, "round 2 must NOT launch a duplicate underlying read while round 1's in-flight request is still pending");
    // The fake clock drains the round-2 wait immediately because the original 25ms budget is
    // already exhausted (remaining = 0ms): the current round still fails closed as unknown.
    assert.equal(
      world.reminder.getDiagnostics().controllers.find((controller) => controller.agentId === "ctrl-single")?.projectionStatus,
      "unknown",
      "round 2 remains bounded by the remaining original budget (0ms) and degrades unknown",
    );
    assert.equal(world.clock.active().filter((timer) => timer.ms <= 25).length, 0, "round 2's remaining-budget timer was cleared after expiry");
    await world.settle();
    assert.equal(calls, 1, "round 2 expiry still performed no duplicate underlying refresh");
    assert.equal(world.reminder.getDiagnostics().controllers.find((controller) => controller.agentId === "ctrl-single")?.projectionStatus, "unknown", "round 2 fail-closed unknown while the shared read is pending");
    assert.equal(world.sends.length, 0);

    // The sole in-flight request finally settles: the slot auto-clears and a later round refreshes again.
    gate.resolve(healthyReadResult("ctrl-single", validControllerMetadata()));
    await flush(40);
    world.reminder.settingsChanged();
    world.clock.advance(0);
    await world.settle();
    assert.equal(calls, 2, "after the unique in-flight read settles, the next round launches exactly one fresh underlying read");
    assert.equal(world.reminder.getDiagnostics().controllers.find((controller) => controller.agentId === "ctrl-single")?.projectionStatus, "valid");
    assert.deepEqual(world.sends.map((send) => send.agentId), ["ctrl-single"], "the post-settle healthy read wakes normally");
    assert.equal(world.clock.active().filter((timer) => timer.ms <= 25).length, 0);
  } finally {
    gate.resolve({ ok: false });
    world.dispose();
    await flush(20);
  }
});

test("R133-r2 S1: untrack immediately clears the waiting 5000ms refresh timeout and settles the race so healthy peers still wake", async () => {
  const hangGate = createDeferred();
  let hangCalls = 0;
  let okCalls = 0;
  const world = createReminderWorld({
    agentIds: ["ctrl-hang", "ctrl-ok"],
    readController: (_paseo, agentId) => {
      if (agentId === "ctrl-hang") {
        hangCalls += 1;
        return hangGate.promise;
      }
      okCalls += 1;
      return Promise.resolve(healthyReadResult(agentId, validControllerMetadata()));
    },
  });
  try {
    world.reminder.onVerified("ctrl-hang", world.paseo);
    world.reminder.onVerified("ctrl-ok", world.paseo);
    world.clock.advance(0);
    await flush(60);
    assert.equal(hangCalls, 1);
    assert.equal(okCalls, 1);
    const armed = world.clock.active().filter((timer) => timer.ms === 5000);
    assert.equal(armed.length, 1, "only the hung controller still holds a waiting 5000ms timeout timer");
    assert.equal(world.sends.length, 0, "the evaluation is still waiting on the hung peer");

    world.reminder.untrack("ctrl-hang");
    assert.equal(world.clock.active().filter((timer) => timer.ms === 5000).length, 0, "untrack clears the waiting 5000ms timer immediately, before any 5s expiry");
    assert.ok(armed.every((timer) => world.clock.cleared.includes(timer.id)), "the untracked controller's timeout timer was explicitly cleared");

    await world.settle();
    assert.deepEqual(world.sends.map((send) => send.agentId), ["ctrl-ok"], "cancelling the hung wait settles Promise.allSettled so the healthy peer still wakes");
    const diagnostics = world.reminder.getDiagnostics();
    assert.equal(diagnostics.controllers.some((controller) => controller.agentId === "ctrl-hang"), false);
    assert.equal(diagnostics.controllers.find((controller) => controller.agentId === "ctrl-ok")?.projectionStatus, "valid");
    assert.equal(world.clock.active().filter((timer) => timer.ms === 5000).length, 0);
  } finally {
    hangGate.resolve({ ok: false });
    world.dispose();
    await flush(20);
  }
});

test("R133-r2 S1: dispose immediately clears every waiting 5000ms refresh timeout timer and settles the race", async () => {
  const gate = createDeferred();
  let calls = 0;
  const world = createReminderWorld({
    agentIds: ["ctrl-dispose"],
    readController: () => {
      calls += 1;
      return gate.promise;
    },
  });
  try {
    world.reminder.onVerified("ctrl-dispose", world.paseo);
    world.clock.advance(0);
    await flush(40);
    const armed = world.clock.active().filter((timer) => timer.ms === 5000);
    assert.equal(calls, 1);
    assert.equal(armed.length, 1, "the pending read holds one 5000ms timeout timer");

    world.reminder.dispose();
    assert.equal(world.clock.active().filter((timer) => timer.ms === 5000).length, 0, "dispose clears the waiting 5000ms timeout immediately, not at its 5s expiry");
    assert.ok(armed.every((timer) => world.clock.cleared.includes(timer.id)), "dispose explicitly cleared the registered read timeout handle");
    await flush(20);
    assert.equal(world.sends.length, 0);
    assert.equal(world.clock.active().filter((timer) => timer.ms === 5000).length, 0, "no timeout timer is left behind after dispose");
  } finally {
    gate.resolve({ ok: false });
    world.dispose();
    await flush(10);
  }
});

test("R133-r2 S1: disabling the reminder cancels waiting refresh timeout timers immediately", async () => {
  const gate = createDeferred();
  let calls = 0;
  const world = createReminderWorld({
    agentIds: ["ctrl-disable"],
    readController: () => {
      calls += 1;
      return gate.promise;
    },
  });
  try {
    world.reminder.onVerified("ctrl-disable", world.paseo);
    world.clock.advance(0);
    await flush(40);
    const armed = world.clock.active().filter((timer) => timer.ms === 5000);
    assert.equal(calls, 1);
    assert.equal(armed.length, 1, "the pending read holds one 5000ms timeout timer before disable");

    world.setSettings({ ...reminderSettings(), enabled: false });
    world.reminder.settingsChanged();
    assert.equal(world.clock.active().filter((timer) => timer.ms === 5000).length, 0, "the disable path clears waiting refresh timeouts immediately");
    assert.ok(armed.every((timer) => world.clock.cleared.includes(timer.id)));
    await flush(30);
    assert.equal(world.sends.length, 0);
    assert.equal(world.clock.active().filter((timer) => timer.ms === 5000).length, 0);
  } finally {
    gate.resolve({ ok: false });
    world.dispose();
    await flush(10);
  }
});

/* --------------------------------------------------------------------------------------------- */
/* R133 r2 review fixes: O1 failure / throw / cross-turn stale responses never retire the prefix  */
/* --------------------------------------------------------------------------------------------- */

test("R133-r2 O1: a promoted:false result marks only the target stale and never retires earlier prefix entries", async () => {
  const attempts = [];
  const harness = createDeliveryHarness(async (agentId, messageId, behavior) => {
    attempts.push({ agentId, messageId, behavior, at: harness.clock.now() });
    if (messageId === "m2") return { promoted: false };
    return { promoted: true };
  });
  try {
    const controller = await harness.runningController("ctrl-false");
    harness.clock.advance(4000);
    controller.emitQueue({
      items: [qItem("m1", { seq: 1, enqueuedAt: iso(0) }), qItem("m2", { seq: 2, enqueuedAt: iso(0) })],
    });
    controller.emitTimeline(toolGapEvent("ctrl-false", "gap-1"));
    await flush(20);
    assert.deepEqual(attempts.map((attempt) => attempt.messageId), ["m2"], "the first gap targets seq2");
    assert.equal(attempts[0].behavior, "interrupt");

    // promoted:false is not a successful prefix release: m1 must stay eligible for the next gap.
    controller.emitTimeline(toolGapEvent("ctrl-false", "gap-2"));
    await flush(20);
    assert.deepEqual(attempts.map((attempt) => attempt.messageId), ["m2", "m1"], "a promoted:false response never retires the earlier seq1 prefix entry");
  } finally {
    harness.delivery.dispose();
  }
});

test("R133-r2 O1: a throwing promote never retires earlier prefix entries and the remaining candidate is still delivered after backoff", async () => {
  const attempts = [];
  let failFirst = true;
  const harness = createDeliveryHarness(async (agentId, messageId, behavior) => {
    attempts.push({ agentId, messageId, behavior, at: harness.clock.now() });
    if (messageId === "m2" && failFirst) {
      failFirst = false;
      throw new Error("daemon timeout E:\\ai-workspace\\secret token=abc123");
    }
    return { promoted: true };
  });
  try {
    const controller = await harness.runningController("ctrl-throw");
    harness.clock.advance(4000);
    controller.emitQueue({
      items: [qItem("m1", { seq: 1, enqueuedAt: iso(0) }), qItem("m2", { seq: 2, enqueuedAt: iso(0) })],
    });
    controller.emitTimeline(toolGapEvent("ctrl-throw", "gap-1"));
    await flush(20);
    assert.deepEqual(attempts.map((attempt) => attempt.messageId), ["m2"], "the first gap targets seq2 and throws");

    // The target is no longer present in a fresh snapshot; only the earlier seq1 candidate remains.
    controller.emitQueue({ items: [qItem("m1", { seq: 1, enqueuedAt: iso(0) })] });
    await flush(10);
    // Fixed retry backoff elapses; the retry path must still find m1 because the throw never retired it.
    harness.clock.advance(5000);
    await flush(20);
    assert.deepEqual(attempts.map((attempt) => attempt.messageId), ["m2", "m1"], "a throwing promote leaves the earlier prefix entry eligible for delivery");
    assert.equal(attempts[1].at, 9000, "the earlier entry is delivered via the normal 5s retry backoff");
  } finally {
    harness.delivery.dispose();
  }
});

test("R133-r2 O1: a success response from the previous turn arriving after the turn boundary never retires the new turn's prefix", async () => {
  const attempts = [];
  const oldTurnGate = createDeferred();
  const harness = createDeliveryHarness(async (agentId, messageId, behavior) => {
    attempts.push({ agentId, messageId, behavior, at: harness.clock.now() });
    if (messageId === "old-b") return oldTurnGate.promise;
    return { promoted: true };
  });
  try {
    const controller = await harness.runningController("ctrl-turn");
    harness.clock.advance(4000);
    controller.emitQueue({
      items: [qItem("old-a", { seq: 1, enqueuedAt: iso(0) }), qItem("old-b", { seq: 2, enqueuedAt: iso(0) })],
    });
    controller.emitTimeline(toolGapEvent("ctrl-turn", "gap-old"));
    await flush(20);
    assert.deepEqual(attempts.map((attempt) => attempt.messageId), ["old-b"], "the old turn promote is in flight");

    // Old turn ends, then a new turn starts with its own seq prefix (new-a seq1, new-b seq2).
    await harness.fireHook("agent.turn.after", { agent: { id: "ctrl-turn" }, outcome: { kind: "completed" } });
    await flush(10);
    await harness.fireHook("agent.turn.before", { agent: { id: "ctrl-turn" }, turnId: "turn-r133-r2-next" });
    await flush(10);
    controller.emitQueue({
      items: [qItem("new-a", { seq: 1, enqueuedAt: iso(4000) }), qItem("new-b", { seq: 2, enqueuedAt: iso(4000) })],
    });
    await flush(10);

    // The stale success from the old turn lands only now, after the turn boundary.
    oldTurnGate.resolve({ promoted: true });
    await flush(20);
    harness.clock.advance(4000); // t = 8000: both new-turn candidates are past the stuck grace
    controller.emitTimeline(toolGapEvent("ctrl-turn", "gap-new"));
    await flush(20);
    assert.deepEqual(
      attempts.map((attempt) => attempt.messageId),
      ["old-b", "new-b"],
      "the late old-turn success must not retire new-a/new-b; the new turn still delivers its largest candidate",
    );
  } finally {
    oldTurnGate.resolve({ promoted: true });
    harness.delivery.dispose();
  }
});

/* --------------------------------------------------------------------------------------------- */
/* R133 r3 review fixes: R2-MUST-01 fallback carrier preferenceMatched + R2-SUG-01 slot cleanup   */
/* --------------------------------------------------------------------------------------------- */

test("R133-r3 R2-MUST-01: a single fallback carrier with an unmatched configured preferredDirectory is reused for six consecutive writes with one workspaces.list call", async () => {
  const entries = [{ id: "w-other", workspaceDirectory: "E:\\ai-workspace\\other" }];
  let listCalls = 0;
  const writes = [];
  const refreshCalls = [];
  const api = {
    workspaces: {
      list: async () => {
        listCalls += 1;
        return { entries: structuredClone(entries), pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id) => ({
        refresh: async () => {
          refreshCalls.push(id);
          const entry = entries.find((candidate) => candidate.id === id);
          return entry ? structuredClone(entry) : null;
        },
        setMetadata: async (patch) => {
          writes.push({ id, patch });
        },
      }),
    },
  };
  // Configured on this host, but no active workspace lives there: w-other is a legal resident fallback.
  const preferred = "Z:\\no-such-preferred-directory";
  const transport = createWorkspaceMetadataTelemetryTransport({ getPreferredDirectory: () => preferred });
  for (let tick = 0; tick < 6; tick += 1) {
    const signal = telemetrySignal({ sampledAt: T0 + tick * 60_000 });
    assert.equal(await transport.write(api, signal), true, `consecutive fallback write ${tick + 1}/6 must stay true (no heartbeat loss)`);
    assert.equal(writes.length, tick + 1);
    assert.equal(writes.at(-1).id, "w-other", `write ${tick + 1}/6 reuses the legal fallback carrier`);
    assert.deepEqual(writes.at(-1).patch[HOST_TELEMETRY_METADATA_KEY], signal);
  }
  assert.equal(listCalls, 1, "six consecutive writes through the fallback carrier perform exactly one workspaces.list call");
  assert.equal(refreshCalls.length, 5, "writes 2..6 each run the directed refresh() authoritative eligibility recheck");
  assert.deepEqual(refreshCalls, ["w-other", "w-other", "w-other", "w-other", "w-other"]);
});

test("R133-r3 R2-MUST-01: two fallback carriers stay on the first fallback for five consecutive writes with one workspaces.list call (no oscillation)", async () => {
  const entries = [
    { id: "w-other-1", workspaceDirectory: "E:\\ai-workspace\\other-1" },
    { id: "w-other-2", workspaceDirectory: "E:\\ai-workspace\\other-2" },
  ];
  let listCalls = 0;
  const writes = [];
  const refreshCalls = [];
  const api = {
    workspaces: {
      list: async () => {
        listCalls += 1;
        return { entries: structuredClone(entries), pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id) => ({
        refresh: async () => {
          refreshCalls.push(id);
          const entry = entries.find((candidate) => candidate.id === id);
          return entry ? structuredClone(entry) : null;
        },
        setMetadata: async (patch) => {
          writes.push({ id, patch });
        },
      }),
    },
  };
  const preferred = "Z:\\no-such-preferred-directory";
  const transport = createWorkspaceMetadataTelemetryTransport({ getPreferredDirectory: () => preferred });
  for (let tick = 0; tick < 5; tick += 1) {
    const signal = telemetrySignal({ sampledAt: T0 + tick * 60_000 });
    assert.equal(await transport.write(api, signal), true, `consecutive double-fallback write ${tick + 1}/5 must stay true`);
    assert.equal(writes.at(-1).id, "w-other-1", `write ${tick + 1}/5 stays on the first legal fallback carrier without alternating`);
  }
  assert.deepEqual(writes.map((write) => write.id), ["w-other-1", "w-other-1", "w-other-1", "w-other-1", "w-other-1"]);
  assert.equal(listCalls, 1, "five consecutive writes on the stable fallback perform exactly one workspaces.list call");
  assert.deepEqual(refreshCalls, ["w-other-1", "w-other-1", "w-other-1", "w-other-1"]);
});

test("R133-r3 R2-MUST-01: preferred carrier w-a losing eligibility via background/archivingAt falls back to w-b, which then serves writes 3 and 4 without extra listing", async () => {
  const scenarios = [
    { name: "background", mutate: (entry) => { entry.background = true; } },
    { name: "archivingAt", mutate: (entry) => { entry.archivingAt = iso(T0); } },
  ];
  const failures = [];
  for (const scenario of scenarios) {
    try {
      const entries = [
        { id: "w-a", workspaceDirectory: "E:\\ai-workspace\\preferred" },
        { id: "w-b", workspaceDirectory: "E:\\ai-workspace\\fallback" },
      ];
      let listCalls = 0;
      const writes = [];
      const refreshCalls = [];
      const api = {
        workspaces: {
          list: async () => {
            listCalls += 1;
            return { entries: structuredClone(entries), pageInfo: { hasMore: false, nextCursor: null } };
          },
          ref: (id) => ({
            refresh: async () => {
              refreshCalls.push(id);
              const entry = entries.find((candidate) => candidate.id === id);
              return entry ? structuredClone(entry) : null;
            },
            // Real Paseo 0.22.4 accepts setMetadata even on an ineligible workspace; the transport must not call it for w-a.
            setMetadata: async (patch) => {
              writes.push({ id, patch });
            },
          }),
        },
      };
      const preferred = "E:\\ai-workspace\\preferred";
      const transport = createWorkspaceMetadataTelemetryTransport({ getPreferredDirectory: () => preferred });

      assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 })), true, `${scenario.name}: write 1 caches preferred w-a`);
      assert.deepEqual(writes.map((write) => write.id), ["w-a"]);
      assert.equal(listCalls, 1);

      scenario.mutate(entries[0]);
      assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 + 60_000 })), true, `${scenario.name}: write 2 invalidates w-a and falls back to w-b`);
      assert.deepEqual(writes.map((write) => write.id), ["w-a", "w-b"], `${scenario.name}: ineligible preferred w-a is never written again`);
      assert.equal(listCalls, 2, `${scenario.name}: write 2 performs the one fail-closed full list fallback`);

      assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 + 120_000 })), true, `${scenario.name}: write 3 must keep reusing the legal fallback w-b (must not fail)`);
      assert.equal(await transport.write(api, telemetrySignal({ sampledAt: T0 + 180_000 })), true, `${scenario.name}: write 4 must keep reusing the legal fallback w-b`);
      assert.deepEqual(writes.map((write) => write.id), ["w-a", "w-b", "w-b", "w-b"], `${scenario.name}: writes 3 and 4 stay on fallback w-b`);
      assert.equal(listCalls, 2, `${scenario.name}: writes 3 and 4 add zero workspaces.list calls after the fallback`);
      assert.equal(refreshCalls.filter((id) => id === "w-a").length, 1, `${scenario.name}: only write 2 rechecked and rejected the former preferred carrier w-a`);
      assert.equal(refreshCalls.filter((id) => id === "w-b").length, 2, `${scenario.name}: writes 3 and 4 each performed directed refresh() on cached fallback w-b`);
    } catch (error) {
      failures.push(`${scenario.name}: ${error.message}`);
    }
  }
  assert.deepEqual(failures, [], `R2-MUST-01 fallback recovery failures:\n${failures.join("\n")}`);
});

test("R133-r3 R2-SUG-01: untrack clears the in-flight single-flight slot so the same agentId re-registers with a new underlying read and fresh timeout budget", async () => {
  const gate1 = createDeferred();
  const gate2 = createDeferred();
  let calls = 0;
  const world = createReminderWorld({
    agentIds: ["ctrl-reuse"],
    controllerRefreshTimeoutMs: 25,
    readController: () => {
      calls += 1;
      return calls === 1 ? gate1.promise : gate2.promise;
    },
  });
  try {
    world.reminder.onVerified("ctrl-reuse", world.paseo);
    world.clock.advance(0);
    await flush(40);
    assert.equal(calls, 1, "first registration launches underlying read #1");
    assert.ok(world.clock.active().some((timer) => timer.ms === 25), "first registration holds a 25ms bounded timeout timer");

    world.reminder.untrack("ctrl-reuse");
    await flush(20);
    assert.equal(world.clock.active().filter((timer) => timer.ms <= 25).length, 0, "untrack cancels the old wait timer immediately");
    // 10ms pass while old read #1 is still unsettled; it must no longer own ctrl-reuse's slot.
    world.clock.advance(10);
    await flush(10);

    world.reminder.onVerified("ctrl-reuse", world.paseo);
    world.clock.advance(0);
    await flush(40);
    assert.equal(calls, 2, "re-registering the same agentId after untrack must launch a fresh underlying read, never join the cancelled old request");
    const freshTimers = world.clock.active().filter((timer) => timer.ms <= 25);
    assert.equal(freshTimers.length, 1, "re-registered controller holds exactly one bounded timeout timer");
    assert.equal(freshTimers[0].ms, 25, "new registration gets the full fresh 25ms budget, not the old request's remaining 15ms budget");

    gate2.resolve(healthyReadResult("ctrl-reuse", validControllerMetadata()));
    await world.settle();
    assert.equal(world.reminder.getDiagnostics().controllers.find((controller) => controller.agentId === "ctrl-reuse")?.projectionStatus, "valid");
    assert.deepEqual(world.sends.map((send) => send.agentId), ["ctrl-reuse"], "the fresh underlying read settles normally and wakes the re-registered controller");
    assert.equal(world.clock.active().filter((timer) => timer.ms <= 25).length, 0);
  } finally {
    gate1.resolve({ ok: false });
    gate2.resolve({ ok: false });
    world.dispose();
    await flush(20);
  }
});
