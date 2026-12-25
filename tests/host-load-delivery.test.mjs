import assert from "node:assert/strict";
import { test } from "node:test";
import { createNotificationDelivery } from "../server/notification-delivery.ts";
import { createHostLoadReminder } from "../server/host-load-reminder.ts";

const flush = async (rounds = 12) => {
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

const SETTINGS = {
  enabled: true,
  targetHosts: [target("公司-笔记本", "srv-laptop"), target("家-pc", "srv-home"), target("公司-pc", "srv-company")],
  pathMappings: [],
  notificationDeliveryEnabled: false,
  notificationForceWaitSeconds: 120,
};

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

function makeSnapshot(counts) {
  const hosts = Object.entries(counts)
    .map(([serverId, running]) => hostEntry(serverId, serverId, running))
    .sort((a, b) => a.runningCount - b.runningCount);
  const values = hosts.map((h) => h.runningCount);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const idle = hosts.some((h) => h.runningCount === 0);
  const toTarget = (h) => ({ label: h.label, serverId: h.serverId, runningCount: h.runningCount });
  const slack = hosts.length >= 2 && max > min;
  const threshold = slack ? Math.min(max - 1, min + 1) : -1;
  const lowLoadTargets = threshold >= 0 ? hosts.filter((h) => h.runningCount <= threshold).map(toTarget) : [];
  // R123 r2 M-01: reminder consumes the elastic engine's admitted order; synthetic delivery tests
  // model the low-load hosts as admitted/open and keep legacy fields mirrored from that verdict.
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
  const admittedCounts = recommendedOrder.map((h) => h.runningCount);
  const admittedSlack = admittedCounts.length >= 2 && Math.max(...admittedCounts) > Math.min(...admittedCounts);
  const imbalanced = hosts.length >= 2 && max >= 2 && max - min >= 2;
  const controllerRunningSignature = hosts
    .filter((h) => h.controllerRunningCount > 0)
    .map((h) => `${h.serverId}:own${h.controllerRunningCount}`)
    .sort()
    .join("|");
  return {
    generatedAt: "2026-12-26T00:00:00.000Z",
    source: "live",
    onlineRegisteredCount: hosts.length,
    reachableRegisteredCount: hosts.length,
    completeRegisteredCount: hosts.length,
    hosts,
    recommendedTargets: lowLoadTargets,
    idleTargets: hosts.filter((h) => h.runningCount === 0).map(toTarget),
    lowLoadTargets,
    canAcceptTargets: lowLoadTargets.map((target) => ({ ...target })),
    hasSlack: admittedSlack,
    loadGap: admittedCounts.length >= 2 ? Math.max(...admittedCounts) - Math.min(...admittedCounts) : 0,
    controllerRunningSignature,
    imbalanced,
    imbalanceKind: idle && hosts.some((h) => h.runningCount >= 2) ? "idle_vs_busy" : imbalanced ? "load_spread" : null,
    recommendedOrder,
    dispatchOrder: recommendedOrder,
    elasticSummary: `[弹性调度] 任务重量:heavy；推荐:${recommendedOrder.map((h, i) => `${i + 1}.${h.label}(${h.reason})`).join(" → ") || "无"}；各机:${hosts.map((h) => `${h.label}:${lowLoadTargets.some((t) => t.serverId === h.serverId) ? "可承接" : "饱和中"}`).join("；")}`,
    warnings: [],
  };
}

function createMockAgent(agentId, options = {}) {
  let status = "idle";
  const labels = options.labels ?? {};
  const queueListeners = new Set();
  const timelineListeners = new Set();
  const sends = [];
  const withdrawals = [];
  const handle = {
    id: agentId,
    get status() {
      return status;
    },
    current: () => ({ id: agentId, status, labels }),
    refresh: async () => ({ agent: { id: agentId, status, labels } }),
    queue: {
      subscribe: (listener) => {
        queueListeners.add(listener);
        return () => queueListeners.delete(listener);
      },
      list: async () => ({ held: false, items: [] }),
      promote: async () => ({ promoted: true }),
      withdraw: async (messageId) => {
        withdrawals.push(messageId);
        return { withdrawn: true };
      },
    },
    timeline: {
      subscribe: (handler) => {
        const unsubscribe = () => timelineListeners.delete(handler);
        unsubscribe.ready = Promise.resolve();
        timelineListeners.add(handler);
        return unsubscribe;
      },
    },
    send: async (text, sendOptions) => {
      sends.push({ text, options: sendOptions });
      if (options.onSend) options.onSend();
    },
  };
  return {
    handle,
    sends,
    withdrawals,
    setStatus: (next) => {
      status = next;
    },
  };
}

async function scenario({ snapshot, cancelled = false, labels = {}, deferRefresh = false }) {
  const clock = createClock();
  const hooks = [];
  const agentId = "ctrl-integration";
  const mock = createMockAgent(agentId, { labels });
  let releaseRefreshGate = null;
  if (deferRefresh) {
    const originalRefresh = mock.handle.refresh;
    let first = true;
    mock.handle.refresh = async () => {
      if (first) {
        first = false;
        await new Promise((resolve) => {
          releaseRefreshGate = resolve;
        });
      }
      return originalRefresh();
    };
  }
  const paseo = { agents: { ref: (id) => mock.handle } };
  const service = {
    getSnapshot: async () => snapshot,
  };
  const reminder = createHostLoadReminder({
    service,
    getSettings: () => SETTINGS,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    cooldownMs: 60_000,
    maxPerSession: 3,
    fingerprintTtlMs: 600_000,
  });
  const delivery = createNotificationDelivery({
    addHook: (name, handler) => {
      hooks.push({ name, handler });
      return () => {
        const index = hooks.findIndex((h) => h.name === name && h.handler === handler);
        if (index !== -1) hooks.splice(index, 1);
      };
    },
    getSettings: () => SETTINGS,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    loadReminder: reminder,
    log: () => {},
    logError: () => {},
  });
  const fire = async (name, payload) => {
    for (const hook of hooks.filter((h) => h.name === name)) await hook.handler(payload, { paseo });
  };
  mock.setStatus("running");
  await fire("agent.turn.before", { agent: { id: agentId, background: false, parentAgentId: null }, turnId: "t-1" });
  await flush();
  mock.setStatus("idle");
  await fire("agent.turn.after", {
    agent: { id: agentId },
    turnId: "t-1",
    outcome: cancelled ? { kind: "canceled", reason: "user" } : { kind: "completed" },
  });
  await flush();
  clock.advance(0);
  await flush();
  return {
    clock,
    mock,
    reminder,
    delivery,
    paseo,
    releaseRefresh: async () => {
      if (releaseRefreshGate) releaseRefreshGate();
      await flush(24);
      clock.advance(0);
      await flush(24);
    },
    hasRefreshGate: () => releaseRefreshGate !== null,
  };
}

test("R115 integration: notification-delivery turn-end chain wakes an idle verified controller once with a queue reminder", async () => {
  const { mock, clock, reminder, delivery } = await scenario({ snapshot: makeSnapshot({ "srv-laptop": 0, "srv-home": 2, "srv-company": 3 }) });
  try {
    assert.equal(mock.sends.length, 1);
    const { text, options } = mock.sends[0];
    assert.match(text, /^\[跨主机实时负载\]/);
    assert.match(text, /srv-laptop: 0在跑/);
    assert.match(text, /srv-company: 3在跑/);
    assert.match(text, /【弹性调度推荐】/);
    assert.match(text, /推荐立即派给：srv-laptop\(可承接\(/);
    assert.match(text, /立即派出/);
    assert.equal(options.activeTurnBehavior, "queue", "only the non-replacing, non-interrupting queue behavior is used");
    assert.equal(typeof options.messageId, "string");
    assert.ok(options.messageId.length > 0);
    assert.equal(mock.withdrawals.length, 0, "the reminder's own wake turn consumed the message");
    // The reminder's own wake turn has not ended in this scenario, so the cooldown retry timer must
    // not exist and no second send can happen while the controller is already awake.
    clock.advance(60_000);
    await flush();
    assert.equal(mock.sends.length, 1);
  } finally {
    delivery.dispose();
    reminder.dispose();
  }
});

test("R115 integration: all hosts idle at turn end never sends or wakes", async () => {
  const { mock, reminder, delivery } = await scenario({ snapshot: makeSnapshot({ "srv-laptop": 0, "srv-home": 0, "srv-company": 0 }) });
  try {
    assert.equal(mock.sends.length, 0);
  } finally {
    delivery.dispose();
    reminder.dispose();
  }
});

test("R115 integration: a low-load host (1 vs 3, no idle host) wakes the idle verified controller to take waiting work", async () => {
  const { mock, reminder, delivery } = await scenario({ snapshot: makeSnapshot({ "srv-laptop": 1, "srv-home": 3, "srv-company": 3 }) });
  try {
    assert.equal(mock.sends.length, 1);
    const { text, options } = mock.sends[0];
    assert.match(text, /srv-laptop: 1在跑/);
    assert.match(text, /srv-home: 3在跑/);
    assert.doesNotMatch(text, /\(空闲\)/, "no host is idle here; the reminder is driven by low-load slack");
    assert.match(text, /推荐立即派给：srv-laptop\(可承接\(/);
    assert.doesNotMatch(text, /低负载可承接：/);
    assert.match(text, /能跑就当轮立即派出，勿让任务空等、主机空转/);
    assert.equal(options.activeTurnBehavior, "queue");
  } finally {
    delivery.dispose();
    reminder.dispose();
  }
});

test("R115 integration: evenly loaded hosts never send or wake", async () => {
  const { mock, reminder, delivery } = await scenario({ snapshot: makeSnapshot({ "srv-laptop": 2, "srv-home": 2, "srv-company": 2 }) });
  try {
    assert.equal(mock.sends.length, 0);
  } finally {
    delivery.dispose();
    reminder.dispose();
  }
});

test("R115 integration: a canceled controller turn never sends even when hosts are skewed", async () => {
  const { mock, reminder, delivery } = await scenario({ snapshot: makeSnapshot({ "srv-laptop": 0, "srv-home": 2, "srv-company": 3 }), cancelled: true });
  try {
    assert.equal(mock.sends.length, 0);
  } finally {
    delivery.dispose();
    reminder.dispose();
  }
});

test("R115 integration: a worker/sub-session verified by labels is untracked and never reminded", async () => {
  const { mock, reminder, delivery } = await scenario({
    snapshot: makeSnapshot({ "srv-laptop": 0, "srv-home": 2, "srv-company": 3 }),
    labels: { "orchestrator.role": "worker" },
  });
  try {
    assert.equal(mock.sends.length, 0);
  } finally {
    delivery.dispose();
    reminder.dispose();
  }
});

test("R115 P7 (M-08): a first completed turn that ends before delayed refresh confirms root identity is evaluated once verified", async () => {
  const s = await scenario({ snapshot: makeSnapshot({ "srv-laptop": 1, "srv-home": 3, "srv-company": 3 }), deferRefresh: true });
  try {
    assert.equal(s.hasRefreshGate(), true, "refresh confirmation is still pending");
    assert.equal(s.mock.sends.length, 0, "no reminder can be sent before root identity is verified");
    await s.releaseRefresh();
    assert.equal(s.mock.sends.length, 1, "pendingEndedTurn is evaluated immediately after onVerified");
    const { text, options } = s.mock.sends[0];
    assert.match(text, /【弹性调度推荐】/);
    assert.match(text, /推荐立即派给：srv-laptop\(可承接\(/);
    assert.match(text, /立即派出/);
    assert.equal(options.activeTurnBehavior, "queue");
  } finally {
    s.delivery.dispose();
    s.reminder.dispose();
  }
});
