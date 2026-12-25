import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostLoadReminder } from "../server/host-load-reminder.ts";
import { buildLoadFingerprint } from "../server/host-load.ts";

const flush = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};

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

function target(label, serverId) {
  return { label, serverId, os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" };
}

function settings(overrides = {}) {
  return {
    enabled: true,
    targetHosts: [target("公司-笔记本", "srv-laptop"), target("家-pc", "srv-home"), target("公司-pc", "srv-company")],
    pathMappings: [],
    notificationDeliveryEnabled: true,
    notificationForceWaitSeconds: 120,
    ...overrides,
  };
}

function hostEntry(label, serverId, running, controllerRunning = running) {
  return {
    label,
    serverId,
    online: true,
    reachable: true,
    status: "ok",
    runningCount: running,
    idleCount: 0,
    totalRunningCount: running,
    controllerRunningCount: controllerRunning,
  };
}

/** Builds a snapshot shaped exactly like the host-load service output. */
function snapshot(counts, controllerCounts = counts) {
  const hosts = [
    hostEntry("公司-笔记本", "srv-laptop", counts["srv-laptop"] ?? 0, controllerCounts["srv-laptop"] ?? 0),
    hostEntry("家-pc", "srv-home", counts["srv-home"] ?? 0, controllerCounts["srv-home"] ?? 0),
    hostEntry("公司-pc", "srv-company", counts["srv-company"] ?? 0, controllerCounts["srv-company"] ?? 0),
  ].sort((a, b) => a.runningCount - b.runningCount || a.label.localeCompare(b.label));
  const reachable = hosts.filter((h) => h.status === "ok");
  const values = reachable.map((h) => h.runningCount);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const toTarget = (h) => ({ label: h.label, serverId: h.serverId, runningCount: h.runningCount });
  const slack = reachable.length >= 2 && max > min;
  const threshold = slack ? Math.min(max - 1, min + 1) : -1;
  const recommendedTargets = reachable.filter((h) => h.runningCount === min).map(toTarget);
  const idleTargets = reachable.filter((h) => h.runningCount === 0).map(toTarget);
  const lowLoadTargets = threshold >= 0 ? reachable.filter((h) => h.runningCount <= threshold).map(toTarget) : [];
  const canAcceptTargets = reachable.filter((h) => h.runningCount === 0 || (threshold >= 0 && h.runningCount <= threshold)).map(toTarget);
  const idleVsBusy = reachable.some((h) => h.runningCount === 0) && reachable.some((h) => h.runningCount >= 2);
  const imbalanced = reachable.length >= 2 && max >= 2 && max - min >= 2;
  const snap = {
    generatedAt: "2026-12-26T00:00:00.000Z",
    source: "live",
    onlineRegisteredCount: hosts.length,
    reachableRegisteredCount: reachable.length,
    hosts,
    recommendedTargets,
    idleTargets,
    lowLoadTargets,
    canAcceptTargets,
    hasSlack: slack,
    loadGap: reachable.length >= 2 ? max - min : 0,
    imbalanced,
    imbalanceKind: idleVsBusy ? "idle_vs_busy" : imbalanced ? "load_spread" : null,
    warnings: [],
  };
  return snap;
}

const IMBALANCED = snapshot({ "srv-laptop": 0, "srv-home": 2, "srv-company": 3 });
const ALL_IDLE = snapshot({ "srv-laptop": 0, "srv-home": 0, "srv-company": 0 });
const BALANCED = snapshot({ "srv-laptop": 2, "srv-home": 2, "srv-company": 2 });
const LOW_LOAD = snapshot({ "srv-laptop": 1, "srv-home": 3, "srv-company": 3 });
const ZERO_VS_ONE = snapshot({ "srv-laptop": 0, "srv-home": 1, "srv-company": 1 });

function setup(options = {}) {
  const clock = createClock();
  const calls = [];
  const snapshotCalls = [];
  let currentSnapshot = options.snapshot ?? IMBALANCED;
  let currentSettings = options.settings === undefined ? settings() : options.settings;
  let failNext = options.failNext ?? 0;
  const logs = { log: [], logError: [] };
  const service = {
    getSnapshot: async (paseo, opts) => {
      snapshotCalls.push({ paseo, opts });
      if (options.deferred) return options.deferred.promise;
      return typeof currentSnapshot === "function" ? currentSnapshot() : currentSnapshot;
    },
  };
  const reminder = createHostLoadReminder({
    service,
    getSettings: () => currentSettings,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    cooldownMs: 60_000,
    maxPerSession: 3,
    fingerprintTtlMs: 600_000,
    log: (line) => logs.log.push(line),
    logError: (line) => logs.logError.push(line),
    sendReminder:
      options.sendReminder ??
      (async (paseo, agentId, text, context) => {
        calls.push({ paseo, agentId, text, context });
        if (failNext > 0) {
          failNext -= 1;
          throw new Error("send failed at C:\\Users\\alice\\private\\pipe token=abc123456");
        }
      }),
  });
  const paseo = { agents: { ref: () => ({ send: async () => {} }) } };
  return {
    clock,
    calls,
    snapshotCalls,
    logs,
    service,
    reminder,
    paseo,
    setSnapshot: (value) => {
      currentSnapshot = value;
    },
    setSettings: (value) => {
      currentSettings = value;
    },
    setFailNext: (n) => {
      failNext = n;
    },
  };
}

/** Drives one verified completed controller turn and lets the debounced evaluation settle. */
async function completeTurn(h, agentId = "ctrl-1") {
  h.reminder.onTurnStarted(agentId, h.paseo);
  h.reminder.onVerified(agentId, h.paseo);
  h.reminder.onTurnEnded(agentId, h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush();
}

test("R115 reminder: all hosts idle (task finished / waiting for user) never wakes the controller", async () => {
  const h = setup({ snapshot: ALL_IDLE });
  await completeTurn(h);
  assert.equal(h.calls.length, 0);
  assert.equal(h.clock.pending(), 0, "no retry timer is armed when nothing is imbalanced");
  h.clock.advance(600_000);
  await flush();
  assert.equal(h.calls.length, 0);
});

test("R115 reminder: evenly loaded hosts (no relative slack) never trigger a reminder", async () => {
  const h = setup({ snapshot: BALANCED });
  await completeTurn(h);
  assert.equal(h.calls.length, 0);
});

test("R115 reminder: low-load hosts below the busiest host are reminded even with no idle host or hard imbalance", async () => {
  // [1,3,3]: no idle host, no old narrow "0-vs-2+" trigger; the 1-running host is still a low-load
  // taker for waiting work and must be promoted immediately.
  const h = setup({ snapshot: LOW_LOAD });
  assert.equal(LOW_LOAD.idleTargets.length, 0);
  assert.equal(LOW_LOAD.imbalanceKind, "load_spread");
  assert.equal(LOW_LOAD.hasSlack, true);
  await completeTurn(h);
  assert.equal(h.calls.length, 1);
  const text = h.calls[0].text;
  assert.match(text, /^\[跨主机实时负载\]/);
  assert.match(text, /公司-笔记本: 1在跑/);
  assert.match(text, /家-pc: 3在跑/);
  assert.match(text, /公司-pc: 3在跑/);
  assert.match(text, /【可承接主机提醒】/);
  assert.match(text, /推荐立即派给：公司-笔记本\(1在跑\)/);
  assert.match(text, /低负载可承接：公司-笔记本\(1在跑\)/);
  assert.match(text, /立即派出/);
  assert.match(text, /任务空等/);
  assert.match(text, /主机空转/);
  assert.doesNotMatch(text, /公司-笔记本\(1在跑，空闲\)/, "one running task is low-load, never called idle");
  assert.ok(text.length <= 280, `low-load reminder stays very short: ${text.length}`);
});

test("R115 reminder: low-load slack of a single task (1 vs 2) and an idle host below one task (0 vs 1) both remind", async () => {
  // [1,2,2] - only one task lower than the busiest; still a low-load taker (old rules never fired).
  const slight = setup({ snapshot: snapshot({ "srv-laptop": 1, "srv-home": 2, "srv-company": 2 }) });
  await completeTurn(slight);
  assert.equal(slight.calls.length, 1);
  assert.match(slight.calls[0].text, /推荐立即派给：公司-笔记本\(1在跑\)/);
  assert.doesNotMatch(slight.calls[0].text, /\(空闲\)/);
  // [0,1,1] contains an idle host while one task runs elsewhere: idle capacity must not sit empty.
  const idle = setup({ snapshot: ZERO_VS_ONE });
  assert.equal(ZERO_VS_ONE.imbalanceKind, null, "old hard-imbalance flag stays false for 0-vs-1");
  assert.equal(ZERO_VS_ONE.hasSlack, true);
  await completeTurn(idle);
  assert.equal(idle.calls.length, 1);
  assert.match(idle.calls[0].text, /公司-笔记本: 0在跑\(空闲\)/);
  assert.match(idle.calls[0].text, /家-pc: 1在跑/);
  assert.match(idle.calls[0].text, /推荐立即派给：公司-笔记本\(0在跑，空闲\)/);
  assert.match(idle.calls[0].text, /立即派出/);
});

test("R115 reminder: at most one reminder per turn (duplicate turn-end signals are ignored)", async () => {
  const h = setup();
  await completeTurn(h);
  assert.equal(h.calls.length, 1);
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.snapshotCalls.length, 1, "no extra evaluation for duplicate turn-end signals");
});

test("R115 reminder: idle-vs-busy skew while the controller still owns running children wakes once with a short line", async () => {
  const h = setup();
  await completeTurn(h);
  assert.equal(h.calls.length, 1);
  const call = h.calls[0];
  assert.equal(call.agentId, "ctrl-1");
  assert.ok(call.context.maxChars <= 400, "reminder advertises the short budget");
  assert.match(call.text, /^\[跨主机实时负载\]/);
  assert.match(call.text, /公司-笔记本: 0在跑\(空闲\)/);
  assert.match(call.text, /家-pc: 2在跑/);
  assert.match(call.text, /公司-pc: 3在跑/);
  assert.match(call.text, /【可承接主机提醒】空闲\/低负载主机可直接承接任务/);
  assert.match(call.text, /推荐立即派给：公司-笔记本\(0在跑，空闲\)/);
  assert.match(call.text, /立即派出/);
  assert.ok(call.text.length <= 280, `reminder is very short: ${call.text.length}`);
  assert.equal(h.snapshotCalls.length, 1);
  assert.deepEqual(h.snapshotCalls[0].opts, { controllerAgentId: "ctrl-1", fresh: true });
});

test("R115 reminder: imbalance caused only by other controllers' sessions is not this controller's reminder", async () => {
  const foreign = snapshot({ "srv-laptop": 0, "srv-home": 2, "srv-company": 3 }, { "srv-laptop": 0, "srv-home": 0, "srv-company": 0 });
  const h = setup({ snapshot: foreign });
  await completeTurn(h);
  assert.equal(h.calls.length, 0, "no active sub-sessions dispatched by this controller");
});

test("R115 reminder: a still-running controller turn is never interrupted or messaged", async () => {
  const h = setup();
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  h.reminder.onVerified("ctrl-1", h.paseo);
  await flush();
  h.clock.advance(120_000);
  await flush();
  assert.equal(h.calls.length, 0, "evaluation only happens after the controller becomes idle");
  assert.equal(h.snapshotCalls.length, 0);
});

test("R115 reminder: manual stop (canceled turn or held queue) never wakes", async () => {
  const canceled = setup();
  canceled.reminder.onTurnStarted("ctrl-1", canceled.paseo);
  canceled.reminder.onVerified("ctrl-1", canceled.paseo);
  canceled.reminder.onTurnEnded("ctrl-1", canceled.paseo, { outcomeKind: "canceled", held: false });
  await flush();
  canceled.clock.advance(120_000);
  await flush();
  assert.equal(canceled.calls.length, 0);
  assert.equal(canceled.snapshotCalls.length, 0);

  const held = setup();
  held.reminder.onTurnStarted("ctrl-1", held.paseo);
  held.reminder.onVerified("ctrl-1", held.paseo);
  held.reminder.onTurnEnded("ctrl-1", held.paseo, { outcomeKind: "completed", held: true });
  await flush();
  held.clock.advance(120_000);
  await flush();
  assert.equal(held.calls.length, 0);
  assert.equal(held.snapshotCalls.length, 0);
});

test("R115 reminder: failed turns never wake the controller", async () => {
  const h = setup();
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  h.reminder.onVerified("ctrl-1", h.paseo);
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "failed", held: false });
  await flush();
  h.clock.advance(120_000);
  await flush();
  assert.equal(h.calls.length, 0);
});

