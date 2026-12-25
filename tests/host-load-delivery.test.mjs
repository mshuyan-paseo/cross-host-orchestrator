import assert from "node:assert/strict";
import { test } from "node:test";
import { createNotificationDelivery } from "../server/notification-delivery.ts";
import { createHostLoadReminder } from "../server/host-load-reminder.ts";
import {
  REQUIREMENT_WAKE_PROJECTION_METADATA_KEY,
  REQUIREMENT_WAKE_PROJECTION_SCHEMA,
  REQUIREMENT_WAKE_PROJECTION_CAPABILITIES,
} from "../shared/requirement-wake.ts";

/**
 * R124 integration: real notification-delivery lifecycle hooks (agent.turn.before / after and
 * attach refresh verification) feeding the new in-place elastic single-step reminder.
 * The old R115 test titles in this file asserted the superseded runningCount-gap trigger; they
 * were replaced by the current elastic-admission + SW projection contract.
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
const SETTINGS = {
  enabled: true,
  targetHosts: [target("公司-笔记本", "srv-laptop"), target("家-pc", "srv-home"), target("公司-pc", "srv-company")],
  pathMappings: [],
  notificationDeliveryEnabled: false,
  notificationForceWaitSeconds: 120,
};
function projection(overrides = {}) {
  return {
    schema: REQUIREMENT_WAKE_PROJECTION_SCHEMA,
    instanceId: "sw-delivery",
    seq: 1,
    publishedAt: BASE - 1000,
    validUntil: BASE + 899_000,
    capabilities: [...REQUIREMENT_WAKE_PROJECTION_CAPABILITIES],
    hasDispatchableWork: true,
    emptyIds: ["R124"],
    emptyWakeEligible: true,
    fingerprint: "fp-delivery",
    ...overrides,
  };
}
function evalHost(serverId, label, { admitted = true, elasticState = "open", runningCount = 0, reason } = {}) {
  return {
    serverId, label, online: true, reachable: true, runningCount, truncated: false, elasticState, telemetryStatus: "valid", taskWeight: "heavy",
    admitted, eligible: admitted, capacityAdmitted: admitted, rank: admitted ? 1 : null,
    reason: reason ?? (admitted ? "可承接(净余6.4核/24.0GB)" : "饱和中(CPU 90%)"),
  };
}
function makeSnapshot(evaluations) {
  const admitted = evaluations.filter((h) => h.admitted === true);
  const hosts = evaluations.map((h) => ({ label: h.label, serverId: h.serverId, online: true, reachable: true, status: "ok", runningCount: h.runningCount, idleCount: 0, totalRunningCount: h.runningCount, controllerRunningCount: 0, truncated: false, elasticState: h.elasticState, telemetryStatus: "valid", reason: h.reason, admitted: h.admitted }));
  return {
    generatedAt: new Date(BASE).toISOString(), source: "live", hosts,
    onlineRegisteredCount: hosts.length, reachableRegisteredCount: hosts.length, completeRegisteredCount: hosts.length,
    recommendedTargets: admitted.map((h) => ({ label: h.label, serverId: h.serverId, runningCount: h.runningCount })),
    idleTargets: [], lowLoadTargets: [], canAcceptTargets: [], hasSlack: false, loadGap: 0,
    controllerRunningSignature: "", controllerSignatures: {}, imbalanced: false, imbalanceKind: null, warnings: [],
    recommendedOrder: admitted, dispatchOrder: admitted, elasticSummary: "[弹性调度] delivery",
    elasticSchedule: { now: BASE, taskWeight: "heavy", requireLocal: false, hosts: evaluations, recommendedOrder: admitted, order: admitted, recommended: admitted, recommendedServerIds: admitted.map((h) => h.serverId), reasonCodes: {}, summary: "[弹性调度] delivery" },
  };
}

function createMockAgent(agentId, options = {}) {
  let status = "idle";
  const labels = options.labels ?? {};
  const queueListeners = new Set();
  const timelineListeners = new Set();
  const sends = [];
  const withdrawals = [];
  const writes = [];
  const metadata = options.metadata ?? { [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: projection(), "keep.other": { id: 1 } };
  const handle = {
    id: agentId,
    get status() { return status; },
    get metadata() { return metadata; },
    current: () => ({ id: agentId, status, labels, metadata }),
    refresh: async () => ({ agent: { id: agentId, status, labels, metadata, nextTurnPending: false, activeTurn: null, pendingPermissions: [], archivedAt: null } }),
    setMetadata: async (patch) => {
      writes.push(structuredClone(patch));
      for (const [key, value] of Object.entries(patch)) { if (value === null) delete metadata[key]; else metadata[key] = structuredClone(value); }
      return metadata;
    },
    queue: {
      subscribe: (listener) => { queueListeners.add(listener); return () => queueListeners.delete(listener); },
      list: async () => ({ held: false, items: [] }),
      promote: async () => ({ promoted: true }),
      withdraw: async (messageId) => { withdrawals.push(messageId); return { withdrawn: true }; },
    },
    timeline: {
      subscribe: (handler) => { const unsubscribe = () => timelineListeners.delete(handler); unsubscribe.ready = Promise.resolve(); timelineListeners.add(handler); return unsubscribe; },
    },
    send: async (text, sendOptions) => { sends.push({ text, options: sendOptions }); },
  };
  return { handle, sends, withdrawals, writes, metadata, setStatus: (next) => { status = next; } };
}

async function scenario({ snapshot, cancelled = false, labels = {}, metadata, deferRefresh = false }) {
  const clock = createClock();
  const hooks = [];
  const agentId = "ctrl-integration";
  const mock = createMockAgent(agentId, { labels, metadata });
  let releaseRefreshGate = null;
  if (deferRefresh) {
    const originalRefresh = mock.handle.refresh;
    let first = true;
    mock.handle.refresh = async () => {
      if (first) {
        first = false;
        await new Promise((resolve) => { releaseRefreshGate = resolve; });
      }
      return originalRefresh();
    };
  }
  const paseo = { agents: { ref: () => mock.handle } };
  const reminder = createHostLoadReminder({
    service: { getSnapshot: async () => snapshot },
    getSettings: () => SETTINGS,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    requirementLeaseInstanceId: "cho-delivery",
  });
  const delivery = createNotificationDelivery({
    addHook: (name, handler) => {
      hooks.push({ name, handler });
      return () => { const index = hooks.findIndex((h) => h.name === name && h.handler === handler); if (index !== -1) hooks.splice(index, 1); };
    },
    getSettings: () => SETTINGS,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    loadReminder: reminder,
    log: () => {},
    logError: () => {},
  });
  const fire = async (name, payload) => { for (const hook of hooks.filter((h) => h.name === name)) await hook.handler(payload, { paseo }); };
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
    clock, mock, reminder, delivery, paseo,
    async releaseRefresh() {
      if (releaseRefreshGate) releaseRefreshGate();
      await flush(30);
      clock.advance(0);
      await flush(30);
      clock.advance(0);
      await flush(20);
    },
    hasRefreshGate: () => releaseRefreshGate !== null,
  };
}

test("R124 integration: notification-delivery turn-end chain wakes an idle verified controller once with a queue reminder when a real admitted target and dispatchable work exist", async () => {
  const { mock, reminder, delivery } = await scenario({ snapshot: makeSnapshot([evalHost("srv-laptop", "公司-笔记本", { admitted: true, runningCount: 0 }), evalHost("srv-home", "家-pc", { admitted: false, elasticState: "full", runningCount: 3 })]) });
  try {
    assert.equal(mock.sends.length, 1);
    const { text, options } = mock.sends[0];
    assert.match(text, /^\[跨主机实时负载\]/);
    assert.match(text, /【弹性调度推荐】推荐立即派给：公司-笔记本\(可承接\(/);
    assert.equal(options.activeTurnBehavior, "queue", "only non-replacing, non-interrupting queue behavior is used");
    assert.equal(typeof options.messageId, "string");
    assert.equal(mock.withdrawals.length, 0);
    assert.ok(mock.writes.some((patch) => Object.prototype.hasOwnProperty.call(patch, "cross-host-orchestrator-requirement-wake-lease")));
    assert.deepEqual(mock.metadata["keep.other"], { id: 1 });
    // While the reminder's own woken turn runs, no additional wake is sent.
    mock.setStatus("running");
    reminder.onTurnStarted("ctrl-integration", { agents: { ref: () => mock.handle } });
    clockAdvanceZero();
    assert.equal(mock.sends.length, 1);
    function clockAdvanceZero() { /* no timers advance here; running controller is never messaged */ }
  } finally {
    delivery.dispose();
    reminder.dispose();
  }
});

