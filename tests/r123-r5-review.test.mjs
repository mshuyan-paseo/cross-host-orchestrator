import assert from "node:assert/strict";
import { test } from "node:test";
import * as telemetry from "../server/host-telemetry.ts";
import * as scheduler from "../server/elastic-scheduler.ts";
import * as transport from "../server/telemetry-transport.ts";
import { createHostLoadService } from "../server/host-load.ts";

/**
 * R123 r5 review close-out: symmetric persistence of the half-open recovery watermark (R4-01).
 * Red baseline is commit 84eba406d690d4bef0af7f1eb3dfc2b3ffbf8181.
 *
 * R4-01 root cause: r4 kept slow-start facts forever in HostObservationMemory, but the fold's
 * reset() only cleared per-fold locals. Once the recovery witness left the session list (archived)
 * or itself errored, the still-listed old slow session resurrected its failure on the next fold.
 *
 * r5 fix under test: HostObservationMemory.hostRecoveries[serverId] = { recoveredAt,
 * clearedFailureFloorAt } is advanced purely by advanceObservationMemory whenever the fold core
 * triggers a half-open reset(); the fold consumes an old slow/error event ONLY when BOTH
 * eventFailureAt <= clearedFailureFloorAt AND (entryFirstSeenLocalAt ?? eventFailureAt) <=
 * recoveredAt, so same-millisecond new failures and brand-new sessions with lagging target clocks
 * are never wrongly consumed. Ongoing initializing >15s (failure at now) is never affected.
 */

const T0 = 1_960_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const SELF = "srv-self";
const ctrl = "ctrl-r5";
const SERVER = "srv-a";

function r5Signal(serverId, sampledAt) {
  return telemetry.buildHostTelemetrySignal({
    serverId,
    state: "open",
    role: "interactive",
    cpuCores: 16,
    cpuAvg60s: 0.1,
    availMemMB: 40_960,
    sampledAt,
    ttlMs: 90_000,
  });
}

function rawSession(id, status, createdMs, extra = {}) {
  return {
    id,
    status,
    createdAt: iso(createdMs),
    updatedAt: iso(extra.updatedMs ?? createdMs),
    ...(extra.lastError !== undefined ? { lastError: extra.lastError } : {}),
    labels: extra.labels ?? {},
  };
}

function r5Host(sessions, now) {
  const active = sessions.filter((session) => session.status === "running" || session.status === "initializing");
  return {
    serverId: SERVER,
    label: "A桌机",
    online: true,
    reachable: true,
    status: "ok",
    runningCount: active.length,
    running: active.map(() => ({ weight: "heavy" })),
    truncated: false,
    sessions,
    telemetry: r5Signal(SERVER, now - 1000),
  };
}

function scanMemory(memory, sessions, now) {
  return scheduler.advanceObservationMemory(memory, [{ serverId: SERVER, sessions }], now, null);
}

function feedbackAt(sessions, memory, now) {
  return scheduler.deriveObservedHostFeedback(sessions, now, { observationMemory: memory, serverId: SERVER });
}

function evalAt(sessions, memory, now) {
  return scheduler.evaluateElasticSchedule({ now, hosts: [r5Host(sessions, now)], observationMemory: memory }).hosts[0];
}

/**
 * Shared recovery setup: slow-one slow at T0+19s, running at T0+25s; brand-new healthy-probe
 * first seen running at T0+64s (the 45s backoff expiry), stably running for 5s at T0+69s =>
 * half-open recovery. Persisted watermark must be { recoveredAt: T0+69s, floor: T0+19s }.
 */
