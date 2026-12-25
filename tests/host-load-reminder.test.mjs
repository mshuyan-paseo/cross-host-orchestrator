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
    truncated: false,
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
  const idleTargets = reachable.filter((h) => h.runningCount === 0).map(toTarget);
  const lowLoadTargets = threshold >= 0 ? reachable.filter((h) => h.runningCount <= threshold).map(toTarget) : [];
  // R123 r2 M-01 shape: the pure elastic engine is the only dispatch authority. Synthetic reminder
  // snapshots model low-load hosts as admitted/open; legacy recommendation fields mirror that order.
  const recommendedOrder = lowLoadTargets.map((t, index) => ({
    ...t,
    online: true,
    reachable: true,
    truncated: false,
    elasticState: "open",
    telemetryStatus: "valid",
    admitted: true,
    eligible: true,
    capacityAdmitted: true,
    rank: index + 1,
    taskWeight: "heavy",
    reason: "可承接(净余6.4核/24.0GB)",
  }));
  const recommendedTargets = lowLoadTargets;
  const canAcceptTargets = lowLoadTargets.map((target) => ({ ...target }));
  const admittedCounts = recommendedOrder.map((h) => h.runningCount);
  const admittedSlack = admittedCounts.length >= 2 && Math.max(...admittedCounts) > Math.min(...admittedCounts);
  const idleVsBusy = admittedCounts.some((c) => c === 0) && admittedCounts.some((c) => c >= 2);
  const imbalanced = admittedCounts.length >= 2 && (idleVsBusy || Math.max(...admittedCounts) - Math.min(...admittedCounts) >= 2);
  const controllerRunningSignature = reachable
    .filter((h) => h.controllerRunningCount > 0)
    .map((h) => `${h.serverId}:own${h.controllerRunningCount}`)
    .sort()
    .join("|");
  const snap = {
    generatedAt: "2026-12-26T00:00:00.000Z",
    source: "live",
    onlineRegisteredCount: hosts.length,
    reachableRegisteredCount: reachable.length,
    completeRegisteredCount: reachable.length,
    hosts,
    recommendedTargets,
    idleTargets,
    lowLoadTargets,
    canAcceptTargets,
    hasSlack: admittedSlack,
    loadGap: admittedCounts.length >= 2 ? Math.max(...admittedCounts) - Math.min(...admittedCounts) : 0,
    controllerRunningSignature,
    imbalanced,
    imbalanceKind: idleVsBusy ? "idle_vs_busy" : imbalanced ? "load_spread" : null,
    recommendedOrder,
    dispatchOrder: recommendedOrder,
    warnings: [],
  };
  snap.elasticSummary = `[弹性调度] 任务重量:heavy；推荐:${recommendedOrder.map((h, i) => `${i + 1}.${h.label}(${h.reason})`).join(" → ") || "无"}；各机:${hosts.map((h) => `${h.label}:${lowLoadTargets.some((t) => t.serverId === h.serverId) ? "可承接" : "饱和中"}`).join("；")}`;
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
  let deferredConsumed = false;
  const logs = { log: [], logError: [] };
  const service = {
    getSnapshot: async (paseo, opts) => {
      snapshotCalls.push({ paseo, opts });
      if (options.deferred && !deferredConsumed) {
        deferredConsumed = true;
        return options.deferred.promise;
      }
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
        return { outcome: "sent" };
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
  // R123 r2 M-01: compatibility fields derive only from the admitted set (here just the one
  // low-load host), while the reminder's anti-wake eligibility still sees observed relative slack.
  assert.equal(LOW_LOAD.imbalanceKind, null);
  assert.equal(LOW_LOAD.hasSlack, false);
  await completeTurn(h);
  assert.equal(h.calls.length, 1);
  const text = h.calls[0].text;
  assert.match(text, /^\[跨主机实时负载\]/);
  assert.match(text, /公司-笔记本: 1在跑/);
  assert.match(text, /家-pc: 3在跑/);
  assert.match(text, /公司-pc: 3在跑/);
  assert.match(text, /【弹性调度推荐】/);
  assert.match(text, /推荐立即派给：公司-笔记本\(可承接\(/);
  assert.doesNotMatch(text, /低负载可承接：/);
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
  assert.match(slight.calls[0].text, /推荐立即派给：公司-笔记本\(可承接\(/);
  assert.doesNotMatch(slight.calls[0].text, /\(空闲\)/);
  // [0,1,1] contains an idle host while one task runs elsewhere: idle capacity must not sit empty.
  const idle = setup({ snapshot: ZERO_VS_ONE });
  assert.equal(ZERO_VS_ONE.imbalanceKind, null, "old hard-imbalance flag stays false for 0-vs-1");
  assert.equal(ZERO_VS_ONE.hasSlack, false, "only one admitted host, no admitted-vs-admitted slack");
  await completeTurn(idle);
  assert.equal(idle.calls.length, 1);
  assert.match(idle.calls[0].text, /公司-笔记本: 0在跑/);
  assert.match(idle.calls[0].text, /家-pc: 1在跑/);
  assert.match(idle.calls[0].text, /推荐立即派给：公司-笔记本\(可承接\(/);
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
  assert.match(call.text, /公司-笔记本: 0在跑/);
  assert.match(call.text, /家-pc: 2在跑/);
  assert.match(call.text, /公司-pc: 3在跑/);
  assert.match(call.text, /【弹性调度推荐】/);
  assert.match(call.text, /推荐立即派给：公司-笔记本\(可承接\(/);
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
      return { outcome: "sent" };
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

function makeDefaultHandleReminder({ snapshotValue, onSend, withdrawImpl, settingsRef } = {}) {
  const clock = createClock();
  const sends = [];
  const withdrawals = [];
  const logs = { log: [], logError: [] };
  let reminder;
  let sendCount = 0;
  const handle = {
    send: async (text, options) => {
      sendCount += 1;
      sends.push({ text, options, call: sendCount });
      if (onSend) await onSend({ reminder, paseo, call: sendCount, options, text });
    },
    queue: {
      withdraw: async (messageId) => {
        withdrawals.push(messageId);
        if (withdrawImpl) return withdrawImpl(messageId, withdrawals.length);
        return { withdrawn: true };
      },
    },
  };
  const paseo = { agents: { ref: (agentId) => ({ ...handle, id: agentId }) }, id: "paseo-default" };
  const currentSettings = settingsRef ?? { value: settings() };
  reminder = createHostLoadReminder({
    service: { getSnapshot: async () => snapshotValue },
    getSettings: () => currentSettings.value,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    cooldownMs: 60_000,
    maxPerSession: 3,
    fingerprintTtlMs: 600_000,
    withdrawBackoffMs: 1000,
    log: (line) => logs.log.push(line),
    logError: (line) => logs.logError.push(line),
  });
  return { clock, sends, withdrawals, logs, reminder, paseo, currentSettings };
}

test("R115 P6 (M-02): reminder-woken empty turn suppresses repeated wakes while external totals drift [1,3,3]→[1,4,3]→[1,4,5]", async () => {
  const own = { "srv-laptop": 1, "srv-home": 0, "srv-company": 0 };
  const totals = (home, company) => snapshot({ "srv-laptop": 1, "srv-home": home, "srv-company": company }, own);
  const initial = totals(3, 3);
  assert.equal(initial.hasSlack, false, "only the admitted low-load host is in the legacy admitted-set slack calculation");
  assert.equal(initial.controllerRunningSignature, "srv-laptop:own1");
  const h = setup({ snapshot: initial });
  await completeTurn(h);
  assert.equal(h.calls.length, 1, "first real completed turn sends the reminder");
  // The controller is woken by that reminder and ends empty: own running signature is unchanged.
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  assert.equal(h.clock.pending(), 0, "starting the reminder-woken turn cancels the cooldown retry timer");
  h.reminder.onVerified("ctrl-1", h.paseo);
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush();
  assert.equal(h.calls.length, 1, "empty reminder-woken turn does not send again");
  assert.ok(h.logs.log.some((line) => line.includes("suppressed")), "empty-ending suppression was entered");
  assert.equal(h.clock.pending(), 0, "suppressed state arms no further retry timers");
  // External controllers keep changing total counts; own sub-session signature is unchanged.
  h.setSnapshot(totals(4, 3));
  h.clock.advance(600_000);
  await flush();
  assert.equal(h.calls.length, 1, "[1,4,3] external drift must not wake the pure-waiting controller");
  h.setSnapshot(totals(4, 5));
  h.clock.advance(600_000);
  await flush();
  assert.equal(h.calls.length, 1, "[1,4,5] external drift must not wake the pure-waiting controller");
  // A new real (non-reminder) completed controller turn lifts suppression and may remind again.
  await completeTurn(h);
  assert.equal(h.calls.length, 2, "normal user/child-callback turn clears suppression after cooldown/TTL");
  h.reminder.dispose();
});

test("R115 P6 (M-02): own sub-session set change lifts suppression without waiting for a user turn", async () => {
  const own1 = { "srv-laptop": 1, "srv-home": 0, "srv-company": 0 };
  const own2 = { "srv-laptop": 2, "srv-home": 0, "srv-company": 0 };
  const h = setup({ snapshot: snapshot({ "srv-laptop": 1, "srv-home": 3, "srv-company": 3 }, own1) });
  await completeTurn(h);
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  h.reminder.onVerified("ctrl-1", h.paseo);
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush();
  assert.equal(h.calls.length, 1);
  assert.ok(h.logs.log.some((line) => line.includes("suppressed")));
  // A new child was dispatched by this controller (own signature changed) and its next normal turn
  // completes still with relative slack: suppression was already lifted by the normal turn and the
  // changed own signature produces a new fact.
  h.clock.advance(600_000);
  await flush();
  h.setSnapshot(snapshot({ "srv-laptop": 2, "srv-home": 3, "srv-company": 3 }, own2));
  await completeTurn(h);
  assert.equal(h.calls.length, 2);
  assert.match(h.calls[1].text, /srv-laptop|公司-笔记本/);
  h.reminder.dispose();
});

test("R115 P2 (M-03): a newer completed turn arriving while an old evaluation is in flight is re-evaluated, not dropped", async () => {
  let resolveScan;
  const deferred = { promise: new Promise((resolve) => { resolveScan = resolve; }) };
  const h = setup({ deferred });
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  h.reminder.onVerified("ctrl-1", h.paseo);
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush();
  assert.equal(h.snapshotCalls.length, 1, "T1 evaluation is hanging in its fresh scan");
  assert.equal(h.calls.length, 0);
  // T2 is a complete controller turn while T1's scan is still pending.
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  h.reminder.onVerified("ctrl-1", h.paseo);
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush();
  assert.equal(h.snapshotCalls.length, 1, "T2 evaluation request was deferred behind in-flight T1");
  resolveScan(IMBALANCED);
  await flush(30);
  assert.equal(h.snapshotCalls.length, 2, "T1 finishing re-scheduled evaluation with the latest generation");
  assert.equal(h.calls.length, 1, "the newer completed turn's reminder is delivered, never swallowed by T1");
  assert.deepEqual(h.snapshotCalls[1].opts, { controllerAgentId: "ctrl-1", fresh: true });
  h.reminder.dispose();
});

test("R115 P3a (M-04): any turn start during send triggers withdraw with the captured handle and a true withdraw is logged as withdrawn, not sent", async () => {
  const snap = snapshot({ "srv-laptop": 1, "srv-home": 3, "srv-company": 3 }, { "srv-laptop": 1, "srv-home": 0, "srv-company": 0 });
  const h = makeDefaultHandleReminder({
    snapshotValue: snap,
    onSend: ({ reminder, paseo }) => {
      // Native child-completion wake lands while handle.send is in flight.
      reminder.onTurnStarted("ctrl-1", paseo);
    },
  });
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  h.reminder.onVerified("ctrl-1", h.paseo);
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush(20);
  assert.equal(h.sends.length, 1);
  assert.equal(h.withdrawals.length, 1, "withdraw called even though controller is running now");
  assert.equal(h.withdrawals[0], h.sends[0].options.messageId);
  assert.equal(h.sends[0].options.activeTurnBehavior, "queue");
  assert.ok(h.logs.log.some((line) => line.includes("withdrawn")));
  assert.equal(h.logs.log.some((line) => line.includes(" sent ")), false, "must not report sent after successful withdrawal");
  assert.equal(h.logs.logError.length, 0, "successful withdrawal is info/debug, not warn");
  h.reminder.dispose();
});

test("R115 P3a (M-04): untrack, dispose and settings-off during send also trigger withdraw via the captured handle", async () => {
  const snap = snapshot({ "srv-laptop": 1, "srv-home": 3, "srv-company": 3 }, { "srv-laptop": 1, "srv-home": 0, "srv-company": 0 });
  for (const trigger of ["untrack", "dispose", "settings"]) {
    let clockRef;
    const h = makeDefaultHandleReminder({
      snapshotValue: snap,
      onSend: ({ reminder }) => {
        if (trigger === "untrack") reminder.untrack("ctrl-1");
        else if (trigger === "dispose") reminder.dispose();
        else {
          h.currentSettings.value = settings({ enabled: false });
          reminder.settingsChanged();
        }
      },
    });
    clockRef = h.clock;
    h.reminder.onTurnStarted("ctrl-1", h.paseo);
    h.reminder.onVerified("ctrl-1", h.paseo);
    h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
    await flush();
    clockRef.advance(0);
    await flush(20);
    assert.equal(h.sends.length, 1, trigger);
    assert.equal(h.withdrawals.length, 1, `${trigger} during send must call withdraw`);
    assert.equal(h.withdrawals[0], h.sends[0].options.messageId, trigger);
    assert.equal(h.logs.log.some((line) => line.includes(" sent ")), false, trigger);
    if (trigger === "settings") {
      assert.ok(h.logs.log.some((line) => line.includes("withdrawn")), "settings-off withdrawal reports withdrawn");
      assert.equal(clockRef.pending(), 0, "disabled settings never re-arm a reminder timer");
    }
    h.reminder.dispose();
  }
});

test("R115 P3b (M-04): withdraw returning withdrawn:false or throwing is marked withdraw_failed, logged as sanitized warn, never sent", async () => {
  const snap = snapshot({ "srv-laptop": 1, "srv-home": 3, "srv-company": 3 }, { "srv-laptop": 1, "srv-home": 0, "srv-company": 0 });
  for (const mode of ["false", "throw"]) {
    const h = makeDefaultHandleReminder({
      snapshotValue: snap,
      onSend: ({ reminder, paseo }) => reminder.onTurnStarted("ctrl-1", paseo),
      withdrawImpl:
        mode === "false"
          ? async () => ({ withdrawn: false, reason: "already_dispatching at C:\\Users\\alice\\private\\token.txt alice@example.com" })
          : async () => {
              throw new Error("withdraw pipe failed at C:\\Users\\bob\\secret\\pipe.txt bob@example.com");
            },
    });
    h.reminder.onTurnStarted("ctrl-1", h.paseo);
    h.reminder.onVerified("ctrl-1", h.paseo);
    h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
    await flush();
    h.clock.advance(0);
    await flush(20);
    assert.equal(h.withdrawals.length, 1, mode);
    assert.equal(h.logs.log.some((line) => line.includes(" sent ")), false, `${mode}: never reports sent`);
    assert.equal(h.logs.logError.length, 1, `${mode}: exactly one warn`);
    assert.match(h.logs.logError[0], /withdraw failed/, mode);
    assert.doesNotMatch(h.logs.logError[0], /alice|bob|private|secret|token\.txt|pipe\.txt|example\.com/, `${mode}: warn is sanitized`);
    h.reminder.dispose();
  }
});

test("R115 P3c (M-05): a withdrawn reminder never consumes fingerprint TTL or real-send quota; same fact can remind on the next turn", async () => {
  const snap = snapshot({ "srv-laptop": 1, "srv-home": 3, "srv-company": 3 }, { "srv-laptop": 1, "srv-home": 0, "srv-company": 0 });
  const h = makeDefaultHandleReminder({
    snapshotValue: snap,
    onSend: ({ reminder, paseo, call }) => {
      if (call === 1) reminder.onTurnStarted("ctrl-1", paseo); // native wake races the first send only
    },
  });
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  h.reminder.onVerified("ctrl-1", h.paseo);
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush(20);
  assert.equal(h.sends.length, 1);
  assert.equal(h.withdrawals.length, 1);
  assert.ok(h.logs.log.some((line) => line.includes("withdrawn")));
  assert.equal(h.logs.log.some((line) => line.includes(" sent ")), false);
  // End that raced native turn normally at the SAME timestamp and with the SAME fact. If the
  // withdrawn attempt had written fingerprint/attempt/cooldown state, this would be suppressed.
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush(20);
  assert.equal(h.sends.length, 2, "same fact on the next real turn is sent normally");
  assert.equal(h.withdrawals.length, 1, "the clean second send needs no withdrawal");
  assert.ok(h.logs.log.some((line) => line.includes(" sent ")));
  assert.equal(h.logs.logError.length, 0);
  // The delivered second send now DOES occupy the real reminder quota/fingerprint.
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  h.reminder.onVerified("ctrl-1", h.paseo);
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush(20);
  assert.equal(h.sends.length, 2, "after a real sent reminder the same fact is deduped");
  h.reminder.dispose();
});

test("R115 P3d (R-01): own reminder dispatched before handle.send continuation is accepted as already_dispatched, never withdraw_failed, and empty end suppresses the 120s re-wake", async () => {
  const snap = snapshot({ "srv-laptop": 1, "srv-home": 3, "srv-company": 3 }, { "srv-laptop": 1, "srv-home": 0, "srv-company": 0 });
  const scenarios = [
    {
      name: "already_dispatching",
      withdrawImpl: async () => ({ withdrawn: false, reason: "already_dispatching" }),
      expectedWarnings: 0,
    },
    {
      // The public @getpaseo/server@0.22.4 enum also returns not_found once the accepted message was
      // consumed from the queue; that is our own reminder being dispatched, NOT a withdrawal failure.
      name: "not_found",
      withdrawImpl: async () => ({ withdrawn: false, reason: "not_found" }),
      expectedWarnings: 0,
    },
    {
      // Unknown withdraw transport error: keep one sanitized warn, but conservatively record the
      // fingerprint + M-02 guard because the host may already have consumed the message.
      name: "withdraw-throw",
      withdrawImpl: async () => {
        throw new Error("withdraw pipe failed at C:\\Users\\alice\\private\\pipe.txt token=abc123456 alice@example.com");
      },
      expectedWarnings: 1,
    },
  ];
  for (const scenario of scenarios) {
    for (const mode of ["still-running", "ended-before-return"]) {
      const label = `${scenario.name}/${mode}`;
      const h = makeDefaultHandleReminder({
        snapshotValue: snap,
        onSend: ({ reminder, paseo }) => {
          // The host accepts OUR queue reminder and emits its turn.before synchronously inside send.
          reminder.onTurnStarted("ctrl-1", paseo);
          if (mode === "ended-before-return") {
            // The reminder-woken turn is already an empty normal completion before send resolves.
            reminder.onTurnEnded("ctrl-1", paseo, { outcomeKind: "completed", held: false });
          }
        },
        withdrawImpl: scenario.withdrawImpl,
      });
      h.reminder.onTurnStarted("ctrl-1", h.paseo);
      h.reminder.onVerified("ctrl-1", h.paseo);
      h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
      await flush();
      h.clock.advance(0);
      await flush(30);
      assert.equal(h.sends.length, 1, `${label}: reminder sent once`);
      assert.equal(h.withdrawals.length, 1, `${label}: dirty send still probes withdraw with captured handle`);
      assert.equal(h.logs.logError.length, scenario.expectedWarnings, `${label}: warning count matches delivery certainty`);
      if (scenario.expectedWarnings === 0) {
        assert.equal(h.logs.log.some((line) => line.includes("withdraw failed")), false, `${label}: no withdraw failed log`);
        assert.ok(h.logs.log.some((line) => /\bsent\b/.test(line) || line.includes("dispatched")), `${label}: recorded as delivered/dispatched`);
      } else {
        assert.match(h.logs.logError[0], /withdraw failed/, `${label}: uncertain transport failure is sanitized warned`);
        assert.doesNotMatch(h.logs.logError[0], /alice|private|pipe\.txt|abc123456|example\.com/, `${label}: no sensitive values in warn`);
        assert.equal(h.logs.log.some((line) => /\bsent\b/.test(line) || line.includes("dispatched")), false, `${label}: uncertain delivery is not falsely logged sent`);
      }
      if (mode === "still-running") {
        assert.equal(h.clock.pending(), 0, `${label}: no retry timer while the reminder-woken turn is running`);
        h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
        await flush();
        h.clock.advance(0);
        await flush(30);
      }
      assert.equal(h.sends.length, 1, `${label}: empty completion must not send a second reminder`);
      assert.equal(h.clock.pending(), 0, `${label}: empty completion arms no 120s cooldown/retry timer`);
      h.clock.advance(600_000);
      await flush(30);
      assert.equal(h.sends.length, 1, `${label}: advancing 600s still sends only once, no secondary false wake`);
      assert.equal(h.withdrawals.length, 1, `${label}: no later send attempt`);
      assert.equal(h.logs.logError.length, scenario.expectedWarnings, `${label}: warning count stays exact and is not repeated`);
      if (scenario.expectedWarnings === 1) {
        assert.doesNotMatch(h.logs.logError[0], /alice|private|pipe\.txt|abc123456|example\.com/, `${label}: warn remains sanitized after cooldown`);
      }
      h.reminder.dispose();
    }
  }
});

test("R115 P3e (B-01): withdraw failure during dispose/untrack still emits exactly one sanitized warn outside the state guard", async () => {
  const snap = snapshot({ "srv-laptop": 1, "srv-home": 3, "srv-company": 3 }, { "srv-laptop": 1, "srv-home": 0, "srv-company": 0 });
  const cases = [
    {
      name: "dispose+throw",
      trigger: "dispose",
      withdraw: async () => {
        throw new Error("withdraw pipe failed at C:\\Users\\alice\\private\\token.txt token=abc123456 alice@example.com");
      },
    },
    {
      name: "dispose+withdrawn:false",
      trigger: "dispose",
      withdraw: async () => ({ withdrawn: false, reason: "already_dispatching" }),
    },
    {
      name: "untrack+withdrawn:false",
      trigger: "untrack",
      withdraw: async () => ({
        withdrawn: false,
        reason: "not_found at C:\\Users\\bob\\secret\\pipe.txt email=bob@example.com token=xyz987654",
      }),
    },
  ];
  for (const item of cases) {
    const h = makeDefaultHandleReminder({
      snapshotValue: snap,
      onSend: ({ reminder }) => {
        if (item.trigger === "dispose") reminder.dispose();
        else reminder.untrack("ctrl-1");
      },
      withdrawImpl: item.withdraw,
    });
    h.reminder.onTurnStarted("ctrl-1", h.paseo);
    h.reminder.onVerified("ctrl-1", h.paseo);
    h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
    await flush();
    h.clock.advance(0);
    await flush(30);
    assert.equal(h.sends.length, 1, item.name);
    assert.equal(h.withdrawals.length, 1, `${item.name}: captured handle withdraw attempted after lifecycle cleanup`);
    assert.equal(h.logs.logError.length, 1, `${item.name}: exactly one sanitized warn, never silently dropped`);
    assert.match(h.logs.logError[0], /withdraw failed/, item.name);
    assert.doesNotMatch(h.logs.logError[0], /alice|bob|abc123456|xyz987654|private|secret|token\.txt|pipe\.txt|example\.com/, `${item.name}: sensitive values redacted`);
    assert.equal(h.logs.log.some((line) => /\bsent\b/.test(line) || line.includes("dispatched")), false, `${item.name}: not recorded sent`);
    h.clock.advance(600_000);
    await flush(30);
    assert.equal(h.logs.logError.length, 1, `${item.name}: warn logged once, not duplicated after 600s`);
    assert.equal(h.sends.length, 1, `${item.name}: terminated state never retries`);
    assert.equal(h.withdrawals.length, 1, item.name);
  }
});

test("R115 P5 (M-07): default sender hard-caps a 20-host long-label reminder at <=400 chars while keeping core instructions", async () => {
  const longLabel = (i) => `节点${String(i).padStart(2, "0")}`.padEnd(80, "长");
  const counts = Array.from({ length: 20 }, (_, i) => (i < 5 ? 0 : i < 7 ? 1 : i < 10 ? 2 : 3));
  const hosts = counts.map((n, i) => ({
    label: longLabel(i),
    serverId: `srv-${i}`,
    online: true,
    reachable: true,
    status: "ok",
    runningCount: n,
    idleCount: 0,
    totalRunningCount: n,
    controllerRunningCount: i === 19 ? 1 : 0,
    truncated: false,
  }));
  const toTarget = (h) => ({ label: h.label, serverId: h.serverId, runningCount: h.runningCount });
  const wide = {
    generatedAt: "2026-12-26T00:00:00.000Z",
    source: "live",
    onlineRegisteredCount: 20,
    reachableRegisteredCount: 20,
    completeRegisteredCount: 20,
    hosts,
    recommendedTargets: hosts.filter((h) => h.runningCount === 0).map(toTarget),
    idleTargets: hosts.filter((h) => h.runningCount === 0).map(toTarget),
    lowLoadTargets: hosts.filter((h) => h.runningCount <= 1).map(toTarget),
    canAcceptTargets: hosts.filter((h) => h.runningCount <= 1).map(toTarget),
    hasSlack: true,
    loadGap: 3,
    controllerRunningSignature: "srv-19:own1",
    imbalanced: true,
    imbalanceKind: "idle_vs_busy",
    recommendedOrder: hosts.filter((h) => h.runningCount <= 1).map((h, index) => ({ ...toTarget(h), runningCount: h.runningCount, elasticState: "open", telemetryStatus: "valid", admitted: true, rank: index + 1, taskWeight: "heavy", reason: "可承接(净余6.4核/24.0GB)" })),
    warnings: [],
  };
  const h = makeDefaultHandleReminder({ snapshotValue: wide });
  h.reminder.onTurnStarted("ctrl-1", h.paseo);
  h.reminder.onVerified("ctrl-1", h.paseo);
  h.reminder.onTurnEnded("ctrl-1", h.paseo, { outcomeKind: "completed", held: false });
  await flush();
  h.clock.advance(0);
  await flush(20);
  assert.equal(h.sends.length, 1);
  const text = h.sends[0].text;
  assert.ok(text.length <= 400, `defaultSend text length=${text.length}`);
  assert.match(text, /【弹性调度推荐】/);
  assert.match(text, /推荐立即派给：/);
  assert.match(text, /等7台/);
  assert.match(text, /可承接/);
  assert.match(text, /立即派出/);
  assert.match(text, /勿让任务空等、主机空转/);
  h.reminder.dispose();
});