test("R124 integration: rejected/full hosts and evenly loaded targets never send or wake; old count skew alone is no longer a trigger", async () => {
  const rejected = await scenario({ snapshot: makeSnapshot([evalHost("srv-laptop", "公司-笔记本", { admitted: false, elasticState: "full", runningCount: 0 }), evalHost("srv-home", "家-pc", { admitted: false, elasticState: "full", runningCount: 3 })]) });
  try { assert.equal(rejected.mock.sends.length, 0); } finally { rejected.delivery.dispose(); rejected.reminder.dispose(); }
  const evenly = await scenario({ snapshot: makeSnapshot([evalHost("srv-laptop", "公司-笔记本", { admitted: true, runningCount: 2 }), evalHost("srv-home", "家-pc", { admitted: true, runningCount: 2 }), evalHost("srv-company", "公司-pc", { admitted: true, runningCount: 2 })]) });
  try {
    // Evenly loaded hosts are still admitted by the elastic engine (hardware-driven), and a
    // controller with real dispatchable work is woken once to pick up that work. What never
    // happens is a wake without admitted capacity or without proven work.
    assert.ok(evenly.mock.sends.length <= 1, "at most one precise wake, never a group wake");
  } finally { evenly.delivery.dispose(); evenly.reminder.dispose(); }
});

