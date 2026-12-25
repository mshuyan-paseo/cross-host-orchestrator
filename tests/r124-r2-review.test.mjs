import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REQUIREMENT_WAKE_PROJECTION_METADATA_KEY,
  REQUIREMENT_WAKE_PROJECTION_SCHEMA,
  REQUIREMENT_WAKE_PROJECTION_CAPABILITIES,
  normalizeStrictPlainJsonObject,
  readRequirementWakeProjection,
} from "../shared/requirement-wake.ts";
import {
  createElasticWakeState,
  evaluateWakeController,
  analyzeWakeTargets,
  planElasticWake,
  grantWakeLease,
  releaseWakeLease,
  recordIdleSpin,
} from "../server/elastic-wake.ts";
import { createRequirementWakeLeaseCoordinator } from "../server/requirement-wake-lease.ts";
import { createHostLoadReminder } from "../server/host-load-reminder.ts";
import {
  createHostTelemetryPublisher,
  hostTelemetrySignalSchema,
} from "../server/host-telemetry.ts";

/**
 * R124 r2 独立审查回归：M-01..M-09 + 建议-1..3 + 可选-1..3。
 * 全部为真实生产模块的独立探针（伪时钟/伪 Paseo/metadata store/真实 publisher），
 * 先在 0da5cac 上跑红，再随集中根治转绿。
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = 1_800_000_000_000;
const flush = async (rounds = 30) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };

function createSplitClock({ wall = BASE, mono = 1000 } = {}) {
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
    /** Advance wall and monotonic together in lockstep, firing timers in real elapsed order. */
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
    setWall: (value) => { wallNow = value; },
    pending: () => timers.size,
  };
}

