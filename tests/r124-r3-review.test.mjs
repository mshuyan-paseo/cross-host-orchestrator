import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REQUIREMENT_WAKE_LEASE_METADATA_KEY,
  REQUIREMENT_WAKE_PROJECTION_METADATA_KEY,
  REQUIREMENT_WAKE_PROJECTION_SCHEMA,
  REQUIREMENT_WAKE_PROJECTION_CAPABILITIES,
  readRequirementWakeLeaseValue,
} from "../shared/requirement-wake.ts";
import {
  createElasticWakeState,
  evaluateWakeController,
  planElasticWake,
  grantWakeLease,
  releaseWakeLease,
} from "../server/elastic-wake.ts";
import { createRequirementWakeLeaseCoordinator } from "../server/requirement-wake-lease.ts";
import { createHostLoadReminder } from "../server/host-load-reminder.ts";
import { createHostTelemetryPublisher } from "../server/host-telemetry.ts";

/**
 * R124 r3 最终封箱独立审查探针：P-01 / P-02 / R-01 / R-02 / W-03 / Z-01。
 * 全部针对真实生产模块；在未改动父 aded2c94 上先跑出真实红基线，再统一根治转绿。
 */

const LEASE_KEY = REQUIREMENT_WAKE_LEASE_METADATA_KEY;
const PROJ_KEY = REQUIREMENT_WAKE_PROJECTION_METADATA_KEY;
const BASE = 1_800_000_000_000;
const flush = async (rounds = 40) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };

function createSplitClock({ wall = BASE, mono = 10_000 } = {}) {
  let wallNow = wall;
  let monoNow = mono;
  let nextId = 1;
  const timers = new Map();
  return {
    wall: () => wallNow,
    mono: () => monoNow,
    setTimer: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { callback, due: monoNow + Math.max(0, ms) });
      return id;
    },
    clearTimer: (id) => { timers.delete(id); },
    advanceMono: (ms) => {
      const target = monoNow + Math.max(0, ms);
      for (;;) {
        let earliest = null;
        for (const [id, timer] of timers) {
          if (timer.due <= target && (earliest === null || timer.due < earliest.due)) earliest = { id, ...timer };
        }
        if (!earliest) break;
        monoNow = earliest.due;
        timers.delete(earliest.id);
        earliest.callback();
      }
      monoNow = target;
    },
    advanceBoth: (ms) => {
      const target = monoNow + Math.max(0, ms);
      for (;;) {
        let earliest = null;
        for (const [id, timer] of timers) {
          if (timer.due <= target && (earliest === null || timer.due < earliest.due)) earliest = { id, ...timer };
        }
        if (!earliest) break;
        const delta = earliest.due - monoNow;
        wallNow += delta;
        monoNow = earliest.due;
        timers.delete(earliest.id);
        earliest.callback();
      }
      const remaining = target - monoNow;
      wallNow += remaining;
      monoNow = target;
    },
    jumpWall: (delta) => { wallNow += delta; },
    pending: () => timers.size,
  };
}

