import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostLoadService } from "../server/host-load.ts";
import { createHostLoadReminder } from "../server/host-load-reminder.ts";
import { buildHostTelemetrySignal } from "../server/host-telemetry.ts";
import { classifyObservedErrorReason } from "../server/elastic-scheduler.ts";
import {
  REQUIREMENT_WAKE_PROJECTION_METADATA_KEY,
  REQUIREMENT_WAKE_PROJECTION_SCHEMA,
  REQUIREMENT_WAKE_PROJECTION_CAPABILITIES,
} from "../shared/requirement-wake.ts";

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

test("R124 429 linkage: rate-limit/quota/resource-exhausted errors stay classified as upstream 429 that feeds the same backoff state machine", () => {
  for (const text of ["429 Too Many Requests", "Quota exceeded for api key", "rate limit exceeded, retry later", "rate_limit_error", "too many requests", "RESOURCE_EXHAUSTED"]) {
    assert.equal(classifyObservedErrorReason(text), "429", text);
  }
  assert.notEqual(classifyObservedErrorReason("syntax error in file C:\\Users\\alice\\secret.ts"), "429");
});

test("R124 429 linkage (real HostLoadService + real reminder): paused self + 429 target => all candidates admitted:false, waker stays silent through backoff, expiry enters half_open and wakes exactly one controller once", async () => {
  const clock = createClock(BASE);
  const now = () => clock.now();
  const handles = new Map();
  const metadata = new Map();
  const writes = [];
  const sends = [];
  const logs = { log: [], logError: [] };
  const makeHandle = (agentId) => {
    const initial = {
      "session-workbench-goal": { id: `goal-${agentId}` },
      [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: {
        schema: REQUIREMENT_WAKE_PROJECTION_SCHEMA,
        instanceId: "sw-real",
        seq: 1,
        publishedAt: BASE - 1000,
        validUntil: BASE + 899_000,
        capabilities: [...REQUIREMENT_WAKE_PROJECTION_CAPABILITIES],
        hasDispatchableWork: true,
        emptyIds: ["R900"],
        emptyWakeEligible: true,
        fingerprint: "fp-429",
      },
    };
    metadata.set(agentId, initial);
    let status = "idle";
    const handle = {
      id: agentId,
      get status() { return status; },
      get metadata() { return metadata.get(agentId); },
      current: () => ({ id: agentId, status, metadata: metadata.get(agentId) }),
      refresh: async () => ({ agent: { id: agentId, status, metadata: metadata.get(agentId), labels: {}, nextTurnPending: false, activeTurn: null, pendingPermissions: [], archivedAt: null } }),
      setMetadata: async (patch) => {
        writes.push({ agentId, patch: structuredClone(patch), at: now() });
        const next = { ...(metadata.get(agentId) ?? {}) };
        for (const [key, value] of Object.entries(patch)) { if (value === null) delete next[key]; else next[key] = structuredClone(value); }
        metadata.set(agentId, next);
        return next;
      },
      queue: { withdraw: async () => ({ withdrawn: true }) },
      send: async (text, options) => { sends.push({ agentId, text, options, at: now() }); },
      _setStatus: (next) => { status = next; },
    };
    handles.set(agentId, handle);
    return handle;
  };
  for (const id of ["ctrl-a", "ctrl-b"]) makeHandle(id);

  // Remote target reports one NEW error session whose lastError is an upstream quota/429 failure.
  let errorUpdatedAt = BASE - 1000;
  let errorLastError = "429 quota exceeded for upstream provider";
  const remoteClient = {
    id: "remote-target-client",
    agents: {
      list: async () => ({
        entries: [{ agent: { id: "task-429", status: "error", createdAt: new Date(BASE - 60_000).toISOString(), updatedAt: new Date(errorUpdatedAt).toISOString(), lastError: errorLastError, labels: {} } }],
        pageInfo: { hasMore: false },
      }),
    },
    dispose: async () => {},
  };
  const localPaseo = {
    id: "local",
    hosts: {
      list: async () => ({ self: { serverId: "srv-self", label: "本机主控" }, hosts: [{ serverId: "srv-target", label: "目标机", enabled: true, status: "online" }] }),
      client: async (serverId) => { assert.equal(serverId, "srv-target"); return remoteClient; },
    },
    agents: {
      ref: (agentId) => handles.get(agentId),
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
    },
  };
  const telemetryTransport = {
    async read(api) {
      if (api === localPaseo) {
        return buildHostTelemetrySignal({ serverId: "srv-self", state: "paused", role: "interactive", cpuCores: 16, cpuAvg60s: 0.05, availMemMB: 30_000, sampledAt: now(), ttlMs: 90_000 });
      }
      return buildHostTelemetrySignal({ serverId: "srv-target", state: "open", role: "worker", cpuCores: 32, cpuAvg60s: 0.05, availMemMB: 60_000, sampledAt: now(), ttlMs: 90_000 });
    },
    async write() { return true; },
  };
  const settings = {
    enabled: true,
    targetHosts: [target("本机主控", "srv-self"), target("目标机", "srv-target")],
    pathMappings: [],
    notificationDeliveryEnabled: false,
    notificationForceWaitSeconds: 120,
    hostRole: "interactive",
    paused: false,
    preferredTargetHost: "",
    telemetryWorkspaceDir: "",
  };
  const service = createHostLoadService({
    getSettings: () => settings,
    now,
    telemetryTransport,
    cacheTtlMs: 0, // every fresh evaluation really rescans through the real engine
    perHostTimeoutMs: 1000,
    directoryTimeoutMs: 1000,
    overallTimeoutMs: 3000,
  });
  const reminder = createHostLoadReminder({
    service,
    getSettings: () => settings,
    now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    requirementLeaseInstanceId: "cho-429-instance",
    log: (line) => logs.log.push(line),
    logError: (line) => logs.logError.push(line),
  });
  const settle = async (rounds = 4) => { for (let i = 0; i < rounds; i++) { await flush(24); clock.advance(0); await flush(24); } };
  try {
    reminder.onVerified("ctrl-a", localPaseo);
    reminder.onVerified("ctrl-b", localPaseo);
    await settle();
    assert.equal(sends.length, 0, "self paused + target backing_off(429): no controller is woken");
    // Confirm the real engine verdicts behind that silence.
    const snap1 = await service.getSnapshot(localPaseo, { fresh: false });
    const selfEval = snap1.elasticSchedule.hosts.find((h) => h.serverId === "srv-self");
    const targetEval = snap1.elasticSchedule.hosts.find((h) => h.serverId === "srv-target");
    assert.equal(selfEval.elasticState, "paused");
    assert.equal(selfEval.admitted, false);
    assert.equal(targetEval.elasticState, "backing_off");
    assert.equal(targetEval.admitted, false);
    assert.match(targetEval.reason, /^退避中\(429,剩\d+s\)$/);
    assert.equal(targetEval.backoffUntil, BASE + 44_000, "failure anchored at updatedAt + 45s base backoff");
    assert.deepEqual(snap1.recommendedOrder, []);
    assert.equal(writes.filter((w) => Object.values(w.patch).some((v) => v && typeof v === "object" && v.schema === "cross-host-orchestrator-requirement-wake-lease/v1")).length, 2, "SW leases still suppress standalone reminders while CHO manages both controllers");
    // Sleep until just before the real engine backoff deadline: still silent.
    clock.advance(43_999);
    await settle(2);
    assert.equal(sends.length, 0, "still backing_off at +43.999s");
    // Exactly at expiry the real engine moves the target to half_open admitted=true -> at most one probe wake.
    clock.advance(1);
    await settle(6);
    assert.equal(sends.length, 1, "backoff expiry allows exactly one controller to probe");
    assert.equal(sends[0].agentId, "ctrl-a");
    assert.match(sends[0].text, /半开试探/);
    const snap2 = await service.getSnapshot(localPaseo, { fresh: false });
    const targetEval2 = snap2.elasticSchedule.hosts.find((h) => h.serverId === "srv-target");
    assert.equal(targetEval2.elasticState, "half_open");
    assert.equal(targetEval2.admitted, true);
    assert.deepEqual(snap2.elasticSchedule.hosts.find((h) => h.serverId === "srv-self").elasticState, "paused");
    // Even after the probe-woken controller idles out early, the same half-open cycle never wakes a second controller.
    handles.get("ctrl-a")._setStatus("running");
    reminder.onTurnStarted("ctrl-a", localPaseo);
    handles.get("ctrl-a")._setStatus("idle");
    reminder.onTurnEnded("ctrl-a", localPaseo, { outcomeKind: "completed", held: false });
    await settle(4);
    assert.equal(sends.length, 1, "probe gate: single half-open probe only, no second controller");
    clock.advance(60_000);
    await settle(3);
    assert.equal(sends.length, 1, "still half_open and probe already consumed: silent");
    assert.ok(logs.log.some((line) => /half_open|probe/i.test(line)), "probe decision is observable in diagnostics");
    assert.deepEqual(logs.logError, []);
    // A fresh quota error later starts a new 429 cycle from the new failure observation.
    errorUpdatedAt = now() - 100;
    errorLastError = "Quota exceeded: resource exhausted";
    handles.get("ctrl-b")._setStatus("running");
    reminder.onTurnStarted("ctrl-b", localPaseo);
    handles.get("ctrl-b")._setStatus("idle");
    reminder.onTurnEnded("ctrl-b", localPaseo, { outcomeKind: "completed", held: false });
    await settle(4);
    const snap3 = await service.getSnapshot(localPaseo, { fresh: false });
    const targetEval3 = snap3.elasticSchedule.hosts.find((h) => h.serverId === "srv-target");
    assert.equal(targetEval3.admitted, false);
    assert.ok(["backing_off", "half_open", "warming"].includes(targetEval3.elasticState), `a new 429 failure re-enters backoff/probe protection, got ${targetEval3.elasticState}`);
    assert.equal(sends.length, 1, "new failure never bursts additional wake messages within the same evaluation");
  } finally {
    reminder.dispose();
    service.dispose();
  }
});