function buildRecoveredMemory() {
  const slowInit = rawSession("slow-one", "initializing", T0, { updatedMs: T0 });
  const slowRun = rawSession("slow-one", "running", T0, { updatedMs: T0 + 25_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  const probe = rawSession("healthy-probe", "running", T0 + 64_000, { updatedMs: T0 + 64_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  let memory = scheduler.createHostObservationMemory();
  memory = scanMemory(memory, [slowInit], T0 + 19_000);
  memory = scanMemory(memory, [slowRun], T0 + 25_000);
  memory = scanMemory(memory, [slowRun, probe], T0 + 64_000);
  memory = scanMemory(memory, [slowRun, probe], T0 + 69_000);
  return { memory, slowRun, probe };
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Mutable-clock HostLoadService harness with one target host (same shape as the r3/r4 harness). */
function createR5Harness(startNow, serverId = SERVER, label = "A桌机") {
  let now = startNow;
  let agents = [];
  let signal = r5Signal(serverId, now - 1000);
  const pageInfo = (count) => ({ hasMore: false, nextCursor: null, totalCount: count });
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: SELF, label: "本机" },
        hosts: [{ registrationId: `reg-${serverId}`, serverId, label, source: { id: "s", key: "k" }, metadata: {}, enabled: true, status: "online", error: null }],
      }),
      client: async () => ({
        agents: { list: async () => ({ entries: agents.map((agent) => ({ agent })), pageInfo: pageInfo(agents.length) }) },
        workspaces: {
          list: async () => ({
            entries: [{ id: `ws-${serverId}`, workspaceDirectory: `/work/${serverId}`, metadata: { [transport.HOST_TELEMETRY_METADATA_KEY]: signal } }],
            pageInfo: { hasMore: false, nextCursor: null },
          }),
        },
        dispose: async () => {},
      }),
    },
    agents: { list: async () => ({ entries: [], pageInfo: pageInfo(0) }) },
  };
  const service = createHostLoadService({
    getSettings: () => ({
      enabled: true,
      controllerLabel: "controller",
      controllerNodeHint: "",
      localHostPathStyle: "windows",
      controllerFallbackProjectDir: "",
      enforceLocalReportPaths: true,
      targetHosts: [{ label, serverId, os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" }],
      pathMappings: [],
      extraNotes: "",
      notificationDeliveryEnabled: true,
      notificationForceWaitSeconds: 120,
      hostRole: "interactive",
      paused: false,
      preferredTargetHost: "",
    }),
    now: () => now,
    perHostTimeoutMs: 400,
    directoryTimeoutMs: 400,
    overallTimeoutMs: 2000,
  });
  return {
    service,
    setNow(next) {
      now = next;
      signal = r5Signal(serverId, next - 1000);
    },
    setAgents(next) {
      agents = next;
    },
    async scan() {
      return service.getSnapshot(paseo, { fresh: true });
    },
  };
}

/* --------------------------------------------------------------------------------------------- */
/* Adversarial A: the recovery probe itself errors afterwards                                     */
/* --------------------------------------------------------------------------------------------- */

test("R123r5 R4-01 adversarial A: after the persisted half-open recovery, the witness probe erroring counts exactly one new failure (45s), the settled slow debt never resurrects", () => {
  const { memory, slowRun, probe } = buildRecoveredMemory();
  assert.deepEqual(memory.hostRecoveries?.[SERVER], { recoveredAt: T0 + 69_000, clearedFailureFloorAt: T0 + 19_000 }, "recovery watermark must be persisted symmetrically into the memory");
  const fb69 = feedbackAt([slowRun, probe], memory, T0 + 69_000);
  assert.equal(fb69.phase, "healthy");
  assert.equal(fb69.consecutiveDegradations, 0);

  // The witness itself turns error at T0+80s while slow-one stays listed.
  const probeErr = rawSession("healthy-probe", "error", T0 + 64_000, { updatedMs: T0 + 80_000, lastError: "HTTP 429 Too Many Requests" });
  const m80 = scanMemory(memory, [slowRun, probeErr], T0 + 80_000);
  const fb80 = feedbackAt([slowRun, probeErr], m80, T0 + 80_000);
  assert.equal(fb80.consecutiveDegradations, 1, "only the brand-new probe error counts, never 2 with the resurrected slow debt");
  assert.equal(fb80.backoffMs, 45_000, "must be the 45s tier, never 90s");
  assert.equal(fb80.backoffUntil, T0 + 125_000);
  assert.equal(fb80.lastFailureAt, T0 + 80_000);
  assert.equal(fb80.reason, "429");
  assert.equal(fb80.phase, "backing_off");
  const ev80 = evalAt([slowRun, probeErr], m80, T0 + 80_000);
  assert.equal(ev80.admitted, false);
  assert.equal(ev80.elasticState, "backing_off");
  assert.deepEqual(m80.hostRecoveries?.[SERVER], { recoveredAt: T0 + 69_000, clearedFailureFloorAt: T0 + 19_000 }, "a new failure does not rewrite the watermark");
});

/* --------------------------------------------------------------------------------------------- */
/* Adversarial B: recovery witness archived away, only the old slow session remains               */
/* --------------------------------------------------------------------------------------------- */

test("R123r5 R4-01 adversarial B: after the witness is archived and only the old slow session remains, the host stays healthy/open; a later new error starts a fresh 45s backoff", () => {
  const { memory, slowRun } = buildRecoveredMemory();
  const m80 = scanMemory(memory, [slowRun], T0 + 80_000);
  const fb80 = feedbackAt([slowRun], m80, T0 + 80_000);
  assert.equal(fb80.consecutiveDegradations, 0, "settled slow debt must not resurrect after the witness leaves");
  assert.equal(fb80.backoffUntil, null);
  assert.equal(fb80.phase, "healthy", "must stay healthy, never fall back to half_open");
  const ev80 = evalAt([slowRun], m80, T0 + 80_000);
  assert.equal(ev80.admitted, true, `expected open, got ${ev80.elasticState} ${ev80.reason}`);
  assert.equal(ev80.elasticState, "open");
  assert.deepEqual(m80.hostRecoveries?.[SERVER], { recoveredAt: T0 + 69_000, clearedFailureFloorAt: T0 + 19_000 }, "watermark retained while the witness is gone");

  const laterErr = rawSession("later-error", "error", T0 + 100_000, { updatedMs: T0 + 100_000, lastError: "HTTP 429" });
  const m100 = scanMemory(m80, [slowRun, laterErr], T0 + 100_000);
  const fb100 = feedbackAt([slowRun, laterErr], m100, T0 + 100_000);
  assert.equal(fb100.consecutiveDegradations, 1);
  assert.equal(fb100.backoffMs, 45_000);
  assert.equal(fb100.backoffUntil, T0 + 145_000);
  assert.equal(fb100.phase, "backing_off");
});

/* --------------------------------------------------------------------------------------------- */
/* Adversarial C: old error + slow start recovered, then the witness is removed                   */
/* --------------------------------------------------------------------------------------------- */

test("R123r5 R4-01 adversarial C: old error + slow probe recovered via probe-2, removing the witness resurrects neither the old error nor the slow fact (healthy/open)", () => {
  const oldErr = rawSession("old-err", "error", T0, { updatedMs: T0, lastError: "HTTP 429" });
  const slowInit = rawSession("slow-probe", "initializing", T0 + 46_000, { updatedMs: T0 + 46_000 });
  const slowRun = rawSession("slow-probe", "running", T0 + 46_000, { updatedMs: T0 + 75_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  let memory = scheduler.createHostObservationMemory();
  memory = scanMemory(memory, [oldErr], T0);
  memory = scanMemory(memory, [oldErr, slowInit], T0 + 70_000);
  memory = scanMemory(memory, [oldErr, slowRun], T0 + 75_000);
  const probe2 = rawSession("probe-2", "running", T0 + 160_000, { updatedMs: T0 + 160_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  memory = scanMemory(memory, [oldErr, slowRun, probe2], T0 + 160_000);
  memory = scanMemory(memory, [oldErr, slowRun, probe2], T0 + 165_000);
  assert.deepEqual(memory.hostRecoveries?.[SERVER], { recoveredAt: T0 + 165_000, clearedFailureFloorAt: T0 + 70_000 }, "floor is the max cleared failure (the slow observation), not the older error");
  const fb165 = feedbackAt([oldErr, slowRun, probe2], memory, T0 + 165_000);
  assert.equal(fb165.phase, "healthy");

  // Witness archived away at T0+170s: both settled debts must stay consumed.
  const m170 = scanMemory(memory, [oldErr, slowRun], T0 + 170_000);
  const fb170 = feedbackAt([oldErr, slowRun], m170, T0 + 170_000);
  assert.equal(fb170.consecutiveDegradations, 0);
  assert.equal(fb170.backoffUntil, null);
  assert.equal(fb170.phase, "healthy");
  const ev170 = evalAt([oldErr, slowRun], m170, T0 + 170_000);
  assert.equal(ev170.admitted, true, `expected open, got ${ev170.elasticState} ${ev170.reason}`);
  assert.equal(ev170.elasticState, "open");
});

/* --------------------------------------------------------------------------------------------- */
/* Adversarial D: a genuinely new slow start after recovery is fresh debt                         */
/* --------------------------------------------------------------------------------------------- */

test("R123r5 R4-01 adversarial D: a new slow start created after the recovery counts as fresh debt (failures=1, 45s), the settled old slow session stays consumed", () => {
  const { memory, slowRun } = buildRecoveredMemory();
  const slowTwoInit = rawSession("slow-two", "initializing", T0 + 75_000, { updatedMs: T0 + 75_000 });
  const m95 = scanMemory(memory, [slowRun, slowTwoInit], T0 + 95_000); // age 20s > 15s
  const fb95 = feedbackAt([slowRun, slowTwoInit], m95, T0 + 95_000);
  assert.equal(fb95.consecutiveDegradations, 1, "only the new slow start counts");
  assert.equal(fb95.backoffMs, 45_000);
  assert.equal(fb95.backoffUntil, T0 + 140_000);
  assert.equal(fb95.lastFailureAt, T0 + 95_000);
  assert.match(fb95.reason, /^上次启动20s$/);
  assert.equal(fb95.phase, "backing_off");
});

/* --------------------------------------------------------------------------------------------- */
/* Adversarial E: same-millisecond new failure & lagging target clock are never wrongly consumed  */
/* --------------------------------------------------------------------------------------------- */

test("R123r5 R4-01 adversarial E: the double consumption condition never eats a same-millisecond new failure nor a brand-new failure whose target clock lags 100s", () => {
  const { memory, slowRun, probe } = buildRecoveredMemory();
  // New error at the exact recovery millisecond T0+69s: failureAt > floor => counts.
  const newErr = rawSession("new-err", "error", T0 + 69_000, { updatedMs: T0 + 69_000, lastError: "HTTP 429" });
  const m69 = scanMemory(memory, [slowRun, probe, newErr], T0 + 69_000);
  const fb69 = feedbackAt([slowRun, probe, newErr], m69, T0 + 69_000);
  assert.equal(fb69.consecutiveDegradations, 1, "same-millisecond new failure must count");
  assert.equal(fb69.backoffMs, 45_000);
  assert.equal(fb69.backoffUntil, T0 + 114_000);
  assert.equal(fb69.lastFailureAt, T0 + 69_000);
  assert.equal(fb69.phase, "backing_off");

  // Brand-new session first seen locally at T0+80s, but its target clock lags 100s:
  // failureAt=T0-20s <= floor, yet firstSeenLocalAt=T0+80s > recoveredAt => NOT consumed.
  const behindErr = rawSession("behind-err", "error", T0 - 20_000, { updatedMs: T0 - 20_000, lastError: "HTTP 429" });
  const m80 = scanMemory(memory, [slowRun, behindErr], T0 + 80_000);
  assert.equal(m80.hosts[SERVER]["behind-err"].firstSeenLocalAt, T0 + 80_000);
  const fb80 = feedbackAt([slowRun, behindErr], m80, T0 + 80_000);
  assert.equal(fb80.consecutiveDegradations, 1, "lagging-clock brand-new failure must count (double condition)");
  assert.equal(fb80.backoffMs, 45_000);
  // r6 sync: a hot newly-observed error anchors its real 45s backoff at the local observation
  // time (errorObservedAt), superseding the old clamped-target lastFailureAt expectation.
  assert.equal(fb80.lastFailureAt, T0 + 80_000);
  assert.equal(fb80.backoffUntil, T0 + 125_000);
  assert.equal(fb80.phase, "backing_off");
});

/* --------------------------------------------------------------------------------------------- */
/* Adversarial F: purity (no in-place mutation) and bounded hostRecoveries eviction               */
/* --------------------------------------------------------------------------------------------- */

test("R123r5 R4-01 adversarial F: advanceObservationMemory never mutates input hostRecoveries and evicts recovery watermarks together with the 64-host cap", () => {
  const { memory, slowRun } = buildRecoveredMemory();
  const frozen = deepFreeze(structuredClone(memory));
  const before = structuredClone(memory);
  const next = scheduler.advanceObservationMemory(frozen, [{ serverId: SERVER, sessions: [slowRun] }], T0 + 90_000, null);
  assert.deepEqual(frozen, before, "input memory including hostRecoveries is never mutated in place");
  assert.deepEqual(next.hostRecoveries?.[SERVER], { recoveredAt: T0 + 69_000, clearedFailureFloorAt: T0 + 19_000 }, "watermark retained for a host whose witness is gone");
  assert.notEqual(next.hostRecoveries, frozen.hostRecoveries, "output watermark map is a fresh object");

  // Bounded eviction: 69 hosts with entries + watermarks, one fresh host arrives => 6 oldest evicted.
  const limits = scheduler.HOST_OBSERVATION_MEMORY_LIMITS;
  const many = { hosts: {}, hostRecoveries: {} };
  for (let i = 0; i < limits.maxHosts + 5; i += 1) {
    const id = `h-${i}`;
    many.hosts[id] = {
      [`s-${i}`]: {
        firstObservedAt: T0 + i,
        firstSeenLocalAt: T0 + i,
        lastSeenAt: T0 + i,
        status: "running",
        statusSince: T0 + i,
        stableSince: T0 + i,
        slowStartAt: null,
        slowStartLastObservedAt: null,
        slowStartDurationMs: null,
      },
    };
    many.hostRecoveries[id] = { recoveredAt: T0 + i, clearedFailureFloorAt: T0 };
  }
  const manyBefore = structuredClone(many);
  const fresh = rawSession("fresh", "running", T0 + 1000);
  const evicted = scheduler.advanceObservationMemory(many, [{ serverId: "h-fresh", sessions: [fresh] }], T0 + 1000, null);
  assert.deepEqual(many, manyBefore, "hand-built input memory is not mutated");
  assert.equal(Object.keys(evicted.hosts).length, limits.maxHosts, "host cap enforced");
  assert.equal(Object.keys(evicted.hostRecoveries ?? {}).length, limits.maxHosts - 1, "evicted hosts' watermarks cleaned synchronously (fresh host has none)");
  for (let i = 0; i < 6; i += 1) {
    assert.equal(evicted.hosts[`h-${i}`], undefined, `oldest host h-${i} evicted`);
    assert.equal(evicted.hostRecoveries?.[`h-${i}`], undefined, `evicted host h-${i} watermark cleaned`);
  }
  for (let i = 6; i < limits.maxHosts + 5; i += 1) {
    assert.ok(evicted.hostRecoveries?.[`h-${i}`], `retained host h-${i} keeps its watermark`);
  }
  assert.equal(evicted.hostRecoveries?.["h-fresh"], undefined, "a host without recovery gains no watermark");
});

/* --------------------------------------------------------------------------------------------- */
/* End-to-end: the singleton HostLoadService persists and consumes the watermark                  */
/* --------------------------------------------------------------------------------------------- */

test("R123r5 R4-01 service end-to-end: HostLoadService persists the recovery watermark, stays open after the witness is archived, and counts exactly one 45s failure when the witness errors", async () => {
  const slowInit = rawSession("slow-one", "initializing", T0, { updatedMs: T0 });
  const slowRun = rawSession("slow-one", "running", T0, { updatedMs: T0 + 25_000, labels: { "paseo.parent-agent-id": ctrl, "cross-host-orchestrator.task-weight": "heavy" } });
  const probe = rawSession("healthy-probe", "running", T0 + 64_000, { updatedMs: T0 + 64_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  const h = createR5Harness(T0);
  h.setNow(T0 + 19_000);
  h.setAgents([slowInit]);
  const s1 = await h.scan();
  assert.equal(s1.hosts[0].elasticState, "backing_off");
  assert.match(s1.hosts[0].reason, /^退避中\(上次启动19s,剩45s\)$/);
  h.setNow(T0 + 25_000);
  h.setAgents([slowRun]);
  const s2 = await h.scan();
  assert.equal(s2.hosts[0].elasticState, "backing_off");
  assert.match(s2.hosts[0].reason, /^退避中\(上次启动19s,剩39s\)$/);
  h.setNow(T0 + 64_000);
  h.setAgents([slowRun, probe]);
  const s3 = await h.scan();
  assert.equal(s3.hosts[0].elasticState, "half_open");
  assert.equal(s3.hosts[0].admitted, false, "probe slot occupied until stable");
  assert.match(s3.hosts[0].reason, /半开试探中/);
  h.setNow(T0 + 69_000);
  const s4 = await h.scan();
  assert.equal(s4.hosts[0].elasticState, "warming", `recovered, probe's own pacing applies: ${s4.hosts[0].reason}`);
  assert.deepEqual(h.service.getObservationMemory().hostRecoveries?.[SERVER], { recoveredAt: T0 + 69_000, clearedFailureFloorAt: T0 + 19_000 }, "service memory exposes the persisted watermark");

  // Witness archived away: only the old slow session remains => must stay open, never half_open.
  h.setNow(T0 + 80_000);
  h.setAgents([slowRun]);
  const s5 = await h.scan();
  assert.equal(s5.hosts[0].admitted, true, `witness gone must stay open: ${s5.hosts[0].elasticState} ${s5.hosts[0].reason}`);
  assert.equal(s5.hosts[0].elasticState, "open");

  // Alternative branch: the witness itself errors => exactly one new 45s failure.
  const probeErr = rawSession("healthy-probe", "error", T0 + 64_000, { updatedMs: T0 + 80_000, lastError: "HTTP 429" });
  h.setAgents([slowRun, probeErr]);
  const s6 = await h.scan();
  assert.equal(s6.hosts[0].elasticState, "backing_off");
  assert.equal(s6.hosts[0].admitted, false);
  assert.match(s6.hosts[0].reason, /^退避中\(429,剩45s\)$/);
});