async function settlesWithin(promise, realMs = 120) {
  let timer;
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), realMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function proj(overrides = {}) {
  return {
    schema: REQUIREMENT_WAKE_PROJECTION_SCHEMA,
    instanceId: "sw-r3",
    seq: 1,
    publishedAt: BASE - 1000,
    validUntil: BASE + 899_000,
    capabilities: [...REQUIREMENT_WAKE_PROJECTION_CAPABILITIES],
    hasDispatchableWork: true,
    emptyIds: ["R124"],
    emptyWakeEligible: true,
    fingerprint: "fp-r3",
    ...overrides,
  };
}
function meta(p = proj()) {
  return { [PROJ_KEY]: p, "keep.me": { value: 1 } };
}
function controller(agentId, overrides = {}) {
  return {
    agentId,
    tracked: true,
    verified: true,
    running: false,
    settled: true,
    paused: false,
    hasPendingUserMessage: false,
    archived: false,
    metadataUnavailable: false,
    metadata: overrides.metadata !== undefined ? overrides.metadata : meta(overrides.projection ?? proj()),
    ...overrides,
  };
}
function hostEval(serverId, label, overrides = {}) {
  const admitted = overrides.admitted !== undefined ? overrides.admitted : true;
  return {
    serverId,
    label,
    online: overrides.online !== undefined ? overrides.online : true,
    reachable: overrides.reachable !== undefined ? overrides.reachable : true,
    runningCount: overrides.runningCount ?? 0,
    truncated: overrides.truncated === true,
    elasticState: overrides.elasticState ?? "open",
    telemetryStatus: overrides.telemetryStatus ?? "valid",
    taskWeight: "heavy",
    admitted,
    eligible: overrides.eligible !== undefined ? overrides.eligible : admitted,
    capacityAdmitted: overrides.capacityAdmitted !== undefined ? overrides.capacityAdmitted : admitted,
    rank: admitted ? 1 : null,
    reason: overrides.reason ?? "可承接(净余6.4核/24.0GB)",
    ...(overrides.backoffUntil !== undefined ? { backoffUntil: overrides.backoffUntil } : {}),
  };
}
function snapshotOf(evaluations, extra = {}) {
  const admitted = evaluations.filter((h) => h.admitted === true);
  const hosts = evaluations.map((h) => ({
    label: h.label, serverId: h.serverId, online: h.online, reachable: h.reachable, status: h.online === false ? "offline" : "ok",
    runningCount: h.runningCount, idleCount: 0, totalRunningCount: h.runningCount, controllerRunningCount: 0, truncated: h.truncated,
    elasticState: h.elasticState, telemetryStatus: h.telemetryStatus, reason: h.reason, admitted: h.admitted, taskWeight: "heavy",
  }));
  return {
    generatedAt: new Date(BASE).toISOString(), source: "live", hosts,
    onlineRegisteredCount: hosts.length, reachableRegisteredCount: hosts.length, completeRegisteredCount: hosts.length,
    recommendedTargets: admitted.map((h) => ({ label: h.label, serverId: h.serverId, runningCount: h.runningCount })),
    idleTargets: [], lowLoadTargets: [], canAcceptTargets: [], hasSlack: false, loadGap: 0,
    controllerRunningSignature: "", controllerSignatures: {}, imbalanced: false, imbalanceKind: null, warnings: [],
    recommendedOrder: admitted, dispatchOrder: admitted, elasticSummary: "[弹性调度] r3",
    elasticSchedule: { now: BASE, taskWeight: "heavy", requireLocal: false, hosts: evaluations, recommendedOrder: admitted, order: admitted, recommended: admitted, recommendedServerIds: admitted.map((h) => h.serverId), reasonCodes: {}, summary: "[弹性调度] r3" },
    ...extra,
  };
}
const target = (label, serverId) => ({ label, serverId, os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" });
function makeSettings(patch = {}) {
  return {
    enabled: true,
    targetHosts: [target("本机", "srv-self"), target("家-pc", "srv-home")],
    pathMappings: [],
    notificationDeliveryEnabled: false,
    notificationForceWaitSeconds: 120,
    hostRole: "interactive",
    paused: false,
    preferredTargetHost: "",
    telemetryWorkspaceDir: "",
    ...patch,
  };
}

function createReminderWorld(options = {}) {
  const clock = options.clock ?? createSplitClock({ wall: options.wall ?? BASE, mono: options.mono ?? 10_000 });
  let settings = makeSettings(options.settings);
  let snapshot = options.snapshot ?? snapshotOf([hostEval("srv-home", "家-pc")]);
  const logs = { log: [], logError: [] };
  const handles = new Map();
  function addAgent(agentId, init = {}) {
    const metadata = init.metadata !== undefined ? init.metadata : meta(init.projection ?? proj(init.projectionOverrides ?? {}));
    let liveStatus = init.status ?? "idle";
    const sends = [];
    const writes = [];
    const setAttempts = [];
    const handle = {
      id: agentId,
      get status() { return liveStatus; },
      get metadata() { return metadata; },
      sends, writes, setAttempts,
      current: () => ({ id: agentId, status: liveStatus, metadata, labels: {} }),
      refresh: async () => ({ agent: { id: agentId, status: liveStatus, metadata, labels: {}, nextTurnPending: false, activeTurn: null, pendingPermissions: [], archivedAt: null } }),
      setMetadata: async (patch) => {
        setAttempts.push(structuredClone(patch));
        if (init.setMetadataGate) await init.setMetadataGate(patch, agentId, setAttempts.length, clock);
        writes.push(structuredClone(patch));
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) delete metadata[key];
          else metadata[key] = structuredClone(value);
        }
        return metadata;
      },
      send: async (text, sendOptions) => {
        sends.push({ agentId, text, options: sendOptions });
        if (init.sendImpl) return init.sendImpl({ text, sendOptions, handle, clock });
      },
      queue: { withdraw: async () => ({ withdrawn: true }) },
    };
    handles.set(agentId, handle);
    return handle;
  }
  for (const [id, init] of Object.entries(options.agents ?? {})) addAgent(id, init);
  const paseo = { agents: { ref: (id) => handles.get(id) } };
  const reminder = createHostLoadReminder({
    service: { getSnapshot: async () => (typeof snapshot === "function" ? snapshot() : snapshot) },
    getSettings: () => settings,
    now: clock.wall,
    wallNow: clock.wall,
    monotonicNow: clock.mono,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    requirementLeaseInstanceId: options.instanceId ?? "cho-r3",
    requirementLeaseRetryDelayMs: options.leaseRetryDelayMs,
    requirementLeaseWriteTimeoutMs: options.leaseWriteTimeoutMs,
    log: (line) => logs.log.push(line),
    logError: (line) => logs.logError.push(line),
  });
  const world = {
    clock, paseo, reminder, logs, handles, addAgent,
    get settings() { return settings; },
    mutateSettings(patch) { settings = { ...settings, ...patch }; },
    setSnapshot(next) { snapshot = next; },
    getAgent: (id) => handles.get(id) ?? addAgent(id),
    async settle(rounds = 6) {
      for (let i = 0; i < rounds; i++) {
        await flush(20);
        clock.advanceMono(0);
        await flush(20);
      }
    },
    async register(ids) {
      for (const id of ids) {
        if (!handles.has(id)) addAgent(id);
        reminder.onVerified(id, paseo);
      }
      await world.settle();
    },
    dispose() { reminder.dispose(); },
  };
  return world;
}