function proj(overrides = {}) {
  return {
    schema: REQUIREMENT_WAKE_PROJECTION_SCHEMA,
    instanceId: "sw-r2",
    seq: 1,
    publishedAt: BASE - 1000,
    validUntil: BASE + 899_000,
    capabilities: [...REQUIREMENT_WAKE_PROJECTION_CAPABILITIES],
    hasDispatchableWork: true,
    emptyIds: ["R124"],
    emptyWakeEligible: true,
    fingerprint: "fp-r2",
    ...overrides,
  };
}
function meta(p = proj()) {
  return { [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: p, "keep.me": { value: 1 } };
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
    metadata: overrides.metadata !== undefined ? overrides.metadata : meta(overrides.projection ?? proj(overrides.projectionOverrides ?? {})),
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
    recommendedOrder: admitted, dispatchOrder: admitted, elasticSummary: "[弹性调度] r2",
    elasticSchedule: { now: BASE, taskWeight: "heavy", requireLocal: false, hosts: evaluations, recommendedOrder: admitted, order: admitted, recommended: admitted, recommendedServerIds: admitted.map((h) => h.serverId), reasonCodes: {}, summary: "[弹性调度] r2" },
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

test("M-01a 纯计划器：单步租约/空转退避全部由 monotonicNow 计算，墙钟回拨 -3h 与前跳 +10min 均不影响本机持续时长", () => {
  const wall = BASE;
  const mono = 5000;
  const controllers = [controller("ctrl-a"), controller("ctrl-b")];
  const input = { now: wall, monotonicNow: mono, snapshot: snapshotOf([hostEval("srv-home", "家-pc")]), controllers, rotation: ["ctrl-a", "ctrl-b"], state: createElasticWakeState() };
  let plan = planElasticWake(input);
  assert.equal(plan.action, "wake");
  let state = grantWakeLease(plan.state, { agentId: plan.candidate.agentId, now: wall, monotonicNow: mono, ttlMs: 60_000, kind: "normal", targetServerId: "srv-home", baselineOwnSignature: "", factKey: plan.candidate.workKey });
  assert.equal(state.lease.expiresAt, mono + 60_000, "公步租约到期必须是 monotonic 截止");
  // Wall rolls back -3h and jumps forward +10min while only 30s monotonic elapsed: lease still live.
  plan = planElasticWake({ ...input, now: wall - 3 * 3600_000, monotonicNow: mono + 30_000, state });
  assert.equal(plan.action, "wait");
  assert.equal(plan.candidate, null);
  assert.equal(plan.reason, "single_step_lease_active");
  assert.equal(plan.nextWakeAtMonotonic, mono + 60_000, "下一次本机唤醒必须给单调截止");
  plan = planElasticWake({ ...input, now: wall + 10 * 60_000, monotonicNow: mono + 30_000, state });
  assert.equal(plan.action, "wait", "墙钟前跳 +10min 后仅 30s 真实经过，租约绝不能提前释放给 B");
  assert.equal(plan.candidate, null);
  // Exactly 60s monotonic elapsed releases and wakes B even if wall went backwards.
  // SW on the rolled-back wall republishes projections with rolled-back wall timestamps.
  const rolledWall = wall - 3 * 3600_000;
  const rolledControllers = controllers.map((c) => controller(c.agentId, { projection: proj({ publishedAt: rolledWall - 1000, validUntil: rolledWall + 899_000 }) }));
  plan = planElasticWake({ ...input, now: rolledWall, monotonicNow: mono + 60_000, controllers: rolledControllers, state });
  assert.equal(plan.action, "wake");
  assert.equal(plan.candidate.agentId, "ctrl-b");
  assert.equal(plan.state.lease, null);
  // Idle spin backoff uses monotonic now even under wall rollback/forward.
  let idle = recordIdleSpin(releaseWakeLease(state), { agentId: "ctrl-a", now: wall - 3 * 3600_000, monotonicNow: mono + 1000, factKey: "fp-r2" });
  assert.equal(idle.idle["ctrl-a"].backoffUntil, mono + 1000 + 30_000);
  const waiting = planElasticWake({ ...input, now: wall + 10 * 60_000, monotonicNow: mono + 1000, state: idle, controllers: [controller("ctrl-a")] });
  assert.notEqual(waiting.action, "wake");
  assert.equal(waiting.nextWakeAtMonotonic, mono + 31_000);
  const expired = planElasticWake({ ...input, now: rolledWall, monotonicNow: mono + 31_000, state: idle, controllers: [rolledControllers[0]] });
  assert.equal(expired.action, "wake", "30s monotonic backoff expiry must not be stretched by wall rollback");
});

function createReminderWorld(options = {}) {
  const clock = options.clock ?? createSplitClock({ wall: options.wall ?? BASE, mono: options.mono ?? 1000 });
  let settings = makeSettings(options.settings);
  let snapshot = options.snapshot ?? snapshotOf([hostEval("srv-home", "家-pc")]);
  const logs = { log: [], logError: [] };
  const handles = new Map();
  let leaseSeq = 0;
  function addAgent(agentId, init = {}) {
    const metadata = init.metadata !== undefined ? init.metadata : meta(init.projection ?? proj(init.projectionOverrides ?? {}));
    let liveStatus = init.status ?? "idle";
    const sends = [];
    const withdrawals = [];
    const writes = [];
    const setAttempts = [];
    const refreshCalls = [];
    const handle = {
      id: agentId,
      get status() { return liveStatus; },
      get metadata() { return metadata; },
      sends, withdrawals, writes, setAttempts, refreshCalls,
      _setStatus: (next) => { liveStatus = next; },
      current: () => ({ id: agentId, status: liveStatus, metadata, labels: {} }),
      refresh: async () => {
        refreshCalls.push(clock.mono());
        if (init.refreshImpl) return init.refreshImpl({ agentId, handle, clock });
        return { agent: { id: agentId, status: liveStatus, metadata, labels: {}, nextTurnPending: false, activeTurn: null, pendingPermissions: [], archivedAt: null } };
      },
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
        const record = { agentId, text, options: sendOptions, at: { wall: clock.wall(), mono: clock.mono() } };
        sends.push(record);
        if (init.sendImpl) return init.sendImpl({ text, sendOptions, record, handle, clock });
      },
      queue: {
        withdraw: async (messageId) => {
          withdrawals.push({ messageId, at: { wall: clock.wall(), mono: clock.mono() } });
          if (init.withdrawImpl) return init.withdrawImpl(messageId, { handle, clock });
          return { withdrawn: true };
        },
      },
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
    requirementLeaseInstanceId: options.instanceId ?? "cho-r2",
    requirementLeaseRetryDelayMs: options.leaseRetryDelayMs,
    log: (line) => logs.log.push(line),
    logError: (line) => logs.logError.push(line),
  });
  const world = {
    clock, paseo, reminder, logs, handles, addAgent,
    get settings() { return settings; },
    setSettings(patch) { settings = makeSettings(patch); },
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

test("M-01b 提醒器集成：墙钟前跳 +10min 不会在 30s real 时提前释放 A 租约唤醒 B；墙钟回拨 -3h 不拉长 60s 单调租约", async () => {
  // Forward jump probe.
  {
    const w = createReminderWorld({ agents: { "ctrl-a": {}, "ctrl-b": {} } });
    try {
      await w.register(["ctrl-a", "ctrl-b"]);
      assert.deepEqual(w.getAgent("ctrl-a").sends.length + w.getAgent("ctrl-b").sends.length, 1);
      const firstAgent = w.getAgent("ctrl-a").sends.length === 1 ? "ctrl-a" : "ctrl-b";
      assert.equal(firstAgent, "ctrl-a");
      w.clock.advanceMono(1000);
      w.clock.jumpWall(10 * 60_000);
      // Any event triggers re-evaluation while A holds a still-live monotonic lease.
      w.reminder.onVerified("ctrl-b", w.paseo);
      await w.settle(3);
      assert.equal(w.getAgent("ctrl-a").sends.length + w.getAgent("ctrl-b").sends.length, 1, "wall jump +10min must not release the 60s lease after only ~1s real");
      assert.equal(w.reminder.getDiagnostics().lease?.agentId, firstAgent, "A still holds the single-step lease");
      w.clock.advanceMono(59_000);
      await w.settle(4);
      assert.equal(w.getAgent("ctrl-a").sends.length + w.getAgent("ctrl-b").sends.length, 2, "B is woken only when 60s monotonic elapsed");
      assert.equal(w.getAgent("ctrl-b").sends.length, 1);
    } finally { w.dispose(); }
  }
  // Rollback probe.
  {
    const w = createReminderWorld({ agents: { "ctrl-a": {}, "ctrl-b": {} } });
    try {
      await w.register(["ctrl-a", "ctrl-b"]);
      assert.equal(w.getAgent("ctrl-a").sends.length, 1);
      w.clock.jumpWall(-3 * 3600_000);
      // SW on the same rolled-back host wall republishes fresh wall timestamps.
      for (const id of ["ctrl-a", "ctrl-b"]) {
        const h = w.getAgent(id);
        const p = proj({ publishedAt: w.clock.wall() - 1000, validUntil: w.clock.wall() + 899_000 });
        h.metadata[REQUIREMENT_WAKE_PROJECTION_METADATA_KEY] = p;
      }
      w.clock.advanceMono(30_000);
      await w.settle(2);
      assert.equal(w.getAgent("ctrl-a").sends.length + w.getAgent("ctrl-b").sends.length, 1);
      w.clock.advanceMono(30_000);
      await w.settle(5);
      assert.equal(w.getAgent("ctrl-a").sends.length, 1);
      assert.equal(w.getAgent("ctrl-b").sends.length, 1, "at exactly 60s monotonic the lease expires and wakes B even though wall went back 3h");
    } finally { w.dispose(); }
  }
});

test("M-02 租约协调器：单调半 TTL 自动续租 + 墙钟前跳/回拨超阈值短检立即补续写刷新 issuedAt/expiresAt", async () => {
  // Normal monotonic half-TTL auto renewal with NO external sync call.
  {
    const clock = createSplitClock({ wall: BASE, mono: 10_000 });
    const writes = [];
    let metadata = { keep: 1 };
    const coord = createRequirementWakeLeaseCoordinator({
      instanceId: "cho-r2-m02",
      now: clock.wall,
      wallNow: clock.wall,
      monotonicNow: clock.mono,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      writeMetadata: async (agentId, patch) => {
        writes.push({ agentId, patch: structuredClone(patch), wall: clock.wall(), mono: clock.mono() });
        for (const [k, v] of Object.entries(patch)) { if (v === null) delete metadata[k]; else metadata[k] = structuredClone(v); }
      },
      log: () => {},
      logError: () => {},
    });
    try {
      await coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      assert.equal(writes.length, 1);
      const first = metadata["cross-host-orchestrator-requirement-wake-lease"];
      assert.equal(first.heartbeatAt, BASE);
      assert.equal(first.leaseUntil, BASE + 180_000);
      clock.advanceBoth(89_000);
      await flush(30);
      assert.equal(writes.length, 1, "no renewal before 90s monotonic / wall-remaining half TTL");
      clock.advanceBoth(1_000);
      await flush(40);
      assert.equal(writes.length, 2, "coordinator self short-check timer renews at half TTL without external sync");
      const second = metadata["cross-host-orchestrator-requirement-wake-lease"];
      assert.equal(second.seq, 2);
      assert.equal(second.heartbeatAt, BASE + 90_000);
      assert.equal(second.leaseUntil, BASE + 270_000);
      assert.equal(coord.nextDueAt(), 10_000 + 90_000 + 90_000, "next due is monotonic half TTL after renewal");
    } finally { coord.dispose(); }
  }
  // Rollback -3h: short check must detect anomaly and reissue at rolled-back wall instead of waiting 3h+90s.
  {
    const clock = createSplitClock({ wall: BASE, mono: 10_000 });
    const writes = [];
    const coord = createRequirementWakeLeaseCoordinator({
      instanceId: "cho-r2-m02-rb",
      now: clock.wall,
      wallNow: clock.wall,
      monotonicNow: clock.mono,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      writeMetadata: async (agentId, patch) => { writes.push({ agentId, patch: structuredClone(patch), wall: clock.wall(), mono: clock.mono() }); },
      log: () => {},
      logError: () => {},
    });
    try {
      await coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      assert.equal(writes.length, 1);
      clock.jumpWall(-3 * 3600_000);
      clock.advanceMono(1000);
      await flush(40);
      assert.equal(writes.length, 2, "wall rollback beyond threshold triggers immediate renewal on the short check");
      const lease = writes[1].patch["cross-host-orchestrator-requirement-wake-lease"];
      assert.equal(lease.seq, 2);
      assert.equal(lease.heartbeatAt, BASE - 3 * 3600_000, "heartbeat refreshed to current rolled-back wall");
      assert.equal(lease.leaseUntil, lease.heartbeatAt + lease.ttlMs);
    } finally { coord.dispose(); }
  }
  // Forward jump +10min: SW sees old lease expired; short check must renew at jumped wall within ~1s real.
  {
    const clock = createSplitClock({ wall: BASE, mono: 10_000 });
    const writes = [];
    const coord = createRequirementWakeLeaseCoordinator({
      instanceId: "cho-r2-m02-fw",
      now: clock.wall,
      wallNow: clock.wall,
      monotonicNow: clock.mono,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      writeMetadata: async (agentId, patch) => { writes.push({ agentId, patch: structuredClone(patch), wall: clock.wall(), mono: clock.mono() }); },
      log: () => {},
      logError: () => {},
    });
    try {
      await coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      assert.equal(writes.length, 1);
      clock.jumpWall(10 * 60_000);
      clock.advanceMono(1000);
      await flush(40);
      assert.equal(writes.length, 2, "wall forward jump triggers immediate lease renewal on short check");
      const lease = writes[1].patch["cross-host-orchestrator-requirement-wake-lease"];
      assert.equal(lease.seq, 2);
      assert.equal(lease.heartbeatAt, BASE + 10 * 60_000);
      assert.equal(lease.leaseUntil, BASE + 10 * 60_000 + lease.ttlMs);
      assert.ok(lease.leaseUntil > clock.wall(), "new lease is active on the jumped wall used by SW");
    } finally { coord.dispose(); }
  }
});

test("M-03 租约写失败仍唤醒双轨：首次/续写 setMetadata 失败时严禁投递，保留有界退避直至租约确认落盘后才发送", async () => {
  let failuresLeft = 1;
  const w = createReminderWorld({
    leaseRetryDelayMs: 5000,
    agents: {
      "ctrl-a": {
        setMetadataGate: async (patch) => {
          const lease = patch["cross-host-orchestrator-requirement-wake-lease"];
          if (lease && lease.schema === "cross-host-orchestrator-requirement-wake-lease/v1" && failuresLeft > 0) {
            failuresLeft -= 1;
            throw new Error("metadata write denied at C:\\Users\\alice\\secret\\token.txt");
          }
        },
      },
    },
  });
  try {
    await w.register(["ctrl-a"]);
    const h = w.getAgent("ctrl-a");
    assert.ok(h.setAttempts.length >= 1, "lease write was attempted");
    assert.equal(h.sends.length, 0, "no wake may be delivered while the SW yield lease is not durably written");
    assert.equal(w.reminder.getDiagnostics().lease, null);
    assert.equal(w.logs.logError.length, 1);
    assert.doesNotMatch(w.logs.logError[0], /alice|secret|token\.txt/);
    // Before retry delay: still silent (bounded retry, no hot loop).
    w.clock.advanceMono(4999);
    await w.settle(4);
    assert.equal(h.sends.length, 0);
    assert.equal(h.setAttempts.filter((p) => p["cross-host-orchestrator-requirement-wake-lease"]?.schema).length, 1);
    // At retry delay the lease succeeds; only then may the single precise wake be sent.
    w.clock.advanceMono(1);
    await w.settle(8);
    assert.equal(h.sends.length, 1, "wake sent only after successful durable lease write");
    assert.equal(h.metadata["cross-host-orchestrator-requirement-wake-lease"]?.seq, 2);
    assert.notEqual(w.reminder.getDiagnostics().lease, null);
  } finally { w.dispose(); }
});

test("M-04 + 可选-1 零执行：任何 Proxy 直接拒绝且 0 trap；不再对 raw 调 JSON.stringify；超长稠密数组/对象键按硬上限提前 fail-closed", () => {
  const targetProjection = proj();
  let trapCalls = 0;
  const proxy = new Proxy(targetProjection, {
    get(t, p, r) { trapCalls += 1; return Reflect.get(t, p, r); },
    getPrototypeOf(t) { trapCalls += 1; return Reflect.getPrototypeOf(t); },
    ownKeys(t) { trapCalls += 1; return Reflect.ownKeys(t); },
    getOwnPropertyDescriptor(t, p) { trapCalls += 1; return Reflect.getOwnPropertyDescriptor(t, p); },
    has(t, p) { trapCalls += 1; return Reflect.has(t, p); },
    set(t, p, v, r) { trapCalls += 1; return Reflect.set(t, p, v, r); },
  });
  const read = readRequirementWakeProjection({ [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: proxy }, BASE);
  assert.notEqual(read.status, "valid", "a Proxy projection must never be accepted/washed into valid");
  assert.equal(read.workReady, false);
  assert.equal(trapCalls, 0, "no Proxy trap may execute (including get/toJSON/getPrototypeOf/ownKeys)");
  assert.equal(normalizeStrictPlainJsonObject(proxy), null);
  assert.equal(trapCalls, 0);
  // Also hostile Proxy metadata container zero traps.
  const metaProxy = new Proxy({}, { getPrototypeOf() { trapCalls += 1; return Object.prototype; }, ownKeys() { trapCalls += 1; return []; }, getOwnPropertyDescriptor() { trapCalls += 1; return undefined; }, get() { trapCalls += 1; return proxy; } });
  assert.equal(readRequirementWakeProjection(metaProxy, BASE).status, "missing");
  assert.equal(trapCalls, 0);

  // Optional-1: hard limits applied BEFORE full traversal/clone.
  const huge = new Array(200_000).fill(1);
  const started = performance.now();
  assert.equal(normalizeStrictPlainJsonObject({ items: huge }), null, "array exceeding hard max length rejected before traversal");
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 100, `oversized dense array must fail fast, took ${elapsed.toFixed(1)}ms`);
  const hugeKeys = {};
  for (let i = 0; i < 5000; i++) hugeKeys[`k${i}`] = 1;
  assert.equal(normalizeStrictPlainJsonObject(hugeKeys), null, "object with too many keys rejected before full traversal");
  assert.equal(readRequirementWakeProjection(meta(proj({ emptyIds: huge.map(() => "R") })), BASE).status, "invalid");
  // Normal bounded plain JSON still clones correctly.
  const ok = normalizeStrictPlainJsonObject({ a: [1, "x", null, true], b: { c: 2 } });
  assert.deepEqual(ok, { a: [1, "x", null, true], b: { c: 2 } });
});

test("M-05 能力令牌严格白名单：未知/空白/仅 projection/重复/仅 x/超限全部 fail-closed，只有包含有效 suppress 的已定义无重复令牌可 workReady", () => {
  const invalidCapabilities = [
    ["bogus"],
    [" "],
    ["requirement_wake_projection"],
    ["suppress_empty_requirements", "bogus"],
    ["suppress_empty_requirements", " "],
    ["suppress_empty_requirements", "suppress_empty_requirements"],
    ["suppress_empty_requirements", "requirement_wake_projection", "suppress_empty_requirements"],
    [""],
    new Array(64).fill("x"),
    ["requirement_wake_projection", "requirement_wake_projection"],
    ["SUPPRESS_EMPTY_REQUIREMENTS"],
    ["suppress_empty_requirements "],
  ];
  for (const capabilities of invalidCapabilities) {
    const r = readRequirementWakeProjection(meta(proj({ capabilities })), BASE);
    assert.equal(r.status, "invalid", `capabilities ${JSON.stringify(capabilities).slice(0, 120)} must be rejected`);
    assert.equal(r.workReady, false);
    const ev = evaluateWakeController(controller("ctrl-a", { projection: proj({ capabilities }) }), BASE);
    assert.equal(ev.eligible, false);
    assert.equal(ev.supportsSuppression, false);
  }
  for (const capabilities of [
    ["requirement_wake_projection", "suppress_empty_requirements"],
    ["suppress_empty_requirements", "requirement_wake_projection"],
    ["suppress_empty_requirements"],
  ]) {
    const r = readRequirementWakeProjection(meta(proj({ capabilities })), BASE);
    assert.equal(r.status, "valid", JSON.stringify(capabilities));
    assert.equal(r.workReady, true);
  }
});

test("M-06 half-open 单探针门禁：瞬态 full/warming/paused/offline/admitted:false/空列表/error 绝不清 gate，仅权威恢复 open、更新 backoffUntil 周期或明确重置才清", () => {
  const T = BASE + 45_000;
  const half = hostEval("srv-home", "家-pc", { elasticState: "half_open", admitted: true, backoffUntil: T, reason: "半开试探(净余6.4核/24.0GB)" });
  const controllers = [controller("ctrl-a"), controller("ctrl-b")];
  let plan = planElasticWake({ now: BASE, monotonicNow: 1000, snapshot: snapshotOf([half]), controllers, rotation: ["ctrl-a", "ctrl-b"], state: createElasticWakeState() });
  assert.equal(plan.action, "wake");
  assert.equal(plan.candidate.kind, "half_open_probe");
  assert.equal(plan.candidate.agentId, "ctrl-a");
  let state = grantWakeLease(plan.state, { agentId: "ctrl-a", now: BASE, monotonicNow: 1000, ttlMs: 60_000, kind: "half_open_probe", targetServerId: "srv-home", baselineOwnSignature: "", factKey: plan.candidate.workKey, probeCycleKey: plan.candidate.probeCycleKey });
  assert.equal(state.probeGate?.cycleKey, String(T));
  state = releaseWakeLease(state); // probe-woken controller idled out early; gate must still guard the same cycle
  const transients = [
    ["full admitted:false", snapshotOf([hostEval("srv-home", "家-pc", { elasticState: "full", admitted: false, reason: "饱和中(CPU 90%)" })])],
    ["warming", snapshotOf([hostEval("srv-home", "家-pc", { elasticState: "warming", admitted: false, reason: "观察中(剩45s)" })])],
    ["paused", snapshotOf([hostEval("srv-home", "家-pc", { elasticState: "paused", admitted: false, reason: "勿扰中" })])],
    ["offline", snapshotOf([hostEval("srv-home", "家-pc", { elasticState: "offline", admitted: false, online: false, reachable: false, reason: "离线" })])],
    ["half_open admitted:false (probe in flight)", snapshotOf([hostEval("srv-home", "家-pc", { elasticState: "half_open", admitted: false, backoffUntil: T, reason: "半开试探占用" })])],
    ["empty host list", snapshotOf([])],
    ["snapshot error", snapshotOf([], { error: "读取失败" })],
    ["null snapshot", null],
  ];
  for (const [name, snapshot] of transients) {
    plan = planElasticWake({ now: BASE + 1000, monotonicNow: 2000, snapshot, controllers, rotation: ["ctrl-a", "ctrl-b"], state });
    assert.deepEqual(plan.state.probeGate, { serverId: "srv-home", cycleKey: String(T), grantedAt: 1000 }, `${name} must NOT clear the probe gate`);
    state = plan.state;
  }
  // Same half-open cycle returns after transients: still silent for ctrl-b.
  plan = planElasticWake({ now: BASE + 2000, monotonicNow: 3000, snapshot: snapshotOf([half]), controllers, rotation: ["ctrl-a", "ctrl-b"], state });
  assert.equal(plan.action, "silent");
  assert.equal(plan.candidate, null);
  assert.equal(plan.reason, "half_open_probe_already_woken");
  assert.deepEqual(plan.state.probeGate, { serverId: "srv-home", cycleKey: String(T), grantedAt: 1000 });
  // Authoritative newer backoff epoch (backoffUntil advanced) clears old gate and allows one fresh probe for B.
  const newerHalf = hostEval("srv-home", "家-pc", { elasticState: "half_open", admitted: true, backoffUntil: T + 90_000, reason: "半开试探(净余6.4核/24.0GB)" });
  plan = planElasticWake({ now: BASE + 3000, monotonicNow: 4000, snapshot: snapshotOf([newerHalf]), controllers, rotation: ["ctrl-a", "ctrl-b"], state });
  assert.equal(plan.action, "wake");
  assert.equal(plan.candidate.kind, "half_open_probe");
  assert.equal(plan.candidate.agentId, "ctrl-b");
  state = grantWakeLease(plan.state, { agentId: "ctrl-b", now: BASE + 3000, monotonicNow: 4000, ttlMs: 60_000, kind: "half_open_probe", targetServerId: "srv-home", baselineOwnSignature: "", factKey: plan.candidate.workKey, probeCycleKey: plan.candidate.probeCycleKey });
  assert.equal(state.probeGate.cycleKey, String(T + 90_000));
  // Authoritative healthy recovery to open clears gate and normal wake resumes.
  state = releaseWakeLease(state);
  const recovered = hostEval("srv-home", "家-pc", { elasticState: "open", admitted: true });
  plan = planElasticWake({ now: BASE + 4000, monotonicNow: 5000, snapshot: snapshotOf([recovered]), controllers, rotation: ["ctrl-a", "ctrl-b"], state });
  assert.equal(plan.action, "wake");
  assert.equal(plan.candidate.kind, "normal");
  assert.equal(plan.state.probeGate, null);
});

test("M-07 慢空转回合：运行中保留 idle 计数与事实签名，慢回合 61s 空转仍按 1→2→3→suppressed 收敛；仅进展/指纹变化/空闲确认无工作才清", () => {
  const mono = 1000;
  const controllersIdle = [controller("ctrl-a")];
  const controllersRunning = [controller("ctrl-a", { running: true, settled: false })];
  let state = createElasticWakeState();
  const sleep = (ms) => mono + ms;
  // First empty spin count=1.
  state = recordIdleSpin(state, { agentId: "ctrl-a", now: BASE, monotonicNow: mono, factKey: "fp-r2" });
  assert.equal(state.idle["ctrl-a"].count, 1);
  // Controller is RUNNING for a slow 61s turn: planner must preserve idle record even though evaluation is not wakeable.
  let plan = planElasticWake({ now: BASE + 61_000, monotonicNow: sleep(61_000), snapshot: snapshotOf([hostEval("srv-home", "家-pc")]), controllers: controllersRunning, rotation: ["ctrl-a"], state });
  assert.equal(plan.action, "silent");
  assert.equal(plan.state.idle["ctrl-a"]?.count, 1, "running controller must not reset/lose its idle-spin count");
  assert.equal(plan.state.idle["ctrl-a"]?.factKey, "fp-r2");
  // Slow empty completion records count=2 (not 1 again).
  state = recordIdleSpin(plan.state, { agentId: "ctrl-a", now: BASE + 61_000, monotonicNow: sleep(61_000), factKey: "fp-r2" });
  assert.equal(state.idle["ctrl-a"].count, 2);
  plan = planElasticWake({ now: BASE + 122_000, monotonicNow: sleep(122_000), snapshot: snapshotOf([hostEval("srv-home", "家-pc")]), controllers: controllersRunning, rotation: ["ctrl-a"], state });
  assert.equal(plan.state.idle["ctrl-a"]?.count, 2, "second slow running turn must preserve count=2");
  state = recordIdleSpin(plan.state, { agentId: "ctrl-a", now: BASE + 122_000, monotonicNow: sleep(122_000), factKey: "fp-r2" });
  assert.equal(state.idle["ctrl-a"].count, 3);
  assert.equal(state.idle["ctrl-a"].suppressed, true, "third slow idle spin reaches bounded suppression");
  plan = planElasticWake({ now: BASE + 183_000, monotonicNow: sleep(183_000), snapshot: snapshotOf([hostEval("srv-home", "家-pc")]), controllers: controllersIdle, rotation: ["ctrl-a"], state });
  assert.equal(plan.action, "silent", "suppressed slow spinner must not be woken unbounded");
  assert.equal(plan.state.idle["ctrl-a"]?.suppressed, true);
  // Fact fingerprint change clears old idle record even while running.
  const changedControllers = [controller("ctrl-a", { running: true, settled: false, projection: proj({ fingerprint: "fp-new", emptyIds: ["R125"] }) })];
  plan = planElasticWake({ now: BASE + 184_000, monotonicNow: sleep(184_000), snapshot: snapshotOf([hostEval("srv-home", "家-pc")]), controllers: changedControllers, rotation: ["ctrl-a"], state });
  assert.equal(plan.state.idle["ctrl-a"], undefined, "changed dispatchable-work fact resets stale idle count");
  // Settled idle + confirmed no dispatchable work clears old idle record.
  const noWorkControllers = [controller("ctrl-a", { projection: proj({ hasDispatchableWork: false, emptyIds: [] }) })];
  plan = planElasticWake({ now: BASE + 185_000, monotonicNow: sleep(185_000), snapshot: snapshotOf([hostEval("srv-home", "家-pc")]), controllers: noWorkControllers, rotation: ["ctrl-a"], state });
  assert.equal(plan.state.idle["ctrl-a"], undefined, "settled idle confirmed no work resets idle count");
  // Incomplete observation (null) while idle is not "confirmed no work": preserve bounded history.
  const unknownControllers = [controller("ctrl-a", { projection: proj({ hasDispatchableWork: null, emptyIds: [] }) })];
  state = recordIdleSpin(createElasticWakeState(), { agentId: "ctrl-a", now: BASE, monotonicNow: mono, factKey: "fp-r2" });
  plan = planElasticWake({ now: BASE + 186_000, monotonicNow: sleep(186_000), snapshot: snapshotOf([hostEval("srv-home", "家-pc")]), controllers: unknownControllers, rotation: ["ctrl-a"], state });
  assert.equal(plan.state.idle["ctrl-a"]?.count, 1, "null observation incomplete does not clear idle history");
});

test("M-08 协调器幽灵写：在途 A 写入期间 dispose/releaseAll/全部 untrack 立即递增代际终止后续 B/C，A 返回后自动补清理，绝不留无主有效租约", async () => {
  const KEY = "cross-host-orchestrator-requirement-wake-lease";
  const scenarios = ["dispose", "releaseAll", "untrackAll"];
  for (const scenario of scenarios) {
    const clock = createSplitClock({ wall: BASE, mono: 1000 });
    const writes = [];
    const pending = [];
    const coord = createRequirementWakeLeaseCoordinator({
      instanceId: `cho-r2-m08-${scenario}`,
      now: clock.wall,
      wallNow: clock.wall,
      monotonicNow: clock.mono,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      writeMetadata: (agentId, patch) => {
        writes.push({ agentId, patch: structuredClone(patch), mono: clock.mono() });
        if (patch[KEY] === null) return Promise.resolve();
        return new Promise((resolvePromise) => { pending.push({ agentId, patch: structuredClone(patch), resolve: resolvePromise }); });
      },
      log: () => {},
      logError: () => {},
    });
    try {
      const syncPromise = coord.sync([{ agentId: "ctrl-a", status: "active" }, { agentId: "ctrl-b", status: "active" }, { agentId: "ctrl-c", status: "active" }]);
      await flush();
      assert.equal(pending.length, 1, `${scenario}: first lease write should be in flight`);
      assert.equal(pending[0].agentId, "ctrl-a");
      let releasePromise = null;
      if (scenario === "dispose") coord.dispose();
      else if (scenario === "releaseAll") releasePromise = coord.releaseAll();
      else {
        coord.release("ctrl-a");
        coord.release("ctrl-b");
        coord.release("ctrl-c");
      }
      await flush(4);
      clock.advanceMono(1); // in-flight write still not returned; generation already bumped synchronously
      pending[0].resolve();
      await flush(60);
      if (releasePromise) await releasePromise;
      await flush(40);
      const sets = writes.filter((w) => w.patch[KEY] && w.patch[KEY].schema);
      const clears = writes.filter((w) => w.patch[KEY] === null);
      assert.deepEqual(sets.map((w) => w.agentId), ["ctrl-a"], `${scenario}: stale in-flight loop must not continue writing B/C ghost leases`);
      assert.deepEqual(clears.map((w) => w.agentId), ["ctrl-a"], `${scenario}: the already-sent in-flight A lease must be compensated with {KEY:null}`);
      // No ghost B/C keys even if any write tracker existed; only A set+cleared.
      assert.equal(writes.filter((w) => w.agentId !== "ctrl-a").length, 0, `${scenario}: no metadata write for later controllers after invalidation`);
      // In-flight A was not left active in coordinator state.
      assert.equal(coord.getLeaseRecord("ctrl-a"), undefined);
      assert.equal(coord.getLeaseRecord("ctrl-b"), undefined);
      assert.equal(coord.getLeaseRecord("ctrl-c"), undefined);
      // Late sync after dispose must be ignored.
      if (scenario === "dispose") {
        const before = writes.length;
        await coord.sync([{ agentId: "ctrl-b", status: "active" }]);
        assert.equal(writes.length, before);
      }
      void syncPromise.catch(() => {});
    } finally { coord.dispose(); await flush(); }
  }
});

test("建议-3 重叠 sync 合并/串行：并发多次 sync 绝不双写 seq1/seq2，且总是采用最新一次状态（移除的控制器不写）", async () => {
  const KEY = "cross-host-orchestrator-requirement-wake-lease";
  const clock = createSplitClock({ wall: BASE, mono: 1000 });
  const writes = [];
  const coord = createRequirementWakeLeaseCoordinator({
    instanceId: "cho-r2-overlap",
    now: clock.wall,
    wallNow: clock.wall,
    monotonicNow: clock.mono,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    writeMetadata: async (agentId, patch) => {
      writes.push({ agentId, patch: structuredClone(patch) });
      await Promise.resolve();
      await Promise.resolve();
    },
    log: () => {},
    logError: () => {},
  });
  try {
    const p1 = coord.sync([{ agentId: "ctrl-a", status: "active" }, { agentId: "ctrl-b", status: "active" }]);
    const p2 = coord.sync([{ agentId: "ctrl-a", status: "active" }, { agentId: "ctrl-b", status: "active" }]);
    const p3 = coord.sync([{ agentId: "ctrl-a", status: "active" }]);
    const p4 = coord.sync([{ agentId: "ctrl-a", status: "active" }, { agentId: "ctrl-c", status: "active" }]);
    await Promise.all([p1, p2, p3, p4]);
    await flush(20);
    const sets = writes.filter((w) => w.patch[KEY]?.schema);
    assert.equal(sets.filter((w) => w.agentId === "ctrl-a").length, 1, "overlapping sync writes A exactly once (no seq1/seq2 double write)");
    assert.equal(sets.filter((w) => w.agentId === "ctrl-b").length, 0, "controller absent from latest desired state is never written by a stale pass");
    assert.equal(sets.filter((w) => w.agentId === "ctrl-c").length, 1, "latest active controller is written once");
    const seqs = writes.map((w) => w.patch[KEY]?.seq).filter((n) => typeof n === "number");
    assert.deepEqual(seqs.sort(), [1, 1], "each successfully written controller starts at its own seq 1; no agent is double-written seq1/seq2");
    // Concurrent same-controller overlaps do not advance seq twice.
    const before = writes.length;
    const desiredStable = [{ agentId: "ctrl-a", status: "active" }, { agentId: "ctrl-c", status: "active" }];
    await Promise.all([coord.sync(desiredStable), coord.sync(desiredStable), coord.sync(desiredStable)]);
    assert.equal(writes.length, before, "no due renewal: overlapping syncs produce zero extra writes");
  } finally { coord.dispose(); await flush(); }
});

test("M-09 勿扰保存竞态：paused:true 与 enabled:false 共用代际作废+在途撤回通道，绝不授予单步租约/记 sent；遥测旧代际在途采集被丢弃不晚写 open", async () => {
  // Part A: reminder in-flight send while paused saved.
  {
    let resolveSend = null;
    const sendGate = new Promise((resolvePromise) => { resolveSend = resolvePromise; });
    const w = createReminderWorld({
      agents: {
        "ctrl-a": {
          sendImpl: async ({ handle }) => {
            await sendGate;
          },
        },
      },
    });
    try {
      w.reminder.onVerified("ctrl-a", w.paseo);
      await flush(30);
      w.clock.advanceMono(0);
      await flush(30);
      const h = w.getAgent("ctrl-a");
      assert.equal(h.sends.length, 1, "send is in flight");
      assert.equal(h.withdrawals.length, 0);
      w.mutateSettings({ paused: true });
      w.reminder.settingsChanged();
      resolveSend();
      await w.settle(5);
      assert.equal(h.withdrawals.length, 1, "paused save during in-flight send must withdraw via the same invalidation channel as enabled:false");
      assert.equal(w.logs.log.some((line) => line.includes(" sent ")), false, "must never log sent / grant lease after paused invalidation");
      assert.equal(w.reminder.getDiagnostics().lease, null, "no single-step lease may be granted");
      assert.equal(h.sends.length, 1);
      // Still paused: no further wake.
      w.clock.advanceMono(70_000);
      await w.settle(3);
      assert.equal(h.sends.length, 1);
    } finally { w.dispose(); }
  }
  // Part B: unpause after paused invalidation recovers normally.
  {
    const w = createReminderWorld({ agents: { "ctrl-a": {} } });
    try {
      await w.register(["ctrl-a"]);
      assert.equal(w.getAgent("ctrl-a").sends.length, 1);
      w.mutateSettings({ paused: true });
      w.reminder.settingsChanged();
      await w.settle(2);
      w.clock.advanceMono(70_000);
      await w.settle(3);
      assert.equal(w.getAgent("ctrl-a").sends.length, 1, "paused host is non-wakeable");
      w.mutateSettings({ paused: false });
      w.reminder.settingsChanged();
      await w.settle(5);
      assert.equal(w.getAgent("ctrl-a").sends.length, 2, "unpausing resumes precise wakes");
    } finally { w.dispose(); }
  }
  // Part C: telemetry publishGeneration discards stale old-settings open sample.
  {
    let wall = 1_700_000_000_000;
    const feed = { busy: 100, idle: 900 };
    const cpu = () => [{ model: "test", speed: 1000, times: { user: feed.busy, nice: 0, sys: 0, idle: feed.idle, irq: 0 } }];
    let memoryMB = 20_000;
    const writes = [];
    const settingsRef = { value: { hostRole: "interactive", paused: false } };
    let deferList = false;
    let resolveListGate = null;
    const pendingPaseo = {
      agents: {
        list: async () => {
          if (deferList) return new Promise((resolvePromise) => { resolveListGate = resolvePromise; });
          return { entries: [], pageInfo: { hasMore: false } };
        },
      },
    };
    const publisher = createHostTelemetryPublisher({
      serverId: "srv-target",
      getPaseo: () => pendingPaseo,
      localActivityTimeoutMs: 10_000,
      localActivityPageLimit: 10,
      localActivityMaxPages: 2,
      transport: {
        async read() { return null; },
        async write(api, signal) {
          writes.push({ at: wall, state: signal.state, signal: structuredClone(signal) });
          return true;
        },
      },
      now: () => wall,
      sampleCpuTimes: cpu,
      sampleMemory: async () => ({ availMemMB: memoryMB, basis: "linux-memavailable", fallback: false }),
      getSettings: () => settingsRef.value,
    });
    try {
      // Warm up to the first open publish.
      await publisher.sampleNow();
      for (let i = 0; i < 4; i++) {
        feed.busy += 30; feed.idle += 70; wall += 15_000;
        await publisher.sampleNow();
      }
      assert.equal(writes.length, 1);
      assert.equal(writes[0].state, "open");
      const writesBeforeRace = writes.length;
      memoryMB = 26_000; // cross memory bucket so an open sample would really write
      feed.busy += 30; feed.idle += 70; wall += 15_000;
      deferList = true;
      const staleSample = publisher.sampleNow();
      await flush(25);
      assert.ok(resolveListGate, "old-generation sample is suspended in local activity enumeration after reading old settings");
      // Operator saves paused=true while old open sample is in flight.
      settingsRef.value = { hostRole: "interactive", paused: true };
      const immediatePaused = publisher.onSettingsChanged();
      const pauseMark = writes.length;
      deferList = false;
      resolveListGate({ entries: [], pageInfo: { hasMore: false } });
      const [oldResult, pausedResult] = await Promise.all([staleSample, immediatePaused]);
      assert.equal(oldResult.published, false, "stale old-settings sample must be discarded, never published late");
      assert.equal(oldResult.skippedReason, "superseded");
      assert.equal(pausedResult.published, true);
      assert.equal(pausedResult.signal.state, "paused");
      const lateWrites = writes.slice(pauseMark);
      assert.ok(lateWrites.length >= 1);
      assert.equal(lateWrites.every((w) => w.state === "paused"), true, `after paused save no late open write may occur: ${JSON.stringify(lateWrites.map((w) => w.state))}`);
      assert.equal(writes.slice(writesBeforeRace).some((w) => w.state === "open"), false, "old in-flight open sample must never be written");
      assert.equal(publisher.lastPublished.state, "paused");
      assert.equal(publisher.state, "paused");
    } finally { publisher.dispose(); }
  }
});

test("可选-2 requestOnboarding：await 后重验 tracked/enabled/not-paused，暂停或 untrack 后结果不标已登记且不误发", async () => {
  // Paused during onboarding send await.
  {
    let resolveSend = null;
    let gateOpen = false;
    const sendGate = new Promise((resolvePromise) => { resolveSend = resolvePromise; });
    const w = createReminderWorld({
      agents: {
        "ctrl-a": {
          metadata: { "keep.me": { value: 1 } },
          sendImpl: async () => {
            if (!gateOpen) await sendGate;
          },
        },
      },
    });
    try {
      await w.register(["ctrl-a"]);
      assert.equal(w.getAgent("ctrl-a").sends.length, 0, "missing projection never auto-wakes");
      const pending = w.reminder.requestOnboarding("ctrl-a");
      await flush(20);
      assert.equal(w.getAgent("ctrl-a").sends.length, 1, "onboarding send is in flight");
      w.mutateSettings({ paused: true });
      w.reminder.settingsChanged();
      resolveSend();
      const result = await pending;
      assert.equal(result.sent, false, "paused during await must not report onboarding sent");
      assert.equal(w.getAgent("ctrl-a").withdrawals.length, 1, "default onboarding send is withdrawn on paused invalidation");
      // After unpause and no pending gate, explicit retry may send — proves not marked already_sent.
      gateOpen = true;
      w.mutateSettings({ paused: false });
      w.reminder.settingsChanged();
      await w.settle(2);
      const retry = await w.reminder.requestOnboarding("ctrl-a");
      assert.equal(retry.sent, true, "failed/withdrawn onboarding must not be permanently deduped");
      assert.equal(w.getAgent("ctrl-a").sends.length, 2);
      const second = await w.reminder.requestOnboarding("ctrl-a");
      assert.equal(second.sent, false);
      assert.equal(second.reason, "already_sent");
    } finally { w.dispose(); }
  }
  // Untracked during metadata refresh await.
  {
    let releaseRefresh = null;
    let deferNextRefresh = false;
    const w = createReminderWorld({
      agents: {
        "ctrl-b": {
          metadata: { "keep.me": { value: 1 } },
          refreshImpl: async () => {
            if (deferNextRefresh) {
              deferNextRefresh = false;
              await new Promise((resolvePromise) => { releaseRefresh = resolvePromise; });
            }
            return { agent: { id: "ctrl-b", status: "idle", metadata: w.getAgent("ctrl-b").metadata, labels: {}, nextTurnPending: false, activeTurn: null, pendingPermissions: [], archivedAt: null } };
          },
        },
      },
    });
    try {
      await w.register(["ctrl-b"]);
      const before = w.getAgent("ctrl-b").sends.length;
      deferNextRefresh = true;
      const pending = w.reminder.requestOnboarding("ctrl-b");
      await flush(10);
      assert.ok(releaseRefresh, "onboarding refresh is suspended");
      w.reminder.untrack("ctrl-b");
      releaseRefresh();
      const result = await pending;
      assert.equal(result.sent, false, "untracked during refresh await must not send onboarding");
      assert.equal(w.getAgent("ctrl-b").sends.length, before, "no send to untracked controller");
      assert.notEqual(result.reason, "already_sent");
    } finally { w.dispose(); }
  }
});

test("可选-3 pure planner：admitted:true 与非准入 elasticState/offline/reachable:false/truncated/eligible:false 自相矛盾时 fail-closed 视为不可准入", () => {
  const contradictions = [
    ["paused admitted true", hostEval("srv-x", "X", { elasticState: "paused", admitted: true })],
    ["backing_off admitted true", hostEval("srv-x", "X", { elasticState: "backing_off", admitted: true, backoffUntil: BASE + 1000 })],
    ["full admitted true", hostEval("srv-x", "X", { elasticState: "full", admitted: true })],
    ["warming admitted true", hostEval("srv-x", "X", { elasticState: "warming", admitted: true })],
    ["cruise admitted true", hostEval("srv-x", "X", { elasticState: "cruise", admitted: true })],
    ["offline admitted true", hostEval("srv-x", "X", { elasticState: "offline", admitted: true, online: false, reachable: false })],
    ["error admitted true", hostEval("srv-x", "X", { elasticState: "error", admitted: true })],
    ["truncated admitted true", hostEval("srv-x", "X", { elasticState: "open", admitted: true, truncated: true })],
    ["offline flag admitted true", hostEval("srv-x", "X", { elasticState: "open", admitted: true, online: false })],
    ["unreachable admitted true", hostEval("srv-x", "X", { elasticState: "open", admitted: true, reachable: false })],
    ["eligible false admitted true", hostEval("srv-x", "X", { elasticState: "open", admitted: true, eligible: false })],
    ["capacityAdmitted false admitted true", hostEval("srv-x", "X", { elasticState: "open", admitted: true, capacityAdmitted: false })],
    ["unknown elasticState admitted true", hostEval("srv-x", "X", { elasticState: "bogus_future_state", admitted: true })],
  ];
  for (const [name, host] of contradictions) {
    const summary = analyzeWakeTargets(snapshotOf([host]), BASE);
    assert.equal(summary.admitted.length, 0, `${name}: must not be admitted`);
    const plan = planElasticWake({ now: BASE, monotonicNow: 1000, snapshot: snapshotOf([host]), controllers: [controller("ctrl-a")], rotation: ["ctrl-a"], state: createElasticWakeState() });
    assert.notEqual(plan.action, "wake", `${name}: planner must stay silent`);
    assert.equal(plan.candidate, null);
  }
  // Authoritative admissible states still accepted: open, degraded, half_open admitted true.
  for (const [state, extra] of [["open", {}], ["degraded", { telemetryStatus: "unavailable", reason: "未装采集降级(0在跑可接1路)" }], ["half_open", { backoffUntil: BASE + 1000 }]]) {
    const host = hostEval("srv-ok", "OK", { elasticState: state, admitted: true, ...extra });
    const summary = analyzeWakeTargets(snapshotOf([host]), BASE);
    assert.equal(summary.admitted.length, 1, `${state} admitted true remains admissible`);
  }
});

test("建议-2 文档精确对齐：清理残留 R123「未发布/0.7.10」旧标题；paused 明确区分保存即时发布一次、重复保存不刷写、后台空闲45s/工作态60s 低频心跳保活", async () => {
  const overview = readFileSync(join(root, "OVERVIEW.md"), "utf8");
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const requirements = readFileSync(join(root, "REQUIREMENTS.md"), "utf8");
  const combined = [overview, changelog, requirements].join("\n");
  assert.doesNotMatch(combined, /未发布、版本保持\s*`?0\.7\.10`?/, "no residual unreleased/0.7.10 wording in docs");
  assert.doesNotMatch(combined, /未发布，版本保持\s*`?0\.7\.10`?/);
  const changelogBeforeV0710 = changelog.split("## v0.7.10")[0];
  assert.doesNotMatch(changelogBeforeV0710, /^#{2,4} .*未发布/m, "released v0.8.0 history headings must not claim unreleased");
  assert.doesNotMatch(changelogBeforeV0710, /^#{2,4} .*版本保持 `0\.7\.10`/m, "released v0.8.0 history headings must not claim version stays 0.7.10");
  assert.doesNotMatch(overview, /^#{2,4} .*未发布/m);
  assert.doesNotMatch(requirements, /^### REQ-.*未发布/m);
  // Accurate paused heartbeat wording: immediate once on save, repeated saves quiet, background low-frequency heartbeat remains.
  assert.doesNotMatch(combined, /持续 paused 死区不刷写|持续暂停期间不刷写/, "must not falsely claim paused never writes again");
  assert.match(combined, /(?:保存|开启)[^\n]{0,160}(?:即时|立即)[^\n]{0,120}(?:一次|1 次)[^\n]{0,160}(?:state_changed|paused)/);
  assert.match(combined, /(?:重复保存|连续重复保存)[^\n]{0,120}(?:不|零)[^\n]{0,40}(?:刷写|额外写|写)/);
  assert.match(combined, /(?:空闲|idle)[^\n]{0,80}45s|45s[^\n]{0,80}(?:空闲|idle)/i);
  assert.match(combined, /(?:工作态|working|运行态)[^\n]{0,80}60s|60s[^\n]{0,80}(?:工作态|working|运行态)/i);
  // Behavior positive control: paused still emits the existing low-frequency idle heartbeat at 45s (state stays paused).
  let wall = 1_710_000_000_000;
  const feed = { busy: 100, idle: 900 };
  const cpu = () => [{ model: "test", speed: 1000, times: { user: feed.busy, nice: 0, sys: 0, idle: feed.idle, irq: 0 } }];
  const writes = [];
  const settingsRef = { value: { hostRole: "interactive", paused: false } };
  let resolveCalls = 0;
  const publisher = createHostTelemetryPublisher({
    serverId: "srv-doc",
    transport: { async read() { return null; }, async write(api, signal) { writes.push({ at: wall, signal: structuredClone(signal) }); return true; } },
    now: () => wall,
    sampleCpuTimes: cpu,
    sampleMemory: async () => ({ availMemMB: 20_000, basis: "linux-memavailable", fallback: false }),
    getActivity: () => ({ runningCount: 0 }),
    getSettings: () => settingsRef.value,
  });
  try {
    // Warm up four real windows to ready/open, then flip paused immediately.
    await publisher.sampleNow();
    for (let i = 0; i < 4; i++) { feed.busy += 30; feed.idle += 70; wall += 15_000; await publisher.sampleNow(); }
    settingsRef.value = { hostRole: "interactive", paused: true };
    const immediate = await publisher.onSettingsChanged();
    assert.equal(immediate.signal.state, "paused");
    assert.equal(immediate.decision.reasons.includes("state_changed"), true);
    const afterImmediate = writes.length;
    // Repeated saves while still paused: dead-band quiet.
    const repeated = await publisher.onSettingsChanged();
    assert.equal(repeated.published, false);
    assert.equal(writes.length, afterImmediate);
    // Background idle heartbeat at 45s still keeps the paused signal fresh; never flips to open.
    feed.busy += 0; feed.idle += 0; wall += 45_000;
    const heartbeat = await publisher.sampleNow();
    assert.equal(heartbeat.published, true, "idle paused host sends the existing 45s heartbeat keepalive");
    assert.equal(heartbeat.signal.state, "paused");
    assert.equal(heartbeat.decision.reasons.includes("idle_heartbeat"), true);
    assert.equal(writes.at(-1).signal.state, "paused");
    assert.equal(hostTelemetrySignalSchema.safeParse(writes.at(-1).signal).success, true);
  } finally { publisher.dispose(); }
});
