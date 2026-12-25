import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostLoadReminder } from "../server/host-load-reminder.ts";
import {
  REQUIREMENT_WAKE_PROJECTION_METADATA_KEY,
  REQUIREMENT_WAKE_PROJECTION_SCHEMA,
  REQUIREMENT_WAKE_PROJECTION_CAPABILITIES,
} from "../shared/requirement-wake.ts";

/**
 * R124: this file previously locked the superseded R115 "runningCount gap" reminder trigger.
 * The trigger is now the elastic scheduler's real `admitted === true` verdict plus a valid
 * session-workbench R126 `hasDispatchableWork === true` projection. These unit tests focus on
 * the sender/lifecycle edge cases of the new in-place orchestrator; the full pure planner and
 * multi-controller rotation matrices live in r124-elastic-wake / r124-wake-integration.
 */

const BASE = 1_800_000_000_000;
const flush = async (rounds = 24) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)); };
function createClock(start = BASE) {
  let current = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    setTimer: (callback, ms) => { const id = nextId++; timers.set(id, { callback, at: current + Math.max(0, ms) }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    advance: (ms) => {
      const target = current + ms;
      for (;;) {
        let earliest = null;
        for (const [id, timer] of timers) if (timer.at <= target && (earliest === null || timer.at < earliest.at)) earliest = { id, ...timer };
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
const target = (label, serverId) => ({ label, serverId, os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" });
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
function projection(overrides = {}) {
  return {
    schema: REQUIREMENT_WAKE_PROJECTION_SCHEMA,
    instanceId: "sw-unit",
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
function hostEvaluation(serverId, label, overrides = {}) {
  const admitted = overrides.admitted !== undefined ? overrides.admitted : true;
  return {
    serverId, label, online: true, reachable: true, runningCount: overrides.runningCount ?? 0, truncated: false,
    elasticState: overrides.elasticState ?? "open", telemetryStatus: "valid", taskWeight: "heavy",
    admitted, eligible: admitted, capacityAdmitted: admitted, rank: admitted ? 1 : null,
    reason: overrides.reason ?? (admitted ? "可承接(净余6.4核/24.0GB)" : "饱和中(CPU 90%)"),
  };
}
function makeSnapshot(evaluations, signatures = {}) {
  const admitted = evaluations.filter((h) => h.admitted === true);
  const hosts = evaluations.map((h) => ({ label: h.label, serverId: h.serverId, online: true, reachable: true, status: "ok", runningCount: h.runningCount, idleCount: 0, totalRunningCount: h.runningCount, controllerRunningCount: 0, truncated: false, elasticState: h.elasticState, telemetryStatus: "valid", reason: h.reason, admitted: h.admitted }));
  return {
    generatedAt: new Date(BASE).toISOString(), source: "live", hosts,
    onlineRegisteredCount: hosts.length, reachableRegisteredCount: hosts.length, completeRegisteredCount: hosts.length,
    recommendedTargets: admitted.map((h) => ({ label: h.label, serverId: h.serverId, runningCount: h.runningCount })),
    idleTargets: [], lowLoadTargets: [], canAcceptTargets: [], hasSlack: false, loadGap: 0,
    controllerRunningSignature: "", controllerSignatures: signatures, imbalanced: false, imbalanceKind: null, warnings: [],
    recommendedOrder: admitted, dispatchOrder: admitted, elasticSummary: "[弹性调度] unit",
    elasticSchedule: { now: BASE, taskWeight: "heavy", requireLocal: false, hosts: evaluations, recommendedOrder: admitted, order: admitted, recommended: admitted, recommendedServerIds: admitted.map((h) => h.serverId), reasonCodes: {}, summary: "[弹性调度] unit" },
  };
}

function createHarness(options = {}) {
  const clock = createClock(BASE);
  const sends = [];
  const attempts = [];
  const withdrawals = [];
  const metadataWrites = [];
  const logs = { log: [], logError: [] };
  const settingsRef = { value: options.settings === undefined ? settings() : options.settings };
  let snapshot = options.snapshot ?? makeSnapshot([hostEvaluation("srv-home", "家-pc")]);
  let sendFailures = options.sendFailures ?? 0;
  let reminder = null;
  let paseo = null;
  const meta = { [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: projection(), "keep.me": { value: 1 } };
  const handle = {
    id: "ctrl-1",
    status: "idle",
    metadata: meta,
    refresh: async () => ({ agent: { id: "ctrl-1", status: "idle", metadata: meta, labels: {}, nextTurnPending: false, activeTurn: null, pendingPermissions: [], archivedAt: null } }),
    setMetadata: async (patch) => {
      metadataWrites.push(structuredClone(patch));
      for (const [key, value] of Object.entries(patch)) { if (value === null) delete meta[key]; else meta[key] = structuredClone(value); }
      return meta;
    },
    send: async (text, sendOptions) => {
      attempts.push({ text, sendOptions });
      if (sendFailures > 0) {
        sendFailures -= 1;
        throw new Error("send failed at C:\\Users\\alice\\private\\pipe token=abc123456");
      }
      sends.push({ text, sendOptions });
      if (options.onSend) await options.onSend({ reminder, paseo, text, sendOptions, count: sends.length });
    },
    queue: {
      withdraw: async (messageId) => {
        withdrawals.push(messageId);
        if (options.withdrawImpl) return options.withdrawImpl(messageId, { reminder, paseo, count: withdrawals.length });
        return { withdrawn: true };
      },
    },
  };
  paseo = { agents: { ref: (agentId) => (agentId === "ctrl-1" ? handle : undefined) } };
  reminder = createHostLoadReminder({
    service: { getSnapshot: async () => snapshot },
    getSettings: () => settingsRef.value,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: (line) => logs.log.push(line),
    logError: (line) => logs.logError.push(line),
    requirementLeaseInstanceId: "cho-unit",
  });
  return {
    clock, sends, attempts, withdrawals, metadataWrites, logs, reminder, paseo, handle, settingsRef, meta,
    setSnapshot(next) { snapshot = next; },
    async settle(rounds = 4) { for (let i = 0; i < rounds; i++) { await flush(20); clock.advance(0); await flush(20); } },
    async register() { reminder.onVerified("ctrl-1", paseo); await this.settle(); },
  };
}

test("R124 reminder: old runningCount skew alone never wakes; a real admitted target + valid dispatchable projection wakes exactly once with a short queue message", async () => {
  // Huge legacy skew, but the engine says every host is rejected (full / only observation): silent.
  const rejected = createHarness({ snapshot: makeSnapshot([hostEvaluation("srv-laptop", "公司-笔记本", { runningCount: 0, elasticState: "full", admitted: false, reason: "饱和中(CPU 93%)" }), hostEvaluation("srv-home", "家-pc", { runningCount: 3, admitted: false, reason: "饱和中(CPU 80%)" })]) });
  await rejected.register();
  assert.equal(rejected.sends.length, 0, "no admitted target: old count gap is ignored");
  rejected.reminder.dispose();

  const h = createHarness();
  try {
    await h.register();
    assert.equal(h.sends.length, 1);
    assert.equal(h.sends[0].sendOptions.activeTurnBehavior, "queue");
    assert.equal(typeof h.sends[0].sendOptions.messageId, "string");
    assert.ok(h.sends[0].text.length <= 400);
    assert.match(h.sends[0].text, /推荐立即派给：家-pc\(可承接\(/);
    // SW lease written before/with wake, only exclusive top-level key.
    const leasePatch = h.metadataWrites.find((patch) => Object.prototype.hasOwnProperty.call(patch, "cross-host-orchestrator-requirement-wake-lease"));
    assert.ok(leasePatch);
    assert.deepEqual(Object.keys(leasePatch), ["cross-host-orchestrator-requirement-wake-lease"]);
    assert.deepEqual(h.meta["keep.me"], { value: 1 });
    // One-step lease keeps the single controller from being spammed on duplicate events.
    h.reminder.onVerified("ctrl-1", h.paseo);
    await h.settle();
    assert.equal(h.sends.length, 1);
  } finally { h.reminder.dispose(); }
});

test("R124 reminder: a canceled or failed turn never wakes by itself, and a worker never verified is never messaged", async () => {
  const h = createHarness();
  try {
    h.reminder.onTurnStarted("ctrl-1", h.paseo);
    h.reminder.onVerified("ctrl-1", h.paseo);
    await h.settle();
    assert.equal(h.sends.length, 0, "running controller is never interrupted by a wake; first evaluation happens while running");
    h.handle.status = "idle";
    h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "canceled", held: false });
    await h.settle();
    assert.equal(h.sends.length, 0, "canceled turn never wakes");
    h.reminder.onTurnStarted("ctrl-1", h.paseo);
    h.handle.status = "idle";
    h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "failed", held: false });
    await h.settle();
    assert.equal(h.sends.length, 0, "failed turn never wakes");
    // An unverified worker completing a normal turn is ignored.
    const workerPaseo = { agents: { ref: () => ({ ...h.handle, id: "worker-1" }) } };
    h.reminder.onTurnStarted("worker-1", workerPaseo);
    h.reminder.onTurnEnded("worker-1", workerPaseo, { outcomeKind: "completed", held: false });
    await h.settle();
    assert.equal(h.sends.length, 0);
  } finally { h.reminder.dispose(); }
});

test("R124 reminder: default sender withdraws with the captured handle when a native turn races the send, and never logs it as sent", async () => {
  let fired = false;
  const h = createHarness({
    onSend: ({ reminder, paseo }) => {
      if (!fired) { fired = true; reminder.onTurnStarted("ctrl-1", paseo); }
    },
  });
  try {
    await h.register();
    assert.equal(h.attempts.length, 1);
    assert.equal(h.withdrawals.length, 1);
    assert.equal(h.withdrawals[0], h.attempts[0].sendOptions.messageId);
    assert.equal(h.logs.log.some((line) => line.includes("withdrawn")), true);
    assert.equal(h.logs.log.some((line) => line.includes(" sent ")), false);
    assert.deepEqual(h.logs.logError, []);
  } finally { h.reminder.dispose(); }
});

test("R124 reminder: already_dispatched (already_dispatching / not_found) is accepted as delivered, binds the reminder-woken turn, and empty end consumes one bounded idle spin", async () => {
  for (const reason of ["already_dispatching", "not_found"]) {
    const h = createHarness({
      onSend: ({ reminder, paseo }) => reminder.onTurnStarted("ctrl-1", paseo),
      withdrawImpl: async () => ({ withdrawn: false, reason }),
    });
    try {
      await h.register();
      assert.equal(h.sends.length, 1);
      assert.equal(h.withdrawals.length, 1);
      assert.equal(h.logs.log.some((line) => line.includes(" via=already_dispatched")), true, reason);
      assert.deepEqual(h.logs.logError, []);
      // End the woken turn empty: same own signature -> recorded as one idle spin and lease released early.
      h.handle.status = "idle";
      h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
      await h.settle();
      const diagnostics = h.reminder.getDiagnostics();
      assert.equal(diagnostics.lease, null, "empty reminder-woken turn releases early");
      assert.equal(diagnostics.idle["ctrl-1"]?.count, 1, "idle spin is recorded for bounded backoff");
      assert.ok(h.logs.log.some((line) => line.includes("idle-spin")));
    } finally { h.reminder.dispose(); }
  }
});

test("R124 reminder: withdraw_failed during untrack / dispose / settings-off still emits exactly one sanitized warn per failure", async () => {
  for (const trigger of ["untrack", "dispose", "settings"]) {
    const h2 = createHarness({
      onSend: ({ reminder, paseo }) => {
        reminder.onTurnStarted("ctrl-1", paseo);
        if (trigger === "untrack") reminder.untrack("ctrl-1");
        else if (trigger === "dispose") reminder.dispose();
        else { h2.settingsRef.value = settings({ enabled: false }); reminder.settingsChanged(); }
      },
      withdrawImpl: async () => ({ withdrawn: false, reason: "already_dispatching at C:\\Users\\alice\\private\\token.txt alice@example.com" }),
    });
    try {
      await h2.register();
      assert.equal(h2.withdrawals.length, 1, trigger);
      assert.equal(h2.logs.log.some((line) => line.includes(" sent ")), false, trigger);
      assert.equal(h2.logs.logError.length, 1, `${trigger}: exactly one warn`);
      assert.match(h2.logs.logError[0], /withdraw failed/);
      assert.doesNotMatch(h2.logs.logError[0], /alice|private|token\.txt|example\.com/, `${trigger}: sanitized`);
    } finally { h2.reminder.dispose(); }
  }
});

test("R124 reminder: withdraw uncertainty/throw is bounded, sanitized and conservatively never double-wakes", async () => {
  for (const mode of ["false", "throw"]) {
    const h = createHarness({
      onSend: ({ reminder, paseo }) => reminder.onTurnStarted("ctrl-1", paseo),
      withdrawImpl: mode === "false"
        ? async () => ({ withdrawn: false, reason: "unknown_internal_reason C:\\Users\\alice\\secret" })
        : async () => { throw new Error("withdraw pipe failed at C:\\Users\\bob\\secret\\pipe.txt bob@example.com"); },
    });
    try {
      await h.register();
      assert.equal(h.withdrawals.length, 1, mode);
      assert.equal(h.logs.logError.length, 1, mode);
      assert.match(h.logs.logError[0], /withdraw failed/, mode);
      assert.doesNotMatch(h.logs.logError[0], /alice|bob|secret|pipe\.txt|example\.com/, mode);
      assert.equal(h.logs.log.some((line) => line.includes(" sent ")), false, mode);
      assert.notEqual(h.reminder.getDiagnostics().lease, null, `${mode}: uncertain delivery conservatively holds the single-step lease`);
      assert.equal(h.sends.length, 1);
    } finally { h.reminder.dispose(); }
  }
});

test("R124 reminder: send failure is bounded, sanitized and never storms; settings no longer applicable cancel timers and release leases", async () => {
  const h = createHarness({ sendFailures: 1 });
  try {
    await h.register();
    assert.equal(h.attempts.length, 1);
    assert.equal(h.sends.length, 0);
    assert.equal(h.logs.logError.length, 1);
    assert.doesNotMatch(h.logs.logError[0], /alice|private|abc123456/);
    assert.match(h.logs.logError[0], /send failed/);
    await h.settle(4);
    assert.equal(h.attempts.length, 1, "failure backoff prevents immediate hot retry");
    // Retry only after the bounded failure backoff, then succeeds once.
    h.clock.advance(5_000);
    await h.settle(4);
    assert.equal(h.attempts.length, 2);
    assert.equal(h.sends.length, 1);
    // Disabling settings clears timers and actively removes the SW lease key.
    h.settingsRef.value = settings({ enabled: false });
    h.reminder.settingsChanged();
    await h.settle(3);
    assert.equal(h.clock.pending(), 0);
    assert.equal(Object.prototype.hasOwnProperty.call(h.meta, "cross-host-orchestrator-requirement-wake-lease"), false);
    assert.deepEqual(h.meta["keep.me"], { value: 1 });
    const writes = h.metadataWrites.length;
    h.clock.advance(1_000_000);
    await h.settle(2);
    assert.equal(h.metadataWrites.length, writes, "disabled reminder never writes again");
    assert.equal(h.sends.length, 1);
  } finally { h.reminder.dispose(); }
});