test("P-01a 协调器挂起 setMetadata：5000ms 单调写超时不锁死 passRunning，其他主控继续推进，短暂退避重试成功自动恢复", async () => {
  const clock = createSplitClock({ wall: BASE, mono: 10_000 });
  const writes = [];
  const pending = [];
  const metadata = {};
  let aCalls = 0;
  const errors = [];
  const coord = createRequirementWakeLeaseCoordinator({
    instanceId: "cho-r3-p01a",
    now: clock.wall,
    wallNow: clock.wall,
    monotonicNow: clock.mono,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    writeTimeoutMs: 5000,
    retryDelayMs: 1000,
    writeMetadata: (agentId, patch) => {
      const lease = patch[LEASE_KEY];
      writes.push({ agentId, seq: lease && lease.schema ? lease.seq : null, at: clock.mono() });
      if (lease && lease.schema) {
        if (agentId === "ctrl-a" && ++aCalls === 1) {
          return new Promise((resolvePromise) => { pending.push({ agentId, patch: structuredClone(patch), resolve: resolvePromise }); });
        }
        metadata[agentId] = structuredClone(patch);
        return Promise.resolve();
      }
      delete metadata[agentId]?.[LEASE_KEY];
      return Promise.resolve();
    },
    log: () => {},
    logError: (line) => errors.push(line),
  });
  try {
    const syncPromise = coord.sync([{ agentId: "ctrl-a", status: "active" }, { agentId: "ctrl-b", status: "active" }]);
    await flush();
    assert.equal(pending.length, 1, "A lease write is hung in-flight");
    assert.equal(coord.hasActiveLease("ctrl-b"), false, "B has not been written yet while A is hung");
    // No real-sleep dependency: monotonic write timeout at +5000ms must release the pass.
    clock.advanceMono(5000);
    await flush(60);
    const resolved = await settlesWithin(syncPromise, 150);
    assert.equal(resolved, true, "hung setMetadata must time out and release the coordinator pass");
    assert.equal(errors.some((line) => /timed out/i.test(line)), true, "timeout is logged via sanitized logError");
    assert.equal(errors.some((line) => /token|secret|password/i.test(line)), false);
    assert.equal(coord.hasActiveLease("ctrl-b"), true, "healthy peer B lease is written and active after A timeout");
    assert.equal(coord.hasActiveLease("ctrl-a"), false, "timed-out A is not marked active");
    assert.equal(coord.getLeaseRecord("ctrl-a"), undefined);
    assert.equal(metadata["ctrl-b"]?.[LEASE_KEY]?.seq, 1);
    // Bounded retry after 1000ms succeeds as seq2 and auto-activates A.
    clock.advanceMono(1000);
    await flush(80);
    assert.equal(errors.length >= 1, true);
    assert.equal(coord.hasActiveLease("ctrl-a"), true, "retry after timeout writes seq2 and recovers A automatically");
    assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 2);
    assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 2);
    assert.deepEqual(writes.filter((w) => w.agentId === "ctrl-a" && w.seq !== null).map((w) => w.seq), [1, 2]);
  } finally {
    coord.dispose();
    await flush();
    for (const p of pending) p.resolve();
    await flush();
  }
});