test("R115 reminder: worker/sub-sessions are untracked and never reminded", async () => {
  const h = setup();
  h.reminder.onTurnStarted("worker-1", h.paseo);
  // never verified: untracked worker
  h.reminder.onTurnEnded("worker-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush();
  assert.equal(h.calls.length, 0);
  // Even a verified controller stops the moment untrack/dispose runs.
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  h.reminder.onVerified("ctrl-1", h.paseo);
  h.reminder.untrack("ctrl-1");
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(120_000);
  await flush();
  assert.equal(h.calls.length, 0);
});

test("R115 reminder: same fact fingerprint is deduplicated until it changes or its TTL expires", async () => {
  const h = setup();
  await completeTurn(h);
  assert.equal(h.calls.length, 1);
  const firstFingerprint = buildLoadFingerprint(IMBALANCED);

  // Cooldown expires while the controller is idle: the retained timer re-evaluates the same fact.
  h.clock.advance(60_000);
  await flush();
  assert.equal(h.snapshotCalls.length, 2, "cooldown retry re-checks the live snapshot after cooldown");
  assert.equal(h.calls.length, 1, "identical fingerprint must not send twice");
  assert.equal(h.clock.pending(), 0, "deduplicated fact stops scheduling further retries");

  // A new turn ends with changed counts -> new fingerprint, cooldown already elapsed -> one new reminder.
  h.setSnapshot(snapshot({ "srv-laptop": 0, "srv-home": 2, "srv-company": 4 }));
  await completeTurn(h);
  assert.equal(h.calls.length, 2);
  assert.ok(h.calls[1].text.includes("公司-pc: 4在跑"));
  assert.notEqual(buildLoadFingerprint(snapshot({ "srv-laptop": 0, "srv-home": 2, "srv-company": 4 })), firstFingerprint);
});

test("R115 reminder: cooldown postpones a different fact until it expires, then sends if still imbalanced", async () => {
  const h = setup();
  await completeTurn(h);
  assert.equal(h.calls.length, 1);
  h.clock.advance(1000);
  h.setSnapshot(snapshot({ "srv-laptop": 0, "srv-home": 3, "srv-company": 4 }));
  await completeTurn(h);
  assert.equal(h.calls.length, 1, "within cooldown: no second send");
  assert.equal(h.clock.pending(), 1, "a single cooldown retry timer is armed");
  h.clock.advance(59_000);
  await flush();
  assert.equal(h.calls.length, 2, "after cooldown, the still-imbalanced live fact is delivered");
  assert.ok(h.calls[1].text.includes("家-pc: 3在跑"));
});

test("R115 reminder: max per session caps total reminders even when facts keep changing", async () => {
  const clock = createClock();
  const calls = [];
  const service = { getSnapshot: async () => snapshot({ "srv-laptop": 0, "srv-home": 2 + calls.length, "srv-company": 5 }) };
  const reminder = createHostLoadReminder({
    service,
    getSettings: () => settings(),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    cooldownMs: 10_000,
    maxPerSession: 2,
    fingerprintTtlMs: 0,
    sendReminder: async (_paseo, agentId, text) => {
      calls.push({ agentId, text });
    },
  });
  const paseo = {};
  const turnNoWait = async () => {
    reminder.onTurnStarted("ctrl-1", paseo);
    reminder.onVerified("ctrl-1", paseo);
    reminder.onTurnEnded("ctrl-1", paseo, { outcomeKind: "completed", held: false });
    await flush();
    clock.advance(0);
    await flush();
  };
  await turnNoWait();
  assert.equal(calls.length, 1);
  // A second completed turn inside the cooldown only arms the single cooldown retry.
  await turnNoWait();
  assert.equal(calls.length, 1);
  clock.advance(10_000);
  await flush();
  assert.equal(calls.length, 2);
  // Cap reached: further turns / cooldown timers never send again even with fresh facts.
  await turnNoWait();
  clock.advance(10_000);
  await flush();
  await turnNoWait();
  clock.advance(20_000);
  await flush();
  assert.equal(calls.length, 2, "cap reached: no more wakes even with fresh facts and elapsed cooldown");
  assert.equal(clock.pending(), 0);
  reminder.dispose();
});

test("R115 reminder: a reminder-send failure is bounded, sanitized and never storms", async () => {
  const h = setup({ failNext: 1 });
  await completeTurn(h);
  assert.equal(h.calls.length, 1, "one attempt");
  assert.equal(h.logs.logError.length, 1);
  assert.doesNotMatch(h.logs.logError[0], /alice|private|abc123456/);
  assert.match(h.logs.logError[0], /send failed|失败/);
  // No immediate retry loop; cooldown applies after the failed attempt.
  await completeTurn(h);
  assert.equal(h.calls.length, 1, "failure armed the cooldown instead of retrying immediately");
  h.clock.advance(60_000);
  await flush();
  assert.equal(h.calls.length, 2, "one retry after cooldown at most");
  assert.ok(h.clock.pending() <= 1, "the successful retry only arms the normal deduped cooldown check");
});

test("R115 reminder: a native wake arriving during the live scan aborts the idle reminder", async () => {
  let resolveScan;
  const deferred = { promise: new Promise((resolve) => { resolveScan = resolve; }) };
  const h = setup({ deferred });
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  h.reminder.onVerified("ctrl-1", h.paseo);
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush();
  assert.equal(h.snapshotCalls.length, 1, "scan is in flight");
  // Native child-completion notification (or the user) starts a new turn before the scan lands.
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  resolveScan(IMBALANCED);
  await flush();
  assert.equal(h.calls.length, 0, "never enqueue a reminder behind a turn that is already running");
});

test("R115 reminder: not-ready settings, disabled plugin or fewer than two targets do nothing", async () => {
  for (const value of [null, settings({ enabled: false }), settings({ targetHosts: [target("公司-笔记本", "srv-laptop")] }), settings({ targetHosts: [] })]) {
    const h = setup({ settings: value });
    await completeTurn(h);
    assert.equal(h.calls.length, 0, `settings=${JSON.stringify(value)?.slice(0, 80)}`);
    assert.equal(h.snapshotCalls.length, 0, "no host scan when the feature is not applicable");
  }
});

test("R115 reminder: untrack and dispose cancel pending cooldown timers", async () => {
  const h = setup();
  await completeTurn(h);
  assert.equal(h.calls.length, 1);
  h.clock.advance(1000);
  h.setSnapshot(snapshot({ "srv-laptop": 0, "srv-home": 3, "srv-company": 4 }));
  await completeTurn(h);
  assert.equal(h.clock.pending(), 1);
  h.reminder.untrack("ctrl-1");
  assert.equal(h.clock.pending(), 0);
  h.clock.advance(120_000);
  await flush();
  assert.equal(h.calls.length, 1);

  await completeTurn(h);
  assert.equal(h.calls.length, 2);
  h.clock.advance(1000);
  h.setSnapshot(snapshot({ "srv-laptop": 0, "srv-home": 4, "srv-company": 5 }));
  await completeTurn(h);
  assert.equal(h.clock.pending(), 1);
  h.reminder.dispose();
  assert.equal(h.clock.pending(), 0);
  h.clock.advance(120_000);
  await flush();
  assert.equal(h.calls.length, 2);
});

test("R115 reminder: default delivery uses non-interrupting queue behavior and withdraws if a native turn raced in", async () => {
  const clock = createClock();
  const sends = [];
  const withdrawals = [];
  let triggerRunningDuringSend = null;
  const handle = {
    send: async (text, options) => {
      sends.push({ text, options });
      if (triggerRunningDuringSend) {
        const fire = triggerRunningDuringSend;
        triggerRunningDuringSend = null;
        fire();
      }
    },
    queue: {
      withdraw: async (messageId) => {
        withdrawals.push(messageId);
        return { withdrawn: true };
      },
    },
  };
  const paseo = { agents: { ref: (agentId) => ({ ...handle, id: agentId }) } };
  let reminder;
  reminder = createHostLoadReminder({
    service: { getSnapshot: async () => IMBALANCED },
    getSettings: () => settings(),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    cooldownMs: 60_000,
    maxPerSession: 3,
    fingerprintTtlMs: 600_000,
  });
  reminder.onTurnStarted("ctrl-1", paseo);
  reminder.onVerified("ctrl-1", paseo);
  // Simulate a native child-completion wake landing while the reminder send is in flight: the
  // reminder is then queued behind that running turn and must be withdrawn instead of waiting
  // for its end (which would cause a second, stale wake).
  triggerRunningDuringSend = () => reminder.onTurnStarted("ctrl-1", paseo);
  reminder.onTurnEnded("ctrl-1", paseo, { outcomeKind: "completed", held: false });
  await flush();
  clock.advance(0);
  await flush();
  assert.equal(sends.length, 1);
  assert.equal(sends[0].options.activeTurnBehavior, "queue", "queue is the only non-replacing, non-interrupting public behavior");
  assert.equal(typeof sends[0].options.messageId, "string");
  assert.ok(sends[0].options.messageId.length > 0);
  assert.notEqual(sends[0].options.activeTurnBehavior, "steer");
  assert.notEqual(sends[0].options.activeTurnBehavior, "interrupt");
  assert.deepEqual(withdrawals, [sends[0].options.messageId], "the still-queued reminder was withdrawn after the native wake landed");
  // The running turn continues; no further reminder is sent into it or scheduled from the aborted idle check.
  clock.advance(120_000);
  await flush();
  assert.equal(sends.length, 1);
  reminder.dispose();
});