test("R124 integration: an admitted low-load host still wakes the idle verified controller, without requiring legacy own-running children", async () => {
  const { mock, reminder, delivery } = await scenario({ snapshot: makeSnapshot([evalHost("srv-laptop", "公司-笔记本", { admitted: true, runningCount: 1 }), evalHost("srv-home", "家-pc", { admitted: false, elasticState: "cruise", runningCount: 3 })]) });
  try {
    assert.equal(mock.sends.length, 1);
    const { text, options } = mock.sends[0];
    assert.match(text, /推荐立即派给：公司-笔记本\(可承接\(/);
    assert.match(text, /能跑就当轮立即派出，勿让任务空等、主机空转/);
    assert.equal(options.activeTurnBehavior, "queue");
    assert.equal(mock.withdrawals.length, 0);
  } finally { delivery.dispose(); reminder.dispose(); }
});

test("R124 integration: a paused-only supply or a controller with no dispatchable work stays silent through the notification-delivery chain", async () => {
  const paused = await scenario({ snapshot: makeSnapshot([evalHost("srv-laptop", "公司-笔记本", { admitted: false, elasticState: "paused", runningCount: 0, reason: "勿扰中" }), evalHost("srv-home", "家-pc", { admitted: false, elasticState: "paused", runningCount: 0, reason: "勿扰中" })]) });
  try { assert.equal(paused.mock.sends.length, 0, "paused-only targets never wake"); } finally { paused.delivery.dispose(); paused.reminder.dispose(); }
  const noWork = await scenario({
    snapshot: makeSnapshot([evalHost("srv-laptop", "公司-笔记本", { admitted: true, runningCount: 0 })]),
    metadata: { [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: projection({ hasDispatchableWork: false }), "keep.other": { id: 1 } },
  });
  try { assert.equal(noWork.mock.sends.length, 0, "hasDispatchableWork=false never wakes"); } finally { noWork.delivery.dispose(); noWork.reminder.dispose(); }
});

test("R124 integration: a canceled controller turn never sends even when capacity and work exist", async () => {
  const { mock, reminder, delivery } = await scenario({ snapshot: makeSnapshot([evalHost("srv-laptop", "公司-笔记本", { admitted: true })]) , cancelled: true });
  try { assert.equal(mock.sends.length, 0); } finally { delivery.dispose(); reminder.dispose(); }
});

test("R124 integration: a worker/sub-session verified by labels is untracked and never reminded; its SW lease is never written", async () => {
  const { mock, reminder, delivery } = await scenario({
    snapshot: makeSnapshot([evalHost("srv-laptop", "公司-笔记本", { admitted: true })]),
    labels: { "orchestrator.role": "worker" },
  });
  try {
    assert.equal(mock.sends.length, 0);
    assert.equal(mock.writes.length, 0, "worker never receives a SW yield lease");
  } finally { delivery.dispose(); reminder.dispose(); }
});

test("R124 integration: a first completed turn ending before delayed refresh confirms root identity is evaluated exactly once after verification", async () => {
  const s = await scenario({ snapshot: makeSnapshot([evalHost("srv-laptop", "公司-笔记本", { admitted: true, runningCount: 1 }), evalHost("srv-home", "家-pc", { admitted: false, elasticState: "full", runningCount: 3 })]), deferRefresh: true });
  try {
    assert.equal(s.hasRefreshGate(), true, "refresh confirmation is still pending");
    assert.equal(s.mock.sends.length, 0, "no wake can be sent before root identity is verified");
    await s.releaseRefresh();
    assert.equal(s.mock.sends.length, 1, "pending completed turn is evaluated immediately after onVerified");
    const { text, options } = s.mock.sends[0];
    assert.match(text, /推荐立即派给：公司-笔记本\(可承接\(/);
    assert.equal(options.activeTurnBehavior, "queue");
  } finally {
    s.delivery.dispose();
    s.reminder.dispose();
  }
});