test("P-01b 超时写迟到 resolve：untrack 后自动触发有界 {KEY:null} 清理；若已被更新 seq2 覆盖绝不 null 掉新租约且最终恢复 seq2", async () => {
  // Subcase 1: timeout -> untrack A -> late resolve must compensate null.
  {
    const clock = createSplitClock({ wall: BASE, mono: 10_000 });
    const writes = [];
    const pending = [];
    const metadata = {};
    let aCalls = 0;
    const errors = [];
    const coord = createRequirementWakeLeaseCoordinator({
      instanceId: "cho-r3-p01b-stale",
      now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono,
      setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      writeTimeoutMs: 5000, retryDelayMs: 60_000,
      writeMetadata: (agentId, patch) => {
        const lease = patch[LEASE_KEY];
        writes.push({ agentId, kind: lease && lease.schema ? `set:${lease.seq}` : "null", at: clock.mono() });
        if (lease && lease.schema && agentId === "ctrl-a" && ++aCalls === 1) {
          return new Promise((resolvePromise) => {
            pending.push({
              patch: structuredClone(patch),
              resolve: () => {
                // The hung backend write finally commits its stale seq1 when its promise resolves.
                metadata[agentId] = structuredClone(patch);
                resolvePromise();
              },
            });
          });
        }
        if (lease === null) delete metadata[agentId]?.[LEASE_KEY];
        else if (lease) metadata[agentId] = structuredClone(patch);
        return Promise.resolve();
      },
      log: () => {},
      logError: (line) => errors.push(line),
    });
    try {
      const syncPromise = coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      await flush();
      clock.advanceMono(5000);
      await flush(60);
      assert.equal(await settlesWithin(syncPromise), true, "first write timed out");
      await settlesWithin(coord.release("ctrl-a"), 100);
      await flush(60);
      const nullsBefore = writes.filter((w) => w.kind === "null").length;
      assert.ok(nullsBefore >= 1, "untrack cleanup is bounded and completed");
      // Late resolution of the timed-out seq1 would leave a ghost after untrack; it must be compensated.
      pending[0].resolve();
      await flush(120);
      const nullsAfter = writes.filter((w) => w.kind === "null" && w.agentId === "ctrl-a").length;
      assert.ok(nullsAfter > nullsBefore, "late resolve after untrack automatically triggers another {KEY:null} ghost cleanup");
      assert.equal(coord.hasActiveLease("ctrl-a"), false);
      assert.equal(coord.getLeaseRecord("ctrl-a"), undefined);
    } finally {
      coord.dispose();
      await flush();
      for (const p of pending) p.resolve();
      await flush();
    }
  }
  // Subcase 2: timeout -> retry seq2 active -> late seq1 resolve must not erase seq2; final metadata stays seq2.
  {
    const clock = createSplitClock({ wall: BASE, mono: 10_000 });
    const writes = [];
    const pending = [];
    const metadata = {};
    let aCalls = 0;
    const coord = createRequirementWakeLeaseCoordinator({
      instanceId: "cho-r3-p01b-newer",
      now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono,
      setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      writeTimeoutMs: 5000, retryDelayMs: 1000,
      writeMetadata: (agentId, patch) => {
        const lease = patch[LEASE_KEY];
        writes.push({ agentId, kind: lease && lease.schema ? `set:${lease.seq}` : "null", at: clock.mono() });
        if (lease && lease.schema && agentId === "ctrl-a" && ++aCalls === 1) {
          return new Promise((resolvePromise) => {
            pending.push({
              patch: structuredClone(patch),
              resolve: () => {
                // Emulate the backend committing the stale seq1 patch at late resolution time.
                metadata[agentId] = structuredClone(patch);
                resolvePromise();
              },
            });
          });
        }
        // Commit at resolution/invocation time (immediate calls commit now; the hung first call commits when test resolves it).
        if (lease === null) delete metadata[agentId]?.[LEASE_KEY];
        else if (lease) metadata[agentId] = structuredClone(patch);
        return Promise.resolve();
      },
      log: () => {},
      logError: () => {},
    });
    try {
      const syncPromise = coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      await flush();
      clock.advanceMono(5000);
      await flush(60);
      assert.equal(await settlesWithin(syncPromise), true);
      clock.advanceMono(1000);
      await flush(100);
      assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 2, "retry seq2 is active before the old write resolves late");
      assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 2);
      // Simulate the hung first setMetadata committing its stale seq1 patch when it finally resolves.
      pending[0].resolve();
      await flush(120);
      // Regardless of late commit ordering, coordinator compensation must leave newer seq2 and never null it.
      const nullWrites = writes.filter((w) => w.kind === "null");
      assert.equal(nullWrites.length, 0, "stale late resolve must never send {KEY:null} over a newer active seq2");
      assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 2);
      assert.equal(coord.hasActiveLease("ctrl-a"), true);
      assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 2, "final durable lease remains newer seq2 after stale late commit compensation");
      assert.equal(writes.some((w) => w.kind === "set:2"), true);
    } finally {
      coord.dispose();
      await flush();
      for (const p of pending) p.resolve();
      await flush();
    }
  }
  // Subcase 3: the {KEY:null} cleanup itself hangs -> bounded timeout logs error and never locks the worker.
  {
    const clock = createSplitClock({ wall: BASE, mono: 10_000 });
    const writes = [];
    const pendingLease = [];
    const pendingNulls = [];
    const errors = [];
    let aCalls = 0;
    const coord = createRequirementWakeLeaseCoordinator({
      instanceId: "cho-r3-p01b-cleanup-timeout",
      now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono,
      setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      writeTimeoutMs: 200, retryDelayMs: 60_000,
      writeMetadata: (agentId, patch) => {
        const lease = patch[LEASE_KEY];
        writes.push({ agentId, kind: lease && lease.schema ? `set:${lease.seq}` : "null", at: clock.mono() });
        if (lease && lease.schema && agentId === "ctrl-a" && ++aCalls === 1) {
          return new Promise((resolvePromise, rejectPromise) => { pendingLease.push({ resolve: resolvePromise, reject: rejectPromise }); });
        }
        if (lease === null) {
          // Cleanup hangs forever; the bounded coordinator must release its worker/retry path.
          return new Promise((resolvePromise, rejectPromise) => { pendingNulls.push({ resolve: resolvePromise, reject: rejectPromise }); });
        }
        return Promise.resolve();
      },
      log: () => {},
      logError: (line) => errors.push(line),
    });
    try {
      const syncPromise = coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      await flush();
      clock.advanceMono(200);
      await flush(80);
      assert.equal(await settlesWithin(syncPromise), true, "lease write timeout releases pass");
      const releasePromise = coord.release("ctrl-a");
      await flush(40);
      assert.equal(pendingNulls.length, 1, "untrack cleanup started but its setMetadata is hung");
      clock.advanceMono(200);
      await flush(80);
      assert.equal(await settlesWithin(releasePromise), true, "hung cleanup is bounded and does not lock release/worker");
      assert.equal(errors.some((line) => /cleanup timed out/i.test(line)), true, "cleanup timeout is logged sanitized");
      // Late resolution of timed-out seq1 after untrack triggers a second bounded ghost cleanup, also hanging.
      pendingLease[0].resolve();
      await flush(40);
      assert.equal(pendingNulls.length, 2, "late stale seq1 triggers automatic ghost {KEY:null} cleanup");
      clock.advanceMono(200);
      await flush(80);
      assert.equal(errors.some((line) => /ghost cleanup timed out/i.test(line)), true, "ghost cleanup timeout is bounded and logged");
      assert.equal(coord.hasActiveLease("ctrl-a"), false);
      assert.equal(coord.getLeaseRecord("ctrl-a"), undefined);
    } finally { coord.dispose(); await flush(); }
  }
});

