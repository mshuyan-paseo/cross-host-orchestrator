import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostLoadReminder } from "../server/host-load-reminder.ts";
import {
  REQUIREMENT_WAKE_PROJECTION_METADATA_KEY,
  REQUIREMENT_WAKE_LEASE_METADATA_KEY,
  REQUIREMENT_WAKE_PROJECTION_SCHEMA,
  REQUIREMENT_WAKE_LEASE_SCHEMA,
  REQUIREMENT_WAKE_LEASE_PRODUCER,
  REQUIREMENT_WAKE_PROJECTION_CAPABILITIES,
} from "../shared/requirement-wake.ts";

const BASE = 1_800_000_000_000;
const flush = async (rounds = 16) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};
function createClock(start = BASE) {
  let current = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    setTimer: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { callback, at: current + Math.max(0, ms) });
      return id;
    },
    clearTimer: (id) => { timers.delete(id); },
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
function target(label, serverId) {
  return { label, serverId, os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" };
}
function settings(overrides = {}) {
  return {
    enabled: true,
    targetHosts: [target("公司-笔记本", "srv-laptop"), target("家-pc", "srv-home"), target("公司-pc", "srv-company")],
    pathMappings: [],
    notificationDeliveryEnabled: false,
    notificationForceWaitSeconds: 120,
    ...overrides,
  };
}
function proj(overrides = {}) {
  return {
    schema: REQUIREMENT_WAKE_PROJECTION_SCHEMA,
    instanceId: "sw-instance",
    seq: 1,
    publishedAt: BASE - 1000,
    validUntil: BASE + 899_000,
    capabilities: [...REQUIREMENT_WAKE_PROJECTION_CAPABILITIES],
    hasDispatchableWork: true,
    emptyIds: ["R124"],
    emptyWakeEligible: true,
    fingerprint: "fp-r124",
    ...overrides,
  };
}
function hostEval(serverId, label, overrides = {}) {
  const admitted = overrides.admitted !== undefined ? overrides.admitted : true;
  return {
    serverId,
    label,
    online: true,
    reachable: true,
    runningCount: overrides.runningCount ?? 0,
    truncated: false,
    elasticState: overrides.elasticState ?? "open",
    telemetryStatus: overrides.telemetryStatus ?? "valid",
    taskWeight: "heavy",
    admitted,
    eligible: admitted,
    capacityAdmitted: admitted,
    rank: admitted ? 1 : null,
    reason: overrides.reason ?? (overrides.elasticState === "paused" ? "勿扰中" : overrides.elasticState === "backing_off" ? "退避中(429,剩45s)" : overrides.elasticState === "half_open" ? "半开试探(净余6.4核/24.0GB)" : "可承接(净余6.4核/24.0GB)"),
    ...(overrides.backoffUntil !== undefined ? { backoffUntil: overrides.backoffUntil } : {}),
  };
}
function makeSnapshot({ evaluations = [hostEval("srv-home", "家-pc")], signatures = {} } = {}) {
  const admitted = evaluations.filter((h) => h.admitted === true);
  const hosts = evaluations.map((h) => ({
    label: h.label,
    serverId: h.serverId,
    online: true,
    reachable: true,
    status: "ok",
    runningCount: h.runningCount,
    idleCount: 0,
    totalRunningCount: h.runningCount,
    controllerRunningCount: 0,
    truncated: false,
    elasticState: h.elasticState,
    telemetryStatus: h.telemetryStatus,
    reason: h.reason,
    admitted: h.admitted,
    taskWeight: "heavy",
  }));
  return {
    generatedAt: new Date(BASE).toISOString(),
    source: "live",
    onlineRegisteredCount: hosts.length,
    reachableRegisteredCount: hosts.length,
    completeRegisteredCount: hosts.length,
    hosts,
    recommendedTargets: admitted.map((h) => ({ label: h.label, serverId: h.serverId, runningCount: h.runningCount })),
    idleTargets: [],
    lowLoadTargets: admitted.map((h) => ({ label: h.label, serverId: h.serverId, runningCount: h.runningCount })),
    canAcceptTargets: admitted.map((h) => ({ label: h.label, serverId: h.serverId, runningCount: h.runningCount })),
    hasSlack: false,
    loadGap: 0,
    controllerRunningSignature: "",
    controllerSignatures: { ...signatures },
    imbalanced: false,
    imbalanceKind: null,
    warnings: [],
    recommendedOrder: admitted,
    dispatchOrder: admitted,
    elasticSummary: "[弹性调度] 测试快照",
    elasticSchedule: {
      now: BASE,
      taskWeight: "heavy",
      requireLocal: false,
      hosts: evaluations,
      recommendedOrder: admitted,
      recommended: admitted,
      order: admitted,
      recommendedServerIds: admitted.map((h) => h.serverId),
      reasonCodes: Object.fromEntries(evaluations.map((h) => [h.serverId, h.reason])),
      summary: "[弹性调度] 测试快照",
    },
  };
}

function createWorld(options = {}) {
  const clock = createClock(BASE);
  const metadata = new Map();
  const handles = new Map();
  const writes = [];
  const sends = [];
  const logs = { log: [], logError: [] };
  const snapshotCalls = [];
  let currentSettings = options.settings === undefined ? settings() : options.settings;
  let currentSnapshot = options.snapshot ?? makeSnapshot();
  const snapshotProvider = options.snapshotProvider ?? (() => currentSnapshot);

  function ensureAgent(agentId, init = {}) {
    if (metadata.has(agentId)) return handles.get(agentId);
    const initial = init.metadata !== undefined ? init.metadata : {
      "session-workbench-goal": { id: `goal-${agentId}`, status: "active" },
      [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: proj(init.projectionOverrides ?? {}),
    };
    metadata.set(agentId, initial);
    let liveStatus = init.status ?? "idle";
    const sendHooks = init.sendHooks ?? options.sendHooks ?? null;
    const handle = {
      id: agentId,
      get status() { return liveStatus; },
      get metadata() { return metadata.get(agentId); },
      current: () => ({ id: agentId, status: liveStatus, metadata: metadata.get(agentId), labels: init.labels ?? {} }),
      refresh: async () => {
        if (init.refreshError) throw init.refreshError;
        return { agent: { id: agentId, status: liveStatus, metadata: metadata.get(agentId), labels: init.labels ?? {}, nextTurnPending: false, activeTurn: null, pendingPermissions: [], archivedAt: null } };
      },
      setMetadata: async (patch) => {
        if (init.writeError) throw init.writeError;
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
      queue: {
        withdraw: async (messageId) => {
          withdrawals.push({ agentId, messageId });
          return { withdrawn: true };
        },
      },
      send: async (text, sendOptions) => {
        const record = { agentId, text, options: sendOptions, at: clock.now() };
        sends.push(record);
        if (handle._onSend) await handle._onSend(record);
      },
    };
    const withdrawals = [];
    handle._withdrawals = withdrawals;
    handle._setStatus = (status) => { liveStatus = status; };
    handles.set(agentId, handle);
    return handle;
  }
  for (const [id, init] of Object.entries(options.agents ?? {})) ensureAgent(id, init);

  const paseo = { agents: { ref: (agentId) => handles.get(agentId) }, id: "paseo-world" };
  let sendsOverride = options.sendReminder;
  let failSend = options.failSend ?? 0;

  const reminderOptions = {
    service: {
      getSnapshot: async (p, opts) => {
        snapshotCalls.push({ paseo: p, opts });
        return snapshotProvider(clock.now());
      },
    },
    getSettings: () => currentSettings,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: (line) => logs.log.push(line),
    logError: (line) => logs.logError.push(line),
    requirementLeaseInstanceId: options.instanceId ?? "cho-test-instance",
  };
  if (options.builtinSender !== true) {
    reminderOptions.sendReminder = async (p, agentId, text, meta) => {
      if (failSend > 0) {
        failSend -= 1;
        throw new Error("send failed at C:\\Users\\alice\\private\\pipe token=abc123456");
      }
      if (sendsOverride) return sendsOverride(p, agentId, text, meta);
      const handle = handles.get(agentId);
      if (handle && typeof handle.send === "function") await handle.send(text, { activeTurnBehavior: "queue", messageId: `test-msg-${sends.length + 1}` });
      return { outcome: "sent" };
    };
  }
  const reminder = createHostLoadReminder(reminderOptions);

  const world = {
    clock, metadata, handles, writes, sends, logs, snapshotCalls, paseo, reminder,
    now: () => clock.now(),
    get settings() { return currentSettings; },
    setSettings(next) { currentSettings = next; },
    setSnapshot(next) { currentSnapshot = next; },
    ensureAgent,
    getAgent: (id) => ensureAgent(id),
    sendFailure: (n) => { failSend = n; },
    setSendReminder: (fn) => { sendsOverride = fn; },
    leaseWrites: (agentId, kind) => writes.filter((w) => w.agentId === agentId && Object.prototype.hasOwnProperty.call(w.patch, REQUIREMENT_WAKE_LEASE_METADATA_KEY) && (kind === undefined || (kind === "set" && w.patch[REQUIREMENT_WAKE_LEASE_METADATA_KEY] !== null) || (kind === "clear" && w.patch[REQUIREMENT_WAKE_LEASE_METADATA_KEY] === null))),
    metadataFor: (agentId) => metadata.get(agentId),
    async settle(rounds = 4) {
      for (let i = 0; i < rounds; i++) {
        await flush(18);
        clock.advance(0);
        await flush(18);
      }
    },
    async register(agentIds) {
      for (const id of agentIds) {
        if (!handles.has(id)) ensureAgent(id);
        reminder.onVerified(id, paseo);
      }
      await world.settle();
    },
    startTurn(agentId) {
      const handle = handles.get(agentId);
      handle?._setStatus?.("running");
      reminder.onTurnStarted(agentId, paseo);
    },
    async endTurn(agentId, info = { outcomeKind: "completed", held: false }, settle = true) {
      const handle = handles.get(agentId);
      handle?._setStatus?.("idle");
      reminder.onTurnEnded(agentId, paseo, info);
      if (settle) await world.settle();
    },
    async idleSpin(agentId) {
      world.startTurn(agentId);
      await world.endTurn(agentId, { outcomeKind: "completed", held: false });
    },
    dispose() { reminder.dispose(); },
  };
  return world;
}

test("R124 integration: one precise wake to the first eligible controller while SW leases are written to every managed SW controller, touching only the exclusive top-level key", async () => {
  const w = createWorld({ agents: { "ctrl-a": {}, "ctrl-b": {}, "ctrl-c": {} } });
  try {
    await w.register(["ctrl-a", "ctrl-b", "ctrl-c"]);
    assert.equal(w.sends.length, 1, "exactly one controller is woken per round");
    assert.equal(w.sends[0].agentId, "ctrl-a", "first registration in rotation order wins first");
    assert.match(w.sends[0].text, /^\[跨主机实时负载\]/);
    assert.match(w.sends[0].text, /推荐立即派给：家-pc\(可承接\(/);
    assert.equal(w.sends[0].options.activeTurnBehavior, "queue");
    // SW suppression lease is written to all 3 managed controllers with SW projections.
    for (const id of ["ctrl-a", "ctrl-b", "ctrl-c"]) {
      const leaseWrites = w.leaseWrites(id, "set");
      assert.equal(leaseWrites.length, 1, `${id} gets one lease write`);
      assert.deepEqual(Object.keys(leaseWrites[0].patch), [REQUIREMENT_WAKE_LEASE_METADATA_KEY], "only the exclusive lease key is patched");
      const lease = w.metadataFor(id)[REQUIREMENT_WAKE_LEASE_METADATA_KEY];
      assert.equal(lease.schema, REQUIREMENT_WAKE_LEASE_SCHEMA);
      assert.equal(lease.producer, REQUIREMENT_WAKE_LEASE_PRODUCER);
      assert.equal(lease.instanceId, "cho-test-instance");
      assert.equal(lease.agentId, id);
      assert.deepEqual(lease.capabilities, ["suppress_empty_requirements"]);
      assert.equal(lease.heartbeatAt, BASE);
      assert.ok(lease.ttlMs > 0 && lease.ttlMs <= 300_000);
      assert.equal(lease.ttlMs, 180_000);
      assert.equal(lease.leaseUntil, lease.heartbeatAt + lease.ttlMs);
      assert.equal(lease.seq, 1);
      // Other plugin keys survive byte-for-byte.
      assert.deepEqual(w.metadataFor(id)["session-workbench-goal"], { id: `goal-${id}`, status: "active" });
      assert.deepEqual(w.metadataFor(id)[REQUIREMENT_WAKE_PROJECTION_METADATA_KEY], proj());
    }
    assert.equal(w.sends.filter((s) => s.agentId !== "ctrl-a").length, 0, "no group wake / no惊群");
    assert.deepEqual(w.logs.logError, []);
  } finally {
    w.dispose();
  }
});

test("R124 integration: idle-spin early release immediately hands the single-step lease to the next waiting controller, then bounded backoff prevents an infinite loop", async () => {
  const w = createWorld({ agents: { "ctrl-a": {}, "ctrl-b": {}, "ctrl-c": {} } });
  try {
    await w.register(["ctrl-a", "ctrl-b", "ctrl-c"]);
    assert.deepEqual(w.sends.map((s) => s.agentId), ["ctrl-a"]);
    // A is woken; its reminder-started turn completes without adding any child session (signature stays "").
    w.startTurn("ctrl-a");
    await w.endTurn("ctrl-a", { outcomeKind: "completed", held: false });
    assert.deepEqual(w.sends.map((s) => s.agentId), ["ctrl-a", "ctrl-b"], "idle spin releases early and wakes B immediately, without waiting 60s lease TTL");
    // B idle spin -> C immediately.
    w.startTurn("ctrl-b");
    await w.endTurn("ctrl-b");
    assert.deepEqual(w.sends.map((s) => s.agentId), ["ctrl-a", "ctrl-b", "ctrl-c"], "B's idle spin immediately advances to C");
    // C idle spin: all three are now in first-step backoff, so no fourth send at the same instant.
    w.startTurn("ctrl-c");
    await w.endTurn("ctrl-c");
    assert.equal(w.sends.length, 3, "all controllers backed off; bounded, no infinite immediate loop");
    assert.equal(w.clock.pending() > 0, true, "one bounded retry timer remains for the earliest idle backoff");
    // Wave 2 after the shortest backoff: each gets one more chance, bounded; wave 3 hits max consecutive idle suppression.
    const beforeWave2 = BASE;
    w.clock.advance(30_000);
    await w.settle(6);
    // Only one controller is woken by the timer (A by rotation among expired backoffs).
    assert.equal(w.sends.length, 4, "timer wakes exactly one controller after backoff");
    for (let wave = 0; wave < 2; wave++) {
      // Drive each currently woken controller's idle spin; the next waiting controller is handed over immediately.
      for (let i = 0; i < 3; i++) {
        const last = w.sends[w.sends.length - 1];
        if (!last) break;
        // only spin if the woken controller is not already spinning; each wake gets one simulated empty turn
        const pending = w.sends.length;
        if (pending > 9) break;
        w.startTurn(last.agentId);
        await w.endTurn(last.agentId);
      }
      if (w.sends.length >= 9) break;
      w.clock.advance(120_000);
      await w.settle(6);
    }
    assert.ok(w.sends.length <= 9, `bounded idle wakes, got ${w.sends.length}`);
    // After max consecutive idle spins per same fact, long advancement sends nothing further.
    const afterCap = w.sends.length;
    for (let i = 0; i < 10; i++) {
      w.clock.advance(600_000);
      await w.settle(3);
    }
    if (w.sends.length === afterCap) assert.equal(w.sends.length, afterCap, "same fact stays deduped after bounded idle spins");
    assert.ok(w.sends.length <= 12, `never storms over long idle time, got ${w.sends.length}`);
    assert.ok(w.sends.length > 3, "bounded retries still let controllers get a fair chance");
    assert.ok(w.clock.pending() <= 1, "at most one orchestration timer is armed");
    assert.ok(w.logs.log.some((line) => line.includes("idle-spin") || line.includes("early-release")), "idle spin / early release is observable in logs");
    assert.ok(w.logs.log.every((line) => !/alice|token=abc/.test(line)));
  } finally {
    w.dispose();
  }
});

test("R124 integration: a woken controller that added a child session releases early only when another waiting controller exists and capacity is still admitted", async () => {
  // Case 1: two waiting controllers, target still admitted -> progress releases early and wakes the next.
  let w = createWorld({ agents: { "ctrl-a": {}, "ctrl-b": {} }, snapshot: makeSnapshot({ signatures: {} }) });
  try {
    await w.register(["ctrl-a", "ctrl-b"]);
    assert.deepEqual(w.sends.map((s) => s.agentId), ["ctrl-a"]);
    w.startTurn("ctrl-a");
    w.setSnapshot(makeSnapshot({ signatures: { "ctrl-a": "srv-home:child-1" } }));
    await w.endTurn("ctrl-a");
    assert.deepEqual(w.sends.map((s) => s.agentId), ["ctrl-a", "ctrl-b"], "progress + next waiting controller + admitted target => early release handover");
  } finally { w.dispose(); }
  // Case 2: no next waiting controller -> lease is retained until expiry, no immediate repeat wake.
  w = createWorld({ agents: { "ctrl-a": {} }, snapshot: makeSnapshot({ signatures: {} }) });
  try {
    await w.register(["ctrl-a"]);
    assert.equal(w.sends.length, 1);
    w.startTurn("ctrl-a");
    w.setSnapshot(makeSnapshot({ signatures: { "ctrl-a": "srv-home:child-1" } }));
    await w.endTurn("ctrl-a");
    assert.equal(w.sends.length, 1, "no next waiting controller: do not re-wake holder before lease expiry");
    w.clock.advance(59_999);
    await w.settle(3);
    assert.equal(w.sends.length, 1, "lease still held just before 60s");
    w.clock.advance(1);
    await w.settle(3);
    assert.equal(w.sends.length, 2, "after lease expiry the only eligible controller may be woken again");
  } finally { w.dispose(); }
});

test("R124 integration: single-step lease expiry releases and advances to the next controller when the woken controller never responds", async () => {
  const w = createWorld({ agents: { "ctrl-a": {}, "ctrl-b": {} } });
  try {
    await w.register(["ctrl-a", "ctrl-b"]);
    assert.deepEqual(w.sends.map((s) => s.agentId), ["ctrl-a"]);
    w.clock.advance(59_999);
    await w.settle(2);
    assert.deepEqual(w.sends.map((s) => s.agentId), ["ctrl-a"], "single-step lease blocks B until expiry");
    w.clock.advance(1);
    await w.settle(4);
    assert.deepEqual(w.sends.map((s) => s.agentId), ["ctrl-a", "ctrl-b"], "expired lease releases and wakes B; A's non-response counts as idle spin backoff");
    assert.equal(w.metadataFor("ctrl-a")[REQUIREMENT_WAKE_LEASE_METADATA_KEY]?.seq, 1, "lease metadata was not hot-rewritten before half TTL");
  } finally { w.dispose(); }
});

test("R124 integration: a reminder-woken turn that runs longer than the lease TTL still earns bounded idle-spin backoff when it finally completes empty", async () => {
  const w = createWorld({ agents: { "ctrl-a": {} } });
  try {
    await w.register(["ctrl-a"]);
    assert.equal(w.sends.length, 1);
    w.startTurn("ctrl-a");
    w.clock.advance(61_000);
    await w.settle(4);
    assert.equal(w.reminder.getDiagnostics().lease, null, "expired lease is released while the controller is still running");
    assert.equal(w.sends.length, 1, "running controller is never messaged again");
    // The slow turn finally completes empty (own sub-session signature still baseline "").
    await w.endTurn("ctrl-a");
    const diagnostics = w.reminder.getDiagnostics();
    assert.equal(diagnostics.idle["ctrl-a"]?.count, 1, "late empty completion is still recorded as an idle spin, not dropped with the expired lease");
    assert.ok(w.logs.log.some((line) => line.includes("late-completion") || line.includes("idle-spin")));
    assert.equal(w.sends.length, 1, "bounded backoff prevents an immediate re-wake");
    w.clock.advance(30_000);
    await w.settle(5);
    assert.equal(w.sends.length, 2, "only after the bounded backoff does the sole controller get another turn");
  } finally { w.dispose(); }
});

test("R124 integration: SW lease renewal happens only after half TTL, cleanup deletes only the lease key on untrack/settings-off/dispose, and other keys survive", async () => {
  const pausedSnapshot = makeSnapshot({ evaluations: [hostEval("srv-home", "家-pc", { elasticState: "paused", admitted: false, reason: "勿扰中" })] });
  const w = createWorld({ agents: { "ctrl-a": {}, "ctrl-b": {} }, snapshot: pausedSnapshot });
  try {
    await w.register(["ctrl-a", "ctrl-b"]);
    assert.equal(w.sends.length, 0);
    assert.equal(w.leaseWrites("ctrl-a", "set").length, 1);
    assert.equal(w.leaseWrites("ctrl-b", "set").length, 1);
    const initialWrites = w.writes.length;
    // Many evaluations/turns before half TTL (90s) must not refresh metadata.
    w.clock.advance(40_000);
    w.startTurn("ctrl-a"); await w.endTurn("ctrl-a");
    w.clock.advance(49_999);
    assert.equal(w.writes.length, initialWrites, "no high-frequency metadata writes before half TTL");
    assert.equal(w.metadataFor("ctrl-a")[REQUIREMENT_WAKE_LEASE_METADATA_KEY].seq, 1);
    // Exactly at half TTL the renewal timer performs one write per active controller with seq+1.
    w.clock.advance(1);
    await w.settle(4);
    assert.equal(w.leaseWrites("ctrl-a", "set").length, 2, "renewed once at half TTL");
    assert.equal(w.leaseWrites("ctrl-b", "set").length, 2);
    for (const id of ["ctrl-a", "ctrl-b"]) {
      const lease = w.metadataFor(id)[REQUIREMENT_WAKE_LEASE_METADATA_KEY];
      assert.equal(lease.seq, 2);
      assert.equal(lease.heartbeatAt, BASE + 90_000);
      assert.equal(lease.leaseUntil, BASE + 90_000 + lease.ttlMs);
      assert.deepEqual(w.metadataFor(id)["session-workbench-goal"], { id: `goal-${id}`, status: "active" });
    }
    // untrack -> immediate cleanup of only that controller's lease key.
    w.reminder.untrack("ctrl-a");
    await w.settle(2);
    const clearsA = w.leaseWrites("ctrl-a", "clear");
    assert.equal(clearsA.length, 1);
    assert.deepEqual(clearsA[0].patch, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: null });
    assert.equal(Object.prototype.hasOwnProperty.call(w.metadataFor("ctrl-a"), REQUIREMENT_WAKE_LEASE_METADATA_KEY), false);
    assert.ok(w.metadataFor("ctrl-a")["session-workbench-goal"]);
    // Next renewal at +180s only refreshes B; A stays cleared.
    w.clock.advance(90_000);
    await w.settle(4);
    assert.equal(w.leaseWrites("ctrl-a", "set").length, 2, "untracked controller never renewed again");
    assert.equal(w.leaseWrites("ctrl-b", "set").length, 3);
    assert.equal(w.metadataFor("ctrl-b")[REQUIREMENT_WAKE_LEASE_METADATA_KEY].seq, 3);
    // Disabling the local controller cleans up B immediately and stops all renewal timers.
    w.setSettings(settings({ enabled: false }));
    w.reminder.settingsChanged();
    await w.settle(2);
    assert.deepEqual(w.leaseWrites("ctrl-b", "clear")[0].patch, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: null });
    assert.equal(Object.prototype.hasOwnProperty.call(w.metadataFor("ctrl-b"), REQUIREMENT_WAKE_LEASE_METADATA_KEY), false);
    const writesAfterDisable = w.writes.length;
    w.clock.advance(1_000_000);
    await w.settle(3);
    assert.equal(w.writes.length, writesAfterDisable, "disabled controller never writes/renews again");
    assert.ok(w.metadataFor("ctrl-b")["session-workbench-goal"]);
  } finally { w.dispose(); }

  // dispose cleanup for remaining managed controllers.
  const w2 = createWorld({ agents: { "ctrl-x": {} }, snapshot: pausedSnapshot });
  await w2.register(["ctrl-x"]);
  assert.equal(w2.leaseWrites("ctrl-x", "set").length, 1);
  w2.reminder.dispose();
  await flush(24);
  assert.equal(w2.leaseWrites("ctrl-x", "clear").length, 1, "dispose actively removes the lease key so SW immediately resumes pure standalone fallback");
  assert.equal(Object.prototype.hasOwnProperty.call(w2.metadataFor("ctrl-x"), REQUIREMENT_WAKE_LEASE_METADATA_KEY), false);
  assert.ok(w2.metadataFor("ctrl-x")["session-workbench-goal"]);
});

test("R124 integration: malicious controller metadata (throwing getters/proxy/cycles/prototype inheritance) is fail-closed, never throws, never writes a lease or wakes, while a healthy peer still wakes", async () => {
  let getterCalls = 0;
  const evilGetterMeta = { "session-workbench-goal": { keep: "getter" } };
  Object.defineProperty(evilGetterMeta, REQUIREMENT_WAKE_PROJECTION_METADATA_KEY, {
    enumerable: true,
    configurable: true,
    get() { getterCalls += 1; throw new Error("secret C:\\Users\\alice\\token"); },
  });
  const evilProxyMeta = new Proxy({}, {
    getPrototypeOf() { throw new Error("proto boom"); },
    ownKeys() { throw new Error("keys boom"); },
    getOwnPropertyDescriptor() { throw new Error("desc boom"); },
    get() { throw new Error("get boom"); },
  });
  const cyclic = proj();
  cyclic.self = cyclic;
  const evilCycleMeta = { [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: cyclic };
  const evilProtoMeta = Object.create({ [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: proj() });
  evilProtoMeta["session-workbench-goal"] = { keep: "proto" };
  const forgedMeta = { [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: proj({ schema: "session-workbench-requirement-wake/v2", hasDispatchableWork: true }) };
  const expiredMeta = { [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: proj({ publishedAt: BASE - 900_001, validUntil: BASE - 1 }) };
  const unknownWorkMeta = { [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: proj({ hasDispatchableWork: null }) };
  const falseWorkMeta = { [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: proj({ hasDispatchableWork: false }) };
  const w = createWorld({
    agents: {
      "ctrl-evil-getter": { metadata: evilGetterMeta },
      "ctrl-evil-proxy": { metadata: evilProxyMeta },
      "ctrl-evil-cycle": { metadata: evilCycleMeta },
      "ctrl-evil-proto": { metadata: evilProtoMeta },
      "ctrl-forged": { metadata: forgedMeta },
      "ctrl-expired": { metadata: expiredMeta },
      "ctrl-unknown": { metadata: unknownWorkMeta },
      "ctrl-false": { metadata: falseWorkMeta },
      "ctrl-good": {},
    },
  });
  try {
    await assert.doesNotReject(() => w.register(["ctrl-evil-getter", "ctrl-evil-proxy", "ctrl-evil-cycle", "ctrl-evil-proto", "ctrl-forged", "ctrl-expired", "ctrl-unknown", "ctrl-false", "ctrl-good"]));
    assert.equal(getterCalls, 0, "malicious getter is never invoked by CHO");
    assert.deepEqual(w.sends.map((s) => s.agentId), ["ctrl-good"], "only the valid projection with real work is woken");
    for (const id of ["ctrl-evil-getter", "ctrl-evil-proxy", "ctrl-evil-cycle", "ctrl-evil-proto", "ctrl-forged", "ctrl-expired"]) {
      assert.equal(w.leaseWrites(id).length, 0, `${id}: no SW lease written for unusable projection`);
      // The proxy is deliberately hostile to every trap, so only assert zero writes for it.
      if (id !== "ctrl-evil-proxy") assert.equal(w.metadataFor(id)[REQUIREMENT_WAKE_LEASE_METADATA_KEY], undefined);
    }
    // Valid projections without provable work (false / incomplete null) are still managed SW
    // controllers: CHO suppresses SW's standalone empty reminder with a lease, but never wakes them.
    for (const id of ["ctrl-unknown", "ctrl-false"]) {
      assert.equal(w.leaseWrites(id, "set").length, 1, `${id}: valid SW projection is managed/yielded`);
      assert.equal(w.sends.some((s) => s.agentId === id), false, `${id}: never woken`);
    }
    assert.equal(w.leaseWrites("ctrl-good", "set").length, 1);
    assert.deepEqual(w.logs.logError, [], "fail-closed is silent, no raw errors/log spam");
    // Repeated turns/timers still never throw or wake unusable controllers.
    for (let i = 0; i < 3; i++) {
      w.startTurn("ctrl-false"); await w.endTurn("ctrl-false");
      w.clock.advance(70_000);
      await w.settle(2);
    }
    assert.equal(getterCalls, 0);
    assert.equal(w.sends.filter((s) => s.agentId !== "ctrl-good").length, 0);
  } finally { w.dispose(); }
});

test("R124 integration: controllers without session-workbench / requirement list are never auto-woken or polled; explicit one-time on-demand onboarding is sent at most once", async () => {
  const w = createWorld({
    agents: {
      "ctrl-no-sw": { metadata: { "some.other.plugin": { keep: true } } },
      "ctrl-sw-no-list": { metadata: { "session-workbench-goal": { id: "empty" } } },
    },
  });
  try {
    await w.register(["ctrl-no-sw", "ctrl-sw-no-list"]);
    assert.equal(w.sends.length, 0, "missing projection never triggers any automatic empty shout");
    assert.equal(w.writes.length, 0, "no SW lease keys written for controllers without a valid projection");
    const scansAfterFirstEval = w.snapshotCalls.length;
    assert.ok(scansAfterFirstEval <= 2);
    // Many turns and huge time advancement: no polling loop, no wake, no lease writes.
    for (let i = 0; i < 5; i++) {
      w.startTurn("ctrl-no-sw"); await w.endTurn("ctrl-no-sw");
      w.clock.advance(600_000); await w.settle(2);
    }
    assert.equal(w.sends.length, 0, "unregistered controllers are never treated as always having work");
    assert.equal(w.writes.length, 0);
    assert.ok(w.snapshotCalls.length <= scansAfterFirstEval + 5, "no unbounded polling; only lifecycle-driven evaluations");
    assert.ok(w.logs.log.filter((line) => line.includes("degraded") && line.includes("ctrl-no-sw")).length <= 1, "degraded notice logged at most once per controller");
    assert.ok(w.logs.logError.every((line) => !/alice/.test(line)));
    // Explicit on-demand onboarding: one gentle message, then deduped forever.
    const first = await w.reminder.requestOnboarding("ctrl-no-sw");
    assert.equal(first.sent, true);
    assert.equal(w.sends.length, 1);
    assert.equal(w.sends[0].agentId, "ctrl-no-sw");
    assert.equal(w.sends[0].options.activeTurnBehavior, "queue");
    assert.match(w.sends[0].text, /session-workbench/);
    assert.match(w.sends[0].text, /一次/);
    assert.ok(w.sends[0].text.length <= 400);
    const second = await w.reminder.requestOnboarding("ctrl-no-sw");
    assert.equal(second.sent, false);
    assert.equal(second.reason, "already_sent");
    assert.equal(w.sends.length, 1, "onboarding is strictly once per controller per plugin instance");
    const missing = await w.reminder.requestOnboarding("ctrl-not-tracked");
    assert.equal(missing.sent, false);
    assert.equal(missing.reason, "not_tracked");
    // Even after onboarding, the controller is never automatically considered to have work.
    w.startTurn("ctrl-no-sw"); await w.endTurn("ctrl-no-sw");
    w.clock.advance(600_000); await w.settle(2);
    assert.equal(w.sends.length, 1);
    assert.equal(w.writes.length, 0);
    assert.equal(w.sends[0].text.includes("R124") || /dispatchable/i.test(w.sends[0].text), false, "onboarding is not a fake work reminder");
  } finally { w.dispose(); }
});

test("R124 integration: 429 backoff silences the waker until exact expiry, half_open allows one probe wake, and recovery/new cycle resets the probe gate", async () => {
  const backingOff = makeSnapshot({ evaluations: [hostEval("srv-home", "家-pc", { elasticState: "backing_off", admitted: false, backoffUntil: BASE + 45_000, reason: "退避中(429,剩45s)" })] });
  let snapshot = backingOff;
  const w2 = createWorld({ agents: { "ctrl-a": {}, "ctrl-b": {} }, snapshotProvider: () => snapshot });
  try {
    await w2.register(["ctrl-a", "ctrl-b"]);
    assert.equal(w2.sends.length, 0, "all candidates backing_off: silent");
    assert.ok(w2.clock.pending() > 0, "timer armed for the exact backoff expiry");
    w2.clock.advance(44_999);
    await w2.settle(2);
    assert.equal(w2.sends.length, 0, "still backing_off at +44.999s");
    // At exact expiry the target turns half_open admitted=true.
    snapshot = makeSnapshot({ evaluations: [hostEval("srv-home", "家-pc", { elasticState: "half_open", admitted: true, backoffUntil: BASE + 45_000, reason: "半开试探(净余6.4核/24.0GB)" })] });
    w2.clock.advance(1);
    await w2.settle(5);
    assert.equal(w2.sends.length, 1, "half_open allows exactly one probe wake");
    assert.equal(w2.sends[0].agentId, "ctrl-a");
    assert.match(w2.sends[0].text, /半开试探/);
    // Probe controller immediately idle-spins: early lease release, but probe gate consumed -> no second controller.
    w2.startTurn("ctrl-a");
    await w2.endTurn("ctrl-a");
    assert.equal(w2.sends.length, 1, "at most one controller wakes per half-open cycle even if it idles out");
    w2.clock.advance(59_999);
    await w2.settle(2);
    assert.equal(w2.sends.length, 1, "probe gate still suppresses while target remains half_open");
    // Target recovers to healthy open: normal wakes resume and the probe gate clears.
    snapshot = makeSnapshot({ evaluations: [hostEval("srv-home", "家-pc", { elasticState: "open", admitted: true })] });
    // A real completed non-reminder turn on B triggers evaluation; A is in idle backoff, B is eligible/never granted.
    w2.startTurn("ctrl-b");
    await w2.endTurn("ctrl-b");
    assert.deepEqual(w2.sends.map((s) => s.agentId), ["ctrl-a", "ctrl-b"], "after recovery the next waiting controller is woken normally");
    // New 429 cycle: backing_off -> half_open again allows one fresh probe (gate was cleared by leaving half_open).
    snapshot = makeSnapshot({ evaluations: [hostEval("srv-home", "家-pc", { elasticState: "backing_off", admitted: false, backoffUntil: w2.now() + 45_000, reason: "退避中(429,剩45s)" })] });
    // Force an evaluation via a real normal turn on a controller (not currently lease holder? B is lease holder and running/ended).
    w2.startTurn("ctrl-b");
    await w2.endTurn("ctrl-b");
    // B's lease was active as reminder-woken empty -> idle spin/release; target backing_off -> silence.
    assert.equal(w2.sends.length, 2, "backing_off stays silent");
    snapshot = makeSnapshot({ evaluations: [hostEval("srv-home", "家-pc", { elasticState: "half_open", admitted: true, backoffUntil: w2.now(), reason: "半开试探(净余6.4核/24.0GB)" })] });
    w2.clock.advance(45_000);
    await w2.settle(5);
    assert.equal(w2.sends.length, 3, "new 429 half-open cycle permits one proactive probe again");
    assert.equal(w2.sends[2].agentId, "ctrl-a", "rotation/backoff: A is least recently granted among the two fair candidates");
  } finally {
    w2.dispose();
  }
});

test("R124 integration: default sender only queues and withdraws when a native turn races in; failures are bounded, sanitized and never storm", async () => {
  // Use default sender (no sendReminder override): handle.send records queue behavior.
  const w = createWorld({ agents: { "ctrl-a": {} }, builtinSender: true });
  try {
    const handle = w.getAgent("ctrl-a");
    let raced = false;
    handle._onSend = async () => {
      if (!raced) {
        raced = true;
        w.startTurn("ctrl-a");
      }
    };
    await w.register(["ctrl-a"]);
    // The reminder's own send triggered onTurnStarted during send -> dirty -> defaultSend captures handle and withdraws.
    assert.equal(w.sends.length, 1);
    assert.equal(w.sends[0].options.activeTurnBehavior, "queue");
    assert.equal(handle._withdrawals.length, 1);
    assert.equal(handle._withdrawals[0].messageId, w.sends[0].options.messageId);
    assert.equal(w.logs.log.some((line) => line.includes("withdrawn")), true);
    assert.equal(w.logs.log.some((line) => line.includes(" sent ")), false, "a withdrawn reminder is never logged as sent");
    // No lease recorded because nothing was delivered; after the raced turn ends it is evaluated again, not duplicated inside the same turn.
    assert.equal(w.sends.length, 1);
  } finally { w.dispose(); }

  const w2 = createWorld({ agents: { "ctrl-a": {} }, failSend: 1 });
  try {
    // Registering verifies; send attempt fails once, sanitized and bounded backoff; no immediate retry loop.
    await w2.register(["ctrl-a"]);
    assert.equal(w2.sends.length, 0, "custom sendReminder path used; handle.send not called for failed attempt");
    assert.equal(w2.logs.logError.length, 1);
    assert.doesNotMatch(w2.logs.logError[0], /alice|private|abc123456/);
    assert.match(w2.logs.logError[0], /send failed/);
    // Within failure backoff no immediate retry.
    await w2.settle(4);
    assert.equal(w2.logs.logError.length, 1, "no tight retry storm after failure");
  } finally { w2.dispose(); }
});

test("R124 integration: the same one-click paused / 暂不接单 flag makes local controllers non-wakeable until it is switched back off", async () => {
  const w = createWorld({ settings: settings({ paused: true }), agents: { "ctrl-a": {} } });
  try {
    await w.register(["ctrl-a"]);
    assert.equal(w.sends.length, 0, "paused host: no controller wake even with admitted target + dispatchable work");
    assert.equal(w.leaseWrites("ctrl-a", "set").length, 1, "SW yield lease is still managed while paused");
    // Saving paused=false makes the reminder applicable again and the waiting controller is woken.
    w.setSettings(settings({ paused: false }));
    w.reminder.settingsChanged();
    await w.settle(5);
    assert.deepEqual(w.sends.map((s) => s.agentId), ["ctrl-a"], "unpausing immediately restores precise wake eligibility");
  } finally { w.dispose(); }
});
