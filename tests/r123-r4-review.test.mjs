import assert from "node:assert/strict";
import { test } from "node:test";
import * as telemetry from "../server/host-telemetry.ts";
import * as scheduler from "../server/elastic-scheduler.ts";
import * as transport from "../server/telemetry-transport.ts";
import { createHostLoadService } from "../server/host-load.ts";

/**
 * R123 r4 review close-out: unified slow-start / error backoff + half-open state machine.
 * Red baseline is commit 4e837cb7668182f92d1d1eb9abd5bd85766dc25f (R3-01: the 45s truncation in
 * the running/idle slow-start branch let a formerly-slow session exit the failure count early and
 * reset() the whole aggregate backoff; O3-01: controller clock rollback moved lastSeenAt /
 * slowStartLastObservedAt backwards).
 *
 * Unified semantics under test:
 *  - any finite recorded slow-start fact is ALWAYS one failure event at its last local observation
 *    time, no matter how much time passed and whether the session is running or idle;
 *  - while now < backoffUntil the host is backing_off (no admission); at now >= backoffUntil it is
 *    half_open and admits exactly one brand-new never-slow probe;
 *  - only a new healthy probe stably running/idle for HOST_PROBE_STABLE_WINDOW_MS (5s) triggers
 *    reset() back to healthy/open; failures created after that probe restart at failures=1 (45s);
 *  - a formerly-slow session can never occupy the probe slot nor trigger the recovery reset().
 */

const T0 = 1_950_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const SELF = "srv-self";
const ctrl = "ctrl-r4";
const SERVER = "srv-a";

function r4Signal(serverId, sampledAt) {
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

function r4Host(sessions, now, extra = {}) {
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
    telemetry: r4Signal(SERVER, now - 1000),
    ...extra,
  };
}

/** Advance the explicit local memory exactly like the singleton service does on each scan. */
function scanMemory(memory, sessions, now) {
  return scheduler.advanceObservationMemory(memory, [{ serverId: SERVER, sessions }], now, null);
}

function feedbackAt(sessions, memory, now) {
  return scheduler.deriveObservedHostFeedback(sessions, now, { observationMemory: memory, serverId: SERVER });
}

function evalAt(sessions, memory, now) {
  return scheduler.evaluateElasticSchedule({ now, hosts: [r4Host(sessions, now)], observationMemory: memory }).hosts[0];
}