test("P-01c 提醒器集成：挂起 setMetadata 在写超时后释放 evaluatorRunning，重试落盘后自动推进并唤醒（不再永久锁死）", async () => {
  let leaseCalls = 0;
  const w = createReminderWorld({
    leaseRetryDelayMs: 1000,
    leaseWriteTimeoutMs: 5000,
    agents: {
      "ctrl-a": {
        setMetadataGate: async (patch) => {
          if (patch[LEASE_KEY]?.schema && ++leaseCalls === 1) await new Promise(() => {}); // permanently hung first call
        },
      },
    },
  });
  try {
    await w.register(["ctrl-a"]);
    const h = w.getAgent("ctrl-a");
    assert.equal(h.sends.length, 0, "awaits coordinator sync; not yet timed out");
    w.clock.advanceMono(5000);
    await w.settle(8);
    assert.equal(w.logs.logError.some((line) => /timed out/i.test(line)), true, "hung metadata write times out via monotonic timer");
    assert.equal(h.sends.length, 0, "timed-out lease is not active, so no wake yet");
    assert.equal(w.reminder.getDiagnostics().lease, null);
    // Retry after bounded delay calls setMetadata again (call #2 succeeds), activation then wakes A automatically.
    w.clock.advanceMono(1000);
    await w.settle(10);
    assert.equal(h.sends.length, 1, "after timeout + retry success reminder evaluator advances and wakes exactly once");
    assert.equal(h.metadata[LEASE_KEY]?.seq, 2);
    assert.equal(w.reminder.getDiagnostics().lease?.agentId, "ctrl-a");
    // Further advance: evaluator not stuck / no duplicate storm.
    w.clock.advanceMono(1000);
    await w.settle(3);
    assert.equal(h.sends.length, 1);
  } finally { w.dispose(); await flush(); }
});

test("P-02 hasActiveLease 双钟同源：墙钟回拨 -3h 后续租写失败，旧 seq1 对 SW future 必须立即判 false（不双轨）；单调过期同样 false，重试成功后恢复", async () => {
  const clock = createSplitClock({ wall: BASE, mono: 10_000 });
  const metadata = {};
  const writes = [];
  let failRenewals = false;
  const coord = createRequirementWakeLeaseCoordinator({
    instanceId: "cho-r3-p02",
    now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    writeTimeoutMs: 5000, retryDelayMs: 2000,
    writeMetadata: async (agentId, patch) => {
      const lease = patch[LEASE_KEY];
      writes.push({ agentId, seq: lease?.seq ?? null, kind: lease && lease.schema ? "set" : "null", wall: clock.wall(), mono: clock.mono() });
      if (lease && lease.schema && failRenewals) throw new Error("renewal denied at C:\\Users\\alice\\secret\\token.txt");
      if (lease === null) delete metadata[agentId]?.[LEASE_KEY];
      else metadata[agentId] = structuredClone(patch);
    },
    log: () => {},
    logError: () => {},
  });
  try {
    await coord.sync([{ agentId: "ctrl-a", status: "active" }]);
    assert.equal(coord.hasActiveLease("ctrl-a"), true);
    const seq1 = metadata["ctrl-a"]?.[LEASE_KEY];
    assert.equal(seq1.seq, 1);
    assert.equal(readRequirementWakeLeaseValue(seq1, "ctrl-a", clock.wall()).active, true);
    // Monotonic validity is independently enforced even if wall clock stays inside wall leaseUntil.
    assert.equal(coord.hasActiveLease("ctrl-a", clock.wall(), clock.mono() + 180_000), false, "monotonically expired lease must be invalid");
    // Wall rollback -3h: old seq1 heartbeat is now ~3h in SW future; the 1s short check tries seq2 but fails.
    failRenewals = true;
    clock.jumpWall(-3 * 3600_000);
    clock.advanceMono(1000);
    await flush(80);
    assert.equal(writes.filter((w) => w.agentId === "ctrl-a" && w.kind === "set").length >= 2, true, "short check attempted renewal seq2 and it failed");
    assert.equal(writes.some((w) => w.kind === "null"), false);
    assert.equal(readRequirementWakeLeaseValue(seq1, "ctrl-a", clock.wall()).active, false, "real SW reader sees old lease as future/inactive");
    assert.equal(coord.hasActiveLease("ctrl-a"), false, "CHO must not trust seq1 when SW reader rejects it on current wall");
    assert.equal(coord.hasActiveLease("ctrl-a", clock.wall(), clock.mono()), false);
    assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 1, "failed renewal did not forge a new active seq");
    // Retry after bounded delay succeeds at rolled-back wall; SW reader and CHO agree active again.
    failRenewals = false;
    clock.advanceMono(2000);
    await flush(120);
    const latest = metadata["ctrl-a"]?.[LEASE_KEY];
    assert.ok(latest && latest.seq >= 3, "retry writes a newer lease at current rolled-back wall");
    assert.equal(readRequirementWakeLeaseValue(latest, "ctrl-a", clock.wall()).active, true);
    assert.equal(coord.hasActiveLease("ctrl-a"), true, "renewed valid lease restores gate");
    assert.equal(coord.hasActiveLease("ctrl-a", clock.wall(), clock.mono()), true);
  } finally { coord.dispose(); await flush(); }
});

test("R-01a 协调器代际分层：untrack/release(B) 只递增 B 的 controllerGeneration 并清理 B，健康同伴 A/C 的已确认租约持续 hasActiveLease=true 零中断", async () => {
  const clock = createSplitClock({ wall: BASE, mono: 10_000 });
  const metadata = {};
  const writes = [];
  const coord = createRequirementWakeLeaseCoordinator({
    instanceId: "cho-r3-r01a",
    now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    writeMetadata: async (agentId, patch) => {
      const lease = patch[LEASE_KEY];
      writes.push({ agentId, kind: lease && lease.schema ? `set:${lease.seq}` : "null" });
      if (lease === null) delete metadata[agentId]?.[LEASE_KEY];
      else metadata[agentId] = structuredClone(patch);
    },
    log: () => {}, logError: () => {},
  });
  try {
    await coord.sync([{ agentId: "ctrl-a", status: "active" }, { agentId: "ctrl-b", status: "active" }, { agentId: "ctrl-c", status: "active" }]);
    assert.equal(coord.hasActiveLease("ctrl-a"), true);
    assert.equal(coord.hasActiveLease("ctrl-b"), true);
    assert.equal(coord.hasActiveLease("ctrl-c"), true);
    const globalBefore = coord.getGeneration();
    const writesBefore = writes.length;
    await coord.release("ctrl-b");
    await flush(80);
    assert.equal(coord.hasActiveLease("ctrl-a"), true, "untrack(B) must not invalidate healthy A's active lease");
    assert.equal(coord.hasActiveLease("ctrl-c"), true, "untrack(B) must not invalidate healthy C's active lease");
    assert.equal(coord.hasActiveLease("ctrl-b"), false);
    assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 1);
    assert.equal(coord.getLeaseRecord("ctrl-c")?.seq, 1);
    assert.equal(coord.getGeneration(), globalBefore, "single-controller release must not bump globalGeneration");
    assert.equal(writes.some((w) => w.agentId === "ctrl-b" && w.kind === "null"), true, "B itself is cleaned");
    assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 1);
    assert.equal(metadata["ctrl-c"]?.[LEASE_KEY]?.seq, 1);
    assert.equal(metadata["ctrl-b"]?.[LEASE_KEY], undefined);
    // A/C can also still be renewed/used after B untrack; no 90s black hole.
    assert.equal(writes.slice(writesBefore).every((w) => w.agentId === "ctrl-b" || w.kind === "null" ? w.agentId === "ctrl-b" : true), true);
    // Explicit next sync still works for A/C and does not revalidate B.
    await coord.sync([{ agentId: "ctrl-a", status: "active" }, { agentId: "ctrl-b", status: "inactive" }, { agentId: "ctrl-c", status: "active" }]);
    assert.equal(coord.hasActiveLease("ctrl-a"), true);
    assert.equal(coord.hasActiveLease("ctrl-c"), true);
  } finally { coord.dispose(); await flush(); }
});

test("R-01b 提醒器集成：三主控均落盘 SW 租约后 untrack(B)，A 空转释放单步租约时 C 立即接单（无需等90s续租，无黑洞）", async () => {
  const w = createReminderWorld({ agents: { "ctrl-a": {}, "ctrl-b": {}, "ctrl-c": {} } });
  try {
    await w.register(["ctrl-a", "ctrl-b", "ctrl-c"]);
    assert.equal(w.getAgent("ctrl-a").sends.length, 1, "first precise wake goes to A");
    assert.equal(w.getAgent("ctrl-a").metadata[LEASE_KEY]?.seq, 1);
    assert.equal(w.getAgent("ctrl-c").metadata[LEASE_KEY]?.seq, 1);
    w.reminder.untrack("ctrl-b");
    await w.settle(4);
    assert.equal(w.getAgent("ctrl-b").metadata[LEASE_KEY], undefined, "untracked B lease cleaned");
    assert.equal(w.getAgent("ctrl-c").metadata[LEASE_KEY]?.seq, 1, "C lease untouched");
    // A's reminder-woken turn starts then completes empty -> records idle spin and early-releases the single-step lease.
    w.reminder.onTurnStarted("ctrl-a", w.paseo);
    await w.settle(2);
    w.reminder.onTurnEnded("ctrl-a", w.paseo, { outcomeKind: "completed", held: false });
    await w.settle(8);
    assert.equal(w.getAgent("ctrl-a").sends.length, 1);
    assert.equal(w.getAgent("ctrl-c").sends.length, 1, "healthy C with still-valid SW lease is woken immediately after untrack(B)");
    assert.equal(w.logs.logError.length, 0, `no lease-gate log errors expected, got ${w.logs.logError.join(" | ")}`);
  } finally { w.dispose(); await flush(); }
});