/** Mutable-clock HostLoadService harness with one target host (same shape as the r3 harness). */
function createR4Harness(startNow, serverId = SERVER, label = "A桌机") {
  let now = startNow;
  let agents = [];
  let signal = r4Signal(serverId, now - 1000);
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
      signal = r4Signal(serverId, next - 1000);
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
/* Scenario 1 (R3-01): old 429 error + slow half-open probe => full 90s aggregate backoff         */
/* --------------------------------------------------------------------------------------------- */

test("R123r4 R3-01 scenario 1: old 429 + slow probe serves the full 90s backoff (no 45s truncation), half_open at T0+160s admits one new probe, stable 5s recovers, later failures restart at 45s", () => {
  const err429 = rawSession("err-429", "error", T0, { updatedMs: T0, lastError: "HTTP 429 Too Many Requests" });
  const probeCreated = T0 + 46_000;
  const slowObserved = T0 + 70_000; // initializing age 24s > 15s => slow fact at local T0+70s
  const runningAt = T0 + 75_000;
  const slowInit = rawSession("slow-probe", "initializing", probeCreated, { updatedMs: probeCreated });
  const slowRunning = rawSession("slow-probe", "running", probeCreated, { updatedMs: runningAt, labels: { "cross-host-orchestrator.task-weight": "heavy" } });

  let memory = scheduler.createHostObservationMemory();
  memory = scanMemory(memory, [err429], T0);
  memory = scanMemory(memory, [err429, slowInit], slowObserved);
  const entry = memory.hosts[SERVER]["slow-probe"];
  assert.equal(entry.slowStartAt, slowObserved);
  assert.equal(entry.slowStartLastObservedAt, slowObserved);
  assert.ok(entry.slowStartDurationMs >= 24_000);
  memory = scanMemory(memory, [err429, slowRunning], runningAt);

  const fb75 = feedbackAt([err429, slowRunning], memory, runningAt);
  assert.equal(fb75.consecutiveDegradations, 2);
  assert.equal(fb75.backoffMs, 90_000);
  assert.equal(fb75.backoffUntil, T0 + 160_000, "latest failure T0+70s + 90s aggregate tier");
  assert.equal(fb75.phase, "backing_off");

  // The old bug released at slowObserved+45s = T0+115s. Every point up to the real aggregate
  // expiry must stay failures=2 / backoffUntil=T0+160s / backing_off / admitted=false.
  for (const now of [T0 + 114_999, T0 + 115_000, T0 + 159_999]) {
    memory = scanMemory(memory, [err429, slowRunning], now);
    const fb = feedbackAt([err429, slowRunning], memory, now);
    assert.equal(fb.consecutiveDegradations, 2, `now=${now - T0}ms must keep both failures`);
    assert.equal(fb.backoffMs, 90_000, `now=${now - T0}ms must keep the 90s tier`);
    assert.equal(fb.backoffUntil, T0 + 160_000, `now=${now - T0}ms deadline must not move`);
    assert.equal(fb.phase, "backing_off", `now=${now - T0}ms must still back off`);
    assert.equal(fb.lastOutcome, "degraded");
    const ev = evalAt([err429, slowRunning], memory, now);
    assert.equal(ev.admitted, false, `now=${now - T0}ms must not admit`);
    assert.equal(ev.elasticState, "backing_off", `now=${now - T0}ms got ${ev.elasticState} ${ev.reason}`);
    assert.match(ev.reason, /^退避中\(/);
  }

  // Exactly at the aggregate expiry: half_open, one brand-new probe admissible.
  memory = scanMemory(memory, [err429, slowRunning], T0 + 160_000);
  const fbExpiry = feedbackAt([err429, slowRunning], memory, T0 + 160_000);
  assert.equal(fbExpiry.phase, "half_open");
  assert.equal(fbExpiry.halfOpen, true);
  assert.equal(fbExpiry.probeInFlight, false, "the formerly-slow session itself never occupies the probe slot");
  assert.equal(fbExpiry.consecutiveDegradations, 2);
  assert.equal(fbExpiry.backoffUntil, T0 + 160_000);
  const evExpiry = evalAt([err429, slowRunning], memory, T0 + 160_000);
  assert.equal(evExpiry.admitted, true, `expected half_open admission, got ${evExpiry.elasticState} ${evExpiry.reason}`);
  assert.equal(evExpiry.elasticState, "half_open");
  assert.match(evExpiry.reason, /^半开试探\(净余/);

  // A brand-new healthy probe (never slow) occupies the single slot until stable for the full 5s.
  const healthyProbe = rawSession("healthy-probe", "running", T0 + 160_000, { updatedMs: T0 + 160_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  const sessionsWithProbe = [err429, slowRunning, healthyProbe];
  memory = scanMemory(memory, sessionsWithProbe, T0 + 160_000);
  const fbProbe0 = feedbackAt(sessionsWithProbe, memory, T0 + 160_000);
  assert.equal(fbProbe0.phase, "half_open");
  assert.equal(fbProbe0.probeInFlight, true);
  assert.equal(fbProbe0.probeSessionId, "healthy-probe");
  const evProbe0 = evalAt(sessionsWithProbe, memory, T0 + 160_000);
  assert.equal(evProbe0.admitted, false, "second slot blocked while the probe is unstable");
  assert.equal(evProbe0.elasticState, "half_open");
  memory = scanMemory(memory, sessionsWithProbe, T0 + 164_999);
  const fbAlmost = feedbackAt(sessionsWithProbe, memory, T0 + 164_999);
  assert.equal(fbAlmost.probeInFlight, true, "1ms before the 5s window the probe is still in flight");
  assert.equal(evalAt(sessionsWithProbe, memory, T0 + 164_999).admitted, false);

  // Stable for the full central window => reset() to healthy/open.
  memory = scanMemory(memory, sessionsWithProbe, T0 + 165_000);
  const fbStable = feedbackAt(sessionsWithProbe, memory, T0 + 165_000);
  assert.equal(fbStable.phase, "healthy", "new healthy probe stable for 5s fully recovers");
  assert.equal(fbStable.consecutiveDegradations, 0);
  assert.equal(fbStable.backoffUntil, null);
  assert.equal(fbStable.lastOutcome, "healthy", "with zero remaining failures the fold returns the fully-healthy feedback");
  const evStable = evalAt(sessionsWithProbe, memory, T0 + 165_000);
  assert.equal(evStable.elasticState, "warming", "recovered feedback still honours the probe's own 45s pacing");
  assert.match(evStable.reason, /^观察中\(剩40s\)$/);
  memory = scanMemory(memory, sessionsWithProbe, T0 + 205_000);
  const evOpen = evalAt(sessionsWithProbe, memory, T0 + 205_000);
  assert.equal(evOpen.admitted, true);
  assert.equal(evOpen.elasticState, "open");

  // A new failure created after the recovered probe restarts the sequence at failures=1 (45s).
  const newError = rawSession("new-error", "error", T0 + 210_000, { updatedMs: T0 + 210_000, lastError: "HTTP 429" });
  const afterRecovery = [err429, slowRunning, healthyProbe, newError];
  memory = scanMemory(memory, afterRecovery, T0 + 210_000);
  const fbRestart = feedbackAt(afterRecovery, memory, T0 + 210_000);
  assert.equal(fbRestart.consecutiveDegradations, 1, "post-recovery failures restart at 1");
  assert.equal(fbRestart.backoffMs, 45_000);
  assert.equal(fbRestart.backoffUntil, T0 + 255_000);
  assert.equal(fbRestart.phase, "backing_off");
  assert.equal(evalAt(afterRecovery, memory, T0 + 210_000).admitted, false);
});

test("R123r4 R3-01 scenario 1 service: HostLoadService singleton keeps backing_off through the old 45s truncation point and only admits at the aggregate half_open expiry", async () => {
  const err429 = rawSession("err-429", "error", T0, { updatedMs: T0, lastError: "HTTP 429 Too Many Requests" });
  const slowInit = rawSession("slow-probe", "initializing", T0 + 46_000, { updatedMs: T0 + 46_000 });
  const slowRunning = rawSession("slow-probe", "running", T0 + 46_000, { updatedMs: T0 + 75_000, labels: { "paseo.parent-agent-id": ctrl, "cross-host-orchestrator.task-weight": "heavy" } });
  const h = createR4Harness(T0);
  h.setAgents([err429]);
  const first = await h.scan();
  assert.equal(first.hosts[0].elasticState, "backing_off");
  assert.match(first.hosts[0].reason, /^退避中\(429,剩45s\)$/);

  h.setNow(T0 + 70_000);
  h.setAgents([err429, slowInit]);
  const second = await h.scan();
  assert.equal(second.hosts[0].elasticState, "backing_off");
  assert.match(second.hosts[0].reason, /^退避中\(上次启动24s,剩90s\)$/);
  assert.equal(h.service.getObservationMemory().hosts[SERVER]["slow-probe"].slowStartAt, T0 + 70_000);

  h.setNow(T0 + 75_000);
  h.setAgents([err429, slowRunning]);
  const third = await h.scan();
  assert.equal(third.hosts[0].elasticState, "backing_off");
  assert.match(third.hosts[0].reason, /^退避中\(上次启动24s,剩85s\)$/);

  // The old bug's early release point: the service must still refuse, including claim:true.
  h.setNow(T0 + 115_000);
  const fourth = await h.scan();
  assert.equal(fourth.hosts[0].admitted, false, `old 45s truncation point must stay backing_off: ${fourth.hosts[0].elasticState} ${fourth.hosts[0].reason}`);
  assert.equal(fourth.hosts[0].elasticState, "backing_off");
  assert.match(fourth.hosts[0].reason, /^退避中\(上次启动24s,剩45s\)$/);
  const refused = h.service.tryClaimDispatch(SERVER, "heavy");
  assert.equal(refused.granted, false);
  assert.equal(refused.elasticState, "backing_off");
  assert.equal(h.service.getActiveReservations().length, 0);

  h.setNow(T0 + 160_000);
  const fifth = await h.scan();
  assert.equal(fifth.hosts[0].elasticState, "half_open", `aggregate expiry must be half_open: ${fifth.hosts[0].reason}`);
  assert.equal(fifth.hosts[0].admitted, true);

  // Brand-new healthy probe occupies the slot until stable 5s, then recovery + its own pacing.
  const healthyProbe = rawSession("healthy-probe", "running", T0 + 160_000, { updatedMs: T0 + 160_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  h.setAgents([err429, slowRunning, healthyProbe]);
  const sixth = await h.scan();
  assert.equal(sixth.hosts[0].elasticState, "half_open");
  assert.equal(sixth.hosts[0].admitted, false);
  assert.match(sixth.hosts[0].reason, /半开试探中/);
  h.setNow(T0 + 165_000);
  const seventh = await h.scan();
  assert.equal(seventh.hosts[0].elasticState, "warming", `recovered but probe pacing applies: ${seventh.hosts[0].reason}`);
  h.setNow(T0 + 205_000);
  const eighth = await h.scan();
  assert.equal(eighth.hosts[0].elasticState, "open");
  assert.equal(eighth.hosts[0].admitted, true);
});

/* --------------------------------------------------------------------------------------------- */
/* Scenario 2 (R3-01): two slow-start sessions => full 90s aggregate, never truncated at 45s      */
/* --------------------------------------------------------------------------------------------- */

test("R123r4 R3-01 scenario 2: two slow-start sessions serve the full 90s aggregate backoff, never truncate at 45s, and recover only via a new stable healthy probe", () => {
  const slowAInit = rawSession("slow-A", "initializing", T0, { updatedMs: T0 });
  const slowBInit = rawSession("slow-B", "initializing", T0, { updatedMs: T0 });
  const slowARun = rawSession("slow-A", "running", T0, { updatedMs: T0 + 25_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  const slowBRun = rawSession("slow-B", "running", T0, { updatedMs: T0 + 25_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });

  let memory = scheduler.createHostObservationMemory();
  memory = scanMemory(memory, [slowAInit, slowBInit], T0 + 20_000); // both age 20s > 15s
  const fb20 = feedbackAt([slowAInit, slowBInit], memory, T0 + 20_000);
  assert.equal(fb20.consecutiveDegradations, 2);
  assert.equal(fb20.backoffUntil, T0 + 110_000, "T0+20s + 90s");
  assert.equal(fb20.phase, "backing_off");
  memory = scanMemory(memory, [slowARun, slowBRun], T0 + 25_000);
  assert.equal(memory.hosts[SERVER]["slow-A"].slowStartLastObservedAt, T0 + 20_000);
  assert.equal(memory.hosts[SERVER]["slow-B"].slowStartLastObservedAt, T0 + 20_000);

  // Old bug: at T0+65s (20s+45s) both slow failures were dropped => healthy. Must stay locked.
  for (const now of [T0 + 65_000, T0 + 109_999]) {
    memory = scanMemory(memory, [slowARun, slowBRun], now);
    const fb = feedbackAt([slowARun, slowBRun], memory, now);
    assert.equal(fb.consecutiveDegradations, 2, `now=${now - T0}ms keeps both slow failures`);
    assert.equal(fb.backoffMs, 90_000);
    assert.equal(fb.backoffUntil, T0 + 110_000);
    assert.equal(fb.phase, "backing_off");
    const ev = evalAt([slowARun, slowBRun], memory, now);
    assert.equal(ev.admitted, false);
    assert.equal(ev.elasticState, "backing_off");
  }

  memory = scanMemory(memory, [slowARun, slowBRun], T0 + 110_000);
  const fbExpiry = feedbackAt([slowARun, slowBRun], memory, T0 + 110_000);
  assert.equal(fbExpiry.phase, "half_open");
  assert.equal(fbExpiry.probeInFlight, false, "formerly-slow sessions never occupy the probe slot");
  const evExpiry = evalAt([slowARun, slowBRun], memory, T0 + 110_000);
  assert.equal(evExpiry.admitted, true);
  assert.equal(evExpiry.elasticState, "half_open");

  const healthyProbe = rawSession("healthy-probe-2", "running", T0 + 110_000, { updatedMs: T0 + 110_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  const sessions = [slowARun, slowBRun, healthyProbe];
  memory = scanMemory(memory, sessions, T0 + 110_000);
  assert.equal(feedbackAt(sessions, memory, T0 + 110_000).probeInFlight, true);
  memory = scanMemory(memory, sessions, T0 + 114_999);
  assert.equal(feedbackAt(sessions, memory, T0 + 114_999).probeInFlight, true);
  memory = scanMemory(memory, sessions, T0 + 115_000);
  const fbRecovered = feedbackAt(sessions, memory, T0 + 115_000);
  assert.equal(fbRecovered.phase, "healthy", "new healthy probe stable for 5s recovers the host");
  assert.equal(fbRecovered.consecutiveDegradations, 0);
  assert.equal(fbRecovered.backoffUntil, null);
  memory = scanMemory(memory, sessions, T0 + 155_000);
  const evOpen = evalAt(sessions, memory, T0 + 155_000);
  assert.equal(evOpen.admitted, true);
  assert.equal(evOpen.elasticState, "open");
});

/* --------------------------------------------------------------------------------------------- */
/* Scenario 3 (R3-01): slow->running + later errors stack 90s/180s tiers, no downgrade past 45s   */
/* --------------------------------------------------------------------------------------------- */

test("R123r4 R3-01 scenario 3: slow-start turning running plus later errors serve the 90s/180s tiers in full with no downgrade past 45s", () => {
  const slowInit = rawSession("slow-S", "initializing", T0, { updatedMs: T0 });
  const slowRun = rawSession("slow-S", "running", T0, { updatedMs: T0 + 25_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  const errB = rawSession("err-B", "error", T0 + 50_000, { updatedMs: T0 + 50_000, lastError: "HTTP 429" });
  const errC = rawSession("err-C", "error", T0 + 150_000, { updatedMs: T0 + 150_000, lastError: "upstream unavailable" });

  let memory = scheduler.createHostObservationMemory();
  memory = scanMemory(memory, [slowInit], T0 + 20_000);
  memory = scanMemory(memory, [slowRun], T0 + 25_000);
  memory = scanMemory(memory, [slowRun, errB], T0 + 50_000);
  const fb50 = feedbackAt([slowRun, errB], memory, T0 + 50_000);
  assert.equal(fb50.consecutiveDegradations, 2);
  assert.equal(fb50.backoffMs, 90_000);
  assert.equal(fb50.backoffUntil, T0 + 140_000, "latest failure T0+50s + 90s");
  assert.equal(fb50.phase, "backing_off");

  // Past the slow fact's own 45s (T0+65s) and past the error-only 45s tier (T0+95s): the
  // aggregate 90s tier must be served in full, never downgraded to a single 45s failure.
  for (const now of [T0 + 65_000, T0 + 94_999, T0 + 95_000, T0 + 139_999]) {
    memory = scanMemory(memory, [slowRun, errB], now);
    const fb = feedbackAt([slowRun, errB], memory, now);
    assert.equal(fb.consecutiveDegradations, 2, `now=${now - T0}ms keeps slow+error failures`);
    assert.equal(fb.backoffMs, 90_000, `now=${now - T0}ms must not downgrade to 45s`);
    assert.equal(fb.backoffUntil, T0 + 140_000);
    assert.equal(fb.phase, "backing_off");
    const ev = evalAt([slowRun, errB], memory, now);
    assert.equal(ev.admitted, false);
    assert.equal(ev.elasticState, "backing_off");
  }
  memory = scanMemory(memory, [slowRun, errB], T0 + 140_000);
  assert.equal(feedbackAt([slowRun, errB], memory, T0 + 140_000).phase, "half_open");
  assert.equal(evalAt([slowRun, errB], memory, T0 + 140_000).admitted, true);

  // A third failure escalates to the 180s tier, again served in full.
  memory = scanMemory(memory, [slowRun, errB, errC], T0 + 150_000);
  const fb150 = feedbackAt([slowRun, errB, errC], memory, T0 + 150_000);
  assert.equal(fb150.consecutiveDegradations, 3);
  assert.equal(fb150.backoffMs, 180_000);
  assert.equal(fb150.backoffUntil, T0 + 330_000, "latest failure T0+150s + 180s");
  for (const now of [T0 + 195_000, T0 + 200_000, T0 + 329_999]) {
    memory = scanMemory(memory, [slowRun, errB, errC], now);
    const fb = feedbackAt([slowRun, errB, errC], memory, now);
    assert.equal(fb.consecutiveDegradations, 3, `now=${now - T0}ms keeps all three failures`);
    assert.equal(fb.backoffMs, 180_000, `now=${now - T0}ms must not downgrade`);
    assert.equal(fb.backoffUntil, T0 + 330_000);
    assert.equal(fb.phase, "backing_off");
    assert.equal(evalAt([slowRun, errB, errC], memory, now).admitted, false);
  }
  memory = scanMemory(memory, [slowRun, errB, errC], T0 + 330_000);
  const fbExpiry = feedbackAt([slowRun, errB, errC], memory, T0 + 330_000);
  assert.equal(fbExpiry.phase, "half_open");
  assert.equal(evalAt([slowRun, errB, errC], memory, T0 + 330_000).admitted, true);

  // Recovery via a new stable healthy probe; a later failure restarts at failures=1 (45s).
  const healthyProbe = rawSession("healthy-probe-3", "running", T0 + 330_000, { updatedMs: T0 + 330_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  const recovered = [slowRun, errB, errC, healthyProbe];
  memory = scanMemory(memory, recovered, T0 + 330_000);
  memory = scanMemory(memory, recovered, T0 + 335_000);
  const fbRecovered = feedbackAt(recovered, memory, T0 + 335_000);
  assert.equal(fbRecovered.phase, "healthy");
  assert.equal(fbRecovered.consecutiveDegradations, 0);
  const newError = rawSession("new-error-3", "error", T0 + 340_000, { updatedMs: T0 + 340_000, lastError: "HTTP 429" });
  memory = scanMemory(memory, [...recovered, newError], T0 + 340_000);
  const fbRestart = feedbackAt([...recovered, newError], memory, T0 + 340_000);
  assert.equal(fbRestart.consecutiveDegradations, 1);
  assert.equal(fbRestart.backoffMs, 45_000);
  assert.equal(fbRestart.backoffUntil, T0 + 385_000);
});

/* --------------------------------------------------------------------------------------------- */
/* Scenario 4 (O3-01): controller clock rollback keeps memory timestamps monotonic                */
/* --------------------------------------------------------------------------------------------- */

test("R123r4 O3-01 scenario 4: controller clock rollback never moves lastSeenAt/slowStartLastObservedAt backwards and the backoff deadline stays anchored to the monotonic observation", () => {
  const slowInit = rawSession("slow-R", "initializing", T0, { updatedMs: T0 });
  let memory = scheduler.createHostObservationMemory();
  memory = scanMemory(memory, [slowInit], T0 + 40_000); // age 40s > 15s
  const before = memory.hosts[SERVER]["slow-R"];
  assert.equal(before.lastSeenAt, T0 + 40_000);
  assert.equal(before.slowStartAt, T0 + 40_000);
  assert.equal(before.slowStartLastObservedAt, T0 + 40_000);
  assert.ok(before.slowStartDurationMs >= 40_000);
  const fbBefore = feedbackAt([slowInit], memory, T0 + 40_000);
  assert.equal(fbBefore.backoffUntil, T0 + 85_000);

  // Roll the controller clock back 10s and observe the same ongoing slow start again.
  memory = scanMemory(memory, [slowInit], T0 + 30_000);
  const rolled = memory.hosts[SERVER]["slow-R"];
  assert.ok(rolled.lastSeenAt >= T0 + 40_000, `lastSeenAt must not go backwards, got ${rolled.lastSeenAt}`);
  assert.ok(rolled.slowStartLastObservedAt >= T0 + 40_000, `slowStartLastObservedAt must not go backwards, got ${rolled.slowStartLastObservedAt}`);
  assert.equal(rolled.slowStartAt, T0 + 40_000);
  assert.ok(rolled.slowStartDurationMs >= 40_000);

  // An even deeper rollback while still initializing keeps the same monotonic floor.
  memory = scanMemory(memory, [slowInit], T0 + 20_000);
  const deeper = memory.hosts[SERVER]["slow-R"];
  assert.ok(deeper.lastSeenAt >= T0 + 40_000);
  assert.ok(deeper.slowStartLastObservedAt >= T0 + 40_000);

  // The session turns running under the rolled-back clock: the recorded failure stays anchored
  // at the monotonic observation time, so the deadline never shrinks below T0+40s+45s.
  const slowRun = rawSession("slow-R", "running", T0, { updatedMs: T0 + 30_000 });
  memory = scanMemory(memory, [slowRun], T0 + 30_000);
  const afterRun = memory.hosts[SERVER]["slow-R"];
  assert.ok(afterRun.lastSeenAt >= T0 + 40_000);
  assert.ok(afterRun.slowStartLastObservedAt >= T0 + 40_000);
  const fbAfter = feedbackAt([slowRun], memory, T0 + 30_000);
  assert.equal(fbAfter.phase, "backing_off");
  assert.equal(fbAfter.consecutiveDegradations, 1);
  assert.equal(fbAfter.lastFailureAt, T0 + 40_000, "failure time is the monotonic slow observation, not the rolled-back now");
  assert.equal(fbAfter.backoffUntil, T0 + 85_000, "deadline identical to before the rollback");
  assert.equal(evalAt([slowRun], memory, T0 + 30_000).admitted, false);
});

/* --------------------------------------------------------------------------------------------- */
/* Scenario 5: time-advance monotonic invariants across 45/90/180/300s boundaries                 */
/* --------------------------------------------------------------------------------------------- */

test("R123r4 scenario 5: with no new stable healthy probe, backoffUntil/consecutiveDegradations never shrink or vanish as now crosses the 45/90/180/300s boundaries", () => {
  // Variant A: static facts — one old error, one slow session that turned running, one newer error.
  const err1 = rawSession("err-1", "error", T0, { updatedMs: T0, lastError: "HTTP 429" });
  const slowInit = rawSession("slow-M", "initializing", T0 + 5_000, { updatedMs: T0 + 5_000 });
  const slowRun = rawSession("slow-M", "running", T0 + 5_000, { updatedMs: T0 + 30_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  const err2 = rawSession("err-2", "error", T0 + 28_000, { updatedMs: T0 + 28_000, lastError: "upstream unavailable" });
  let memory = scheduler.createHostObservationMemory();
  memory = scanMemory(memory, [err1, slowInit], T0 + 25_000); // slow age 20s
  memory = scanMemory(memory, [err1, slowRun, err2], T0 + 30_000);
  const sessions = [err1, slowRun, err2];
  const expectedUntil = T0 + 30_000 + 180_000; // 3 failures; r6: err-2 hot-observed at T0+30s anchors errorObservedAt, 180s tier

  let prevUntil = null;
  let prevCount = 0;
  const checkpoints = [];
  for (let now = T0 + 30_000; now <= T0 + 420_000; now += 1000) checkpoints.push(now);
  for (const boundary of [45_000, 90_000, 180_000, 300_000]) checkpoints.push(T0 + boundary, T0 + 28_000 + boundary);
  checkpoints.sort((a, b) => a - b);
  for (const now of checkpoints) {
    const fb = feedbackAt(sessions, memory, now);
    assert.equal(fb.consecutiveDegradations, 3, `now=${now - T0}ms must keep all three failures`);
    assert.equal(fb.lastFailureAt, T0 + 30_000);
    assert.equal(fb.backoffMs, 180_000);
    assert.equal(fb.backoffUntil, expectedUntil, `now=${now - T0}ms deadline must never move`);
    assert.notEqual(fb.backoffUntil, null);
    assert.equal(fb.probeInFlight, false, "no new id exists, so no probe may be in flight");
    assert.equal(fb.phase, now < expectedUntil ? "backing_off" : "half_open");
    assert.notEqual(fb.phase, "healthy", "without a new stable healthy probe the penalty never clears");
    if (prevUntil !== null) {
      assert.ok(fb.backoffUntil >= prevUntil, "backoffUntil is monotonic non-decreasing");
      assert.ok(fb.consecutiveDegradations >= prevCount, "consecutiveDegradations is monotonic non-decreasing");
    }
    prevUntil = fb.backoffUntil;
    prevCount = fb.consecutiveDegradations;
    if (now < expectedUntil) {
      const ev = evalAt(sessions, memory, now);
      assert.equal(ev.admitted, false, `now=${now - T0}ms backing_off must not admit`);
      assert.equal(ev.elasticState, "backing_off");
    }
  }

  // Variant B: ongoing slow initializing re-observed while time advances — the deadline moves
  // forward with the latest observation and the failure count never drops.
  const ongoing = rawSession("slow-O", "initializing", T0, { updatedMs: T0 });
  let memB = scheduler.createHostObservationMemory();
  let prevB = null;
  for (let now = T0 + 20_000; now <= T0 + 400_000; now += 5000) {
    memB = scanMemory(memB, [err1, ongoing], now);
    const fb = feedbackAt([err1, ongoing], memB, now);
    assert.equal(fb.consecutiveDegradations, 2, `now=${now - T0}ms keeps error + ongoing slow`);
    assert.equal(fb.lastFailureAt, now);
    assert.equal(fb.backoffMs, 90_000);
    assert.equal(fb.backoffUntil, now + 90_000);
    assert.equal(fb.phase, "backing_off");
    if (prevB !== null) {
      assert.ok(fb.backoffUntil > prevB, "ongoing slow deadline strictly advances with now");
      assert.ok(fb.consecutiveDegradations >= 2);
    }
    prevB = fb.backoffUntil;
  }
});