test("R-02a 纯计划器 swLeaseActive 准入：A 的租约未就绪/持续失败时明确 sw_lease_not_ready 排除，轮转给已持有有效租约的 B；缺省旧纯函数调用向后兼容", () => {
  const controllers = [
    controller("ctrl-a", { swLeaseActive: false }),
    controller("ctrl-b", { swLeaseActive: true }),
  ];
  const evA = evaluateWakeController(controllers[0], BASE);
  assert.equal(evA.eligible, false);
  assert.equal(evA.reason, "sw_lease_not_ready");
  assert.equal(evA.work, true, "projection work fact is still surfaced, only lease readiness blocks");
  const evB = evaluateWakeController(controllers[1], BASE);
  assert.equal(evB.eligible, true);
  const snapshot = snapshotOf([hostEval("srv-home", "家-pc")]);
  const plan = planElasticWake({ now: BASE, snapshot, controllers, rotation: ["ctrl-a", "ctrl-b"], state: createElasticWakeState() });
  assert.equal(plan.action, "wake");
  assert.equal(plan.candidate?.agentId, "ctrl-b", "planner must skip lease-not-ready A and select healthy B in the same round");
  assert.equal(plan.controllers.find((c) => c.agentId === "ctrl-a")?.reason, "sw_lease_not_ready");
  // Legacy pure callers that do not model SW lease readiness still work (undefined is not an explicit failure).
  const legacy = planElasticWake({ now: BASE, snapshot, controllers: [controller("ctrl-a")], rotation: ["ctrl-a"], state: createElasticWakeState() });
  assert.equal(legacy.action, "wake");
  assert.equal(legacy.candidate?.agentId, "ctrl-a");
});

test("R-02b 提醒器集成：A 持续写失败但 B 租约健康，B 立即接单不被饿死；A 保持零发送并脱敏告警", async () => {
  const w = createReminderWorld({
    agents: {
      "ctrl-a": {
        setMetadataGate: async (patch) => {
          if (patch[LEASE_KEY]?.schema) throw new Error("persistent metadata denied C:\\Users\\alice\\secret\\token.txt");
        },
      },
      "ctrl-b": {},
    },
  });
  try {
    await w.register(["ctrl-a", "ctrl-b"]);
    const a = w.getAgent("ctrl-a");
    const b = w.getAgent("ctrl-b");
    assert.equal(a.metadata[LEASE_KEY], undefined, "A never has a durable lease");
    assert.equal(b.metadata[LEASE_KEY]?.schema, "cross-host-orchestrator-requirement-wake-lease/v1");
    assert.equal(b.sends.length, 1, "healthy peer B with active lease is woken immediately instead of starving behind A");
    assert.equal(a.sends.length, 0, "A without durable SW yield lease is never sent a wake");
    assert.equal(w.logs.logError.length >= 1, true);
    assert.doesNotMatch(w.logs.logError.join("\n"), /alice|secret|token\.txt/);
    assert.equal(w.reminder.getDiagnostics().lease?.agentId, "ctrl-b");
  } finally { w.dispose(); await flush(); }
});

test("W-03 probeGate 目标消失清理：旧 srv-old half-open 从当前注册表/快照目标集移除后不再阻塞新 srv-new half-open；未移除瞬态仍保留旧 gate", () => {
  const T = BASE + 45_000;
  const oldHalf = hostEval("srv-old", "旧目标", { elasticState: "half_open", admitted: true, backoffUntil: T });
  const newHalf = hostEval("srv-new", "新目标", { elasticState: "half_open", admitted: true, backoffUntil: T + 90_000 });
  const controllers = [controller("ctrl-a"), controller("ctrl-b")];
  let plan = planElasticWake({ now: BASE, monotonicNow: 1000, snapshot: snapshotOf([oldHalf]), controllers, rotation: ["ctrl-a", "ctrl-b"], state: createElasticWakeState(), registeredServerIds: ["srv-old"] });
  assert.equal(plan.action, "wake");
  assert.equal(plan.candidate.kind, "half_open_probe");
  let state = grantWakeLease(plan.state, { agentId: "ctrl-a", now: BASE, monotonicNow: 1000, ttlMs: 60_000, kind: "half_open_probe", targetServerId: "srv-old", baselineOwnSignature: "", factKey: plan.candidate.workKey, probeCycleKey: plan.candidate.probeCycleKey });
  state = releaseWakeLease(state);
  assert.equal(state.probeGate?.serverId, "srv-old");

  // Still registered + transient snapshot that still lists old target must preserve the gate (M-06 invariant).
  const transient = planElasticWake({ now: BASE + 1000, monotonicNow: 2000, snapshot: snapshotOf([hostEval("srv-old", "旧目标", { elasticState: "full", admitted: false })]), controllers, rotation: ["ctrl-a", "ctrl-b"], state, registeredServerIds: ["srv-old", "srv-new"] });
  assert.equal(transient.state.probeGate?.serverId, "srv-old", "registered old target with transient state still keeps gate");
  assert.equal(transient.action, "silent");

  // Explicit current registry removes srv-old; new srv-new half-open must not be permanently blocked.
  plan = planElasticWake({ now: BASE + 2000, monotonicNow: 3000, snapshot: snapshotOf([newHalf]), controllers, rotation: ["ctrl-a", "ctrl-b"], state, registeredServerIds: ["srv-new"] });
  assert.equal(plan.state.probeGate === null || plan.state.probeGate?.serverId === "srv-new", true, "stale gate for removed target is cleared");
  assert.equal(plan.action, "wake", "new half-open target allowed after old target left registry");
  assert.equal(plan.candidate.kind, "half_open_probe");
  assert.equal(plan.candidate.target.serverId, "srv-new");

  // Fallback without explicit registry: a non-empty healthy current host set omitting old target also clears it.
  plan = planElasticWake({ now: BASE + 3000, monotonicNow: 4000, snapshot: snapshotOf([newHalf]), controllers, rotation: ["ctrl-a", "ctrl-b"], state });
  assert.equal(plan.action, "wake");
  assert.equal(plan.candidate.target.serverId, "srv-new");

  // Explicit registry still containing old plus transient empty snapshot preserves gate (no false clear).
  const emptyTransient = planElasticWake({ now: BASE + 4000, monotonicNow: 5000, snapshot: snapshotOf([]), controllers, rotation: ["ctrl-a", "ctrl-b"], state, registeredServerIds: ["srv-old"] });
  assert.equal(emptyTransient.state.probeGate?.serverId, "srv-old");
});

test("Z-01 遥测 transport.write 串行写链：共享同一 transport 的旧代际 open 与新代际 paused 绝不并发，物理提交严格 open→paused 最终为 paused", async () => {
  let wall = 1_720_000_000_000;
  const feed = { busy: 100, idle: 900 };
  const cpu = () => [{ model: "test", speed: 1000, times: { user: feed.busy, nice: 0, sys: 0, idle: feed.idle, irq: 0 } }];
  let memoryMB = 20_000;
  let armed = false;
  let activeWrites = 0;
  let maxActiveWrites = 0;
  let committedState = null;
  const starts = [];
  const pending = [];
  const transport = {
    async read() { return null; },
    write(_api, signal) {
      starts.push(signal.state);
      activeWrites += 1;
      maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
      if (!armed) {
        activeWrites -= 1;
        committedState = signal.state;
        return Promise.resolve(true);
      }
      return new Promise((resolvePromise) => {
        pending.push({
          state: signal.state,
          resolve: () => {
            activeWrites -= 1;
            committedState = signal.state;
            resolvePromise(true);
          },
        });
      });
    },
  };
  const openSettings = { value: { hostRole: "interactive", paused: false } };
  const pausedSettings = { value: { hostRole: "interactive", paused: true } };
  const openPublisher = createHostTelemetryPublisher({
    serverId: "srv-old-gen",
    transport,
    now: () => wall,
    sampleCpuTimes: cpu,
    sampleMemory: async () => ({ availMemMB: memoryMB, basis: "linux-memavailable", fallback: false }),
    getActivity: () => ({ runningCount: 0 }),
    getSettings: () => openSettings.value,
  });
  const pausedPublisher = createHostTelemetryPublisher({
    serverId: "srv-new-gen",
    transport,
    now: () => wall,
    sampleCpuTimes: cpu,
    sampleMemory: async () => ({ availMemMB: 20_000, basis: "linux-memavailable", fallback: false }),
    getActivity: () => ({ runningCount: 0 }),
    getSettings: () => pausedSettings.value,
  });
  try {
    // Warm up old publisher to a ready open signal (writes immediate while unarmed).
    await openPublisher.sampleNow();
    for (let i = 0; i < 4; i++) {
      feed.busy += 30; feed.idle += 70; wall += 15_000;
      await openPublisher.sampleNow();
    }
    assert.equal(committedState, "open");
    starts.length = 0;
    committedState = null;
    armed = true;
    // Old generation starts physical open write and hangs pending.
    memoryMB = 26_000;
    feed.busy += 30; feed.idle += 70; wall += 15_000;
    const oldOpenPromise = openPublisher.sampleNow();
    await flush(30);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].state, "open");
    assert.equal(maxActiveWrites, 1);
    // New paused generation attempts publish while old open write is physically in flight.
    const pausedPromise = pausedPublisher.onSettingsChanged();
    await flush(50);
    assert.equal(maxActiveWrites, 1, "transport.write must be serialized: old open and new paused may never overlap");
    assert.equal(activeWrites, 1);
    assert.equal(pending.length, 1, "queued paused write must not invoke transport.write until the old physical write settles");
    assert.equal(transport.writes, undefined);
    // Release old physical write; only then may paused physical write start.
    pending[0].resolve();
    await flush(60);
    assert.equal(pending.length, 2, "paused write starts after old open completes");
    assert.equal(pending[1].state, "paused");
    assert.equal(maxActiveWrites, 1);
    pending[1].resolve();
    const [openResult, pausedResult] = await Promise.all([oldOpenPromise, pausedPromise]);
    assert.equal(openResult.signal.state, "open");
    assert.equal(pausedResult.published, true);
    assert.equal(pausedResult.signal.state, "paused");
    assert.deepEqual(starts, ["open", "paused"], "physical write start order is strictly old open then new paused");
    assert.equal(maxActiveWrites, 1, "never concurrent writes");
    assert.equal(committedState, "paused", "final physical commit is paused, never a late open overwrite");
  } finally {
    openPublisher.dispose();
    pausedPublisher.dispose();
    await flush();
  }
});
