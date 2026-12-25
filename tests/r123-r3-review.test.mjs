import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as telemetry from "../server/host-telemetry.ts";
import * as scheduler from "../server/elastic-scheduler.ts";
import * as transport from "../server/telemetry-transport.ts";
import { createHostLoadService } from "../server/host-load.ts";

/** R123 r3 review close-out. Red baseline is commit c2e24438735dfa5204e363b22a2ebb4ab6155712. */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const T0 = 1_900_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const SELF = "srv-self";
const ctrl = "ctrl-r3";

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function r3Signal(serverId, sampledAt) {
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

function r3Target(label, serverId) {
  return { label, serverId, os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" };
}

function r3Settings(hosts) {
  return {
    enabled: true,
    controllerLabel: "controller",
    controllerNodeHint: "",
    localHostPathStyle: "windows",
    controllerFallbackProjectDir: "",
    enforceLocalReportPaths: true,
    targetHosts: hosts.map(([label, serverId]) => r3Target(label, serverId)),
    pathMappings: [],
    extraNotes: "",
    notificationDeliveryEnabled: true,
    notificationForceWaitSeconds: 120,
    hostRole: "interactive",
    paused: false,
    preferredTargetHost: "",
  };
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

/** Mutable-clock HostLoadService harness with one target host. */
function createR3Harness(startNow, serverId = "srv-a", label = "A桌机") {
  let now = startNow;
  let agents = [];
  let signal = r3Signal(serverId, now - 1000);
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
    getSettings: () => r3Settings([[label, serverId]]),
    now: () => now,
    perHostTimeoutMs: 400,
    directoryTimeoutMs: 400,
    overallTimeoutMs: 2000,
  });
  return {
    paseo,
    service,
    serverId,
    get now() {
      return now;
    },
    setNow(next) {
      now = next;
      signal = r3Signal(serverId, next - 1000);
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
/* R2-01: target clock ahead / controller rollback                                               */
/* --------------------------------------------------------------------------------------------- */

test("R123r3 R2-01 running: target +10s, target +1h and controller rollback -30s never drop the pacing lock after a claim turns observed", async () => {
  const modes = [
    { name: "target +10s", afterClaim: (claimedAt) => claimedAt + 1000, createdAt: (claimedAt) => claimedAt + 11_000 },
    { name: "target +1h", afterClaim: (claimedAt) => claimedAt + 1000, createdAt: (claimedAt) => claimedAt + 1000 + 3_600_000 },
    { name: "controller rollback -30s", afterClaim: (claimedAt) => claimedAt - 30_000, createdAt: (claimedAt) => claimedAt + 1000 },
  ];
  for (const mode of modes) {
    const claimedAt = T0;
    const localAfterClaim = mode.afterClaim(claimedAt);
    const targetCreatedAt = mode.createdAt(claimedAt);
    const h = createR3Harness(claimedAt);
    await h.scan();
    const first = h.service.tryClaimDispatch("srv-a", "heavy");
    assert.equal(first.granted, true, `${mode.name}: initial claim granted`);
    assert.equal(h.service.getActiveReservations().length, 1);
    h.setNow(localAfterClaim);
    h.setAgents([rawSession("real-new-running", "running", targetCreatedAt, { updatedMs: targetCreatedAt, labels: { "paseo.parent-agent-id": ctrl, "cross-host-orchestrator.task-weight": "heavy" } })]);
    const observed = await h.scan();
    const host = observed.hosts[0];
    assert.equal(host.admitted, false, `${mode.name}: pacing lock must block after new real session appears`);
    assert.equal(host.elasticState, "warming", `${mode.name}: expected warming, got ${host.elasticState} ${host.reason}`);
    assert.match(host.reason, /^观察中\(剩/, `${mode.name}: lock must start from local anchor/clamped now`);
    assert.equal(h.service.getActiveReservations().length, 0, `${mode.name}: reservation converted to observed state`);
    const second = h.service.tryClaimDispatch("srv-a", "heavy");
    assert.equal(second.granted, false, `${mode.name}: second claim 1s later must NOT be granted`);
    assert.equal(second.elasticState, "warming", `${mode.name}: refusal must be the local pacing lock`);
    assert.match(second.reason, /^观察中\(剩/, `${mode.name}: refusal reason=${second.reason}`);
    assert.equal(h.service.getActiveReservations().length, 0, `${mode.name}: refused claim adds no reservation`);

    // The anchor is bounded: after the real 45s pacing window the normal-clock release works.
    const lockBase = mode.name === "target +1h" ? claimedAt : mode.name === "controller rollback -30s" ? Math.max(claimedAt, targetCreatedAt) : targetCreatedAt;
    h.setNow(lockBase + scheduler.HOST_WARMUP_MS);
    const released = await h.scan();
    assert.equal(released.hosts[0].admitted, true, `${mode.name}: lock releases after 45s from its local anchor (${released.hosts[0].reason})`);
    assert.equal(released.hosts[0].elasticState, "open");
  }
});

test("R123r3 R2-01 idle: target +10s, target +1h and controller rollback -30s still lock a newly observed idle session and never double-grant", async () => {
  const modes = [
    { name: "target +10s", afterClaim: (t) => t + 1000, createdAt: (t) => t + 11_000 },
    { name: "target +1h", afterClaim: (t) => t + 1000, createdAt: (t) => t + 1000 + 3_600_000 },
    { name: "controller rollback -30s", afterClaim: (t) => t - 30_000, createdAt: (t) => t + 1000 },
  ];
  for (const mode of modes) {
    const claimedAt = T0;
    const localAfterClaim = mode.afterClaim(claimedAt);
    const targetCreatedAt = mode.createdAt(claimedAt);
    const h = createR3Harness(claimedAt);
    await h.scan();
    assert.equal(h.service.tryClaimDispatch("srv-a", "heavy").granted, true, mode.name);
    h.setNow(localAfterClaim);
    h.setAgents([rawSession("real-new-idle", "idle", targetCreatedAt, { updatedMs: targetCreatedAt })]);
    const observed = await h.scan();
    assert.equal(observed.hosts[0].admitted, false, `${mode.name}: idle new session still carries the 45s pacing lock`);
    assert.equal(observed.hosts[0].elasticState, "warming", mode.name);
    assert.equal(h.service.getActiveReservations().length, 0, mode.name);
    const second = h.service.tryClaimDispatch("srv-a", "heavy");
    assert.equal(second.granted, false, `${mode.name}: second claim refused on pacing`);
    assert.equal(h.service.getObservationMemory().hosts["srv-a"]["real-new-idle"].firstObservedAt, claimedAt, `${mode.name}: reservation claimedAt is retained as local anchor`);
    const lockBase = mode.name === "target +1h" ? claimedAt : mode.name === "controller rollback -30s" ? Math.max(claimedAt, targetCreatedAt) : targetCreatedAt;
    h.setNow(lockBase + scheduler.HOST_WARMUP_MS);
    const released = await h.scan();
    assert.equal(released.hosts[0].admitted, true, `${mode.name}: releases after real 45s (${released.hosts[0].reason})`);
  }
});

test("R123r3 R2-01 error: future target timestamps (+10s / +1h) and controller rollback produce a 429 failure at local now, never healthy", () => {
  const modes = [
    { name: "target +10s", localNow: T0, rawOffset: 10_000 },
    { name: "target +1h", localNow: T0, rawOffset: 3_600_000 },
    { name: "controller rollback -30s", localNow: T0 - 30_000, rawOffset: 30_000 },
  ];
  for (const mode of modes) {
    const now = mode.localNow;
    const createdAt = now + mode.rawOffset;
    const clock = scheduler.resolveObservedSessionClock({ createdAt: iso(createdAt), updatedAt: iso(createdAt) }, now, null);
    assert.equal(clock.createdFutureClamped, true, `${mode.name}: future creation flagged/clamped`);
    assert.equal(clock.effectiveCreatedAt, now, `${mode.name}: new timestamp is treated as just created at local now`);
    assert.equal(clock.effectiveUpdatedAt, now, `${mode.name}: future update clamped to local now`);
    assert.equal(clock.failureAt, now, `${mode.name}: error failureAt is local now`);

    const session = rawSession("future-error", "error", createdAt, { updatedMs: createdAt, lastError: "HTTP 429 Too Many Requests" });
    const host = { serverId: "srv-a", label: "A", online: true, reachable: true, status: "ok", runningCount: 0, truncated: false, sessions: [session], telemetry: r3Signal("srv-a", now) };
    const derived = scheduler.deriveObservedHostFeedback([session], now);
    assert.equal(derived.phase, "backing_off", mode.name);
    assert.equal(derived.consecutiveDegradations, 1, mode.name);
    assert.equal(derived.reason, "429", mode.name);
    assert.equal(derived.lastFailureAt, now, mode.name);
    assert.equal(derived.backoffUntil, now + 45_000, mode.name);
    const ev = scheduler.evaluateElasticSchedule({ now, hosts: [host] }).hosts[0];
    assert.equal(ev.admitted, false, `${mode.name}: future error must not be healthy/admitted`);
    assert.equal(ev.elasticState, "backing_off", mode.name);
    assert.equal(ev.reason, "退避中(429,剩45s)", mode.name);
  }
});

test("R123r3 R2-01 half-open: a new running/idle probe with future timestamp is occupied until it has been stably observed for the central window", () => {
  const windowMs = scheduler.HOST_OBSERVATION_MEMORY_LIMITS.probeStableWindowMs;
  assert.equal(windowMs, scheduler.HOST_PROBE_STABLE_WINDOW_MS);
  assert.ok(windowMs > 0 && windowMs <= 15_000);
  const modes = [
    { name: "target +10s", rawOffset: 10_000 },
    { name: "target +1h", rawOffset: 3_600_000 },
    { name: "controller rollback -30s", rawOffset: 30_000 },
  ];
  const failed = rawSession("failed", "error", T0, { updatedMs: T0, lastError: "429" });
  for (const mode of modes) {
    for (const status of ["running", "idle"]) {
      const localNow = T0 + 50_000; // backoff (T0+45s) expired, first new id appears now
      const futureRaw = localNow + mode.rawOffset;
      const probe = rawSession(`probe-${status}`, status, futureRaw, { updatedMs: futureRaw, labels: status === "running" ? { "cross-host-orchestrator.task-weight": "heavy" } : {} });
      const sessions = [failed, probe];
      const host = {
        serverId: "srv-a",
        label: "A",
        online: true,
        reachable: true,
        status: "ok",
        runningCount: status === "running" ? 1 : 0,
        running: status === "running" ? [{ weight: "heavy" }] : [],
        truncated: false,
        sessions,
        telemetry: r3Signal("srv-a", localNow),
      };
      let memory = scheduler.createHostObservationMemory();
      memory = scheduler.advanceObservationMemory(memory, [host], localNow, null);
      const firstFeedback = scheduler.deriveObservedHostFeedback(sessions, localNow, { observationMemory: memory, serverId: "srv-a" });
      assert.equal(firstFeedback.phase, "half_open", `${mode.name}/${status}`);
      assert.equal(firstFeedback.probeInFlight, true, `${mode.name}/${status}: new id just entered running/idle is not yet stable`);
      assert.equal(firstFeedback.consecutiveDegradations, 1, `${mode.name}/${status}: still one prior degradation`);
      const firstEval = scheduler.evaluateElasticSchedule({ now: localNow, hosts: [host], observationMemory: memory }).hosts[0];
      assert.equal(firstEval.admitted, false, `${mode.name}/${status}: second half-open slot blocked`);
      assert.equal(firstEval.elasticState, "half_open", `${mode.name}/${status}`);
      assert.match(firstEval.reason, /半开试探中|试探/);

      // Just before the stable window, still occupied.
      const almost = localNow + windowMs - 1;
      const almostEval = scheduler.evaluateElasticSchedule({ now: almost, hosts: [{ ...host, telemetry: r3Signal("srv-a", almost) }], observationMemory: memory }).hosts[0];
      assert.equal(almostEval.admitted, false, `${mode.name}/${status}: still unstable at window-1ms`);
      assert.equal(almostEval.elasticState, "half_open", `${mode.name}/${status}`);

      // After the stable window feedback recovers to healthy; the new session's own 45s pacing still applies.
      const stableAt = localNow + windowMs;
      const stableFeedback = scheduler.deriveObservedHostFeedback(sessions, stableAt, { observationMemory: memory, serverId: "srv-a" });
      assert.equal(stableFeedback.phase, "healthy", `${mode.name}/${status}: stable running/idle resets penalty`);
      assert.equal(stableFeedback.consecutiveDegradations, 0);
      assert.equal(stableFeedback.probeInFlight, false);
      const stableEval = scheduler.evaluateElasticSchedule({ now: stableAt, hosts: [{ ...host, telemetry: r3Signal("srv-a", stableAt) }], observationMemory: memory }).hosts[0];
      assert.equal(stableEval.elasticState, "warming", `${mode.name}/${status}: recovered feedback still honours 45s pacing lock (${stableEval.reason})`);

      // Pacing anchor releases after the real 45s window from max(effective createdAt, anchor):
      // a far-future (+1h) timestamp stays pinned to the local anchor; +10s/+30s timestamps
      // become normal past timestamps later and then conservatively lock from that raw time.
      const pacedAt = localNow + (mode.rawOffset > 50_000 ? scheduler.HOST_WARMUP_MS : mode.rawOffset + scheduler.HOST_WARMUP_MS);
      const openEval = scheduler.evaluateElasticSchedule({ now: pacedAt, hosts: [{ ...host, telemetry: r3Signal("srv-a", pacedAt) }], observationMemory: memory }).hosts[0];
      assert.equal(openEval.admitted, true, `${mode.name}/${status}: healthy open after stable window + pacing (${openEval.reason})`);
      assert.equal(openEval.elasticState, "open");
    }
  }
});

/* --------------------------------------------------------------------------------------------- */
/* R2-02: latest failure deadline must not be moved backwards by later fold events               */
/* --------------------------------------------------------------------------------------------- */

test("R123r3 R2-02: out-of-order updatedAt error pair uses latestFailureAt max and total failure count schedule", () => {
  const now = T0 + 120_000;
  const sessions = [
    rawSession("slow-fail", "error", T0, { updatedMs: T0 + 100_000, lastError: "HTTP 429" }),
    rawSession("fast-fail", "error", T0 + 10_000, { updatedMs: T0 + 20_000, lastError: "upstream unavailable" }),
  ];
  const fb = scheduler.deriveObservedHostFeedback(sessions, now);
  assert.equal(fb.consecutiveDegradations, 2);
  assert.equal(fb.lastFailureAt, T0 + 100_000, "latest failure timestamp is max(updatedAt), never moved back by the later-sorted fast-fail");
  assert.equal(fb.backoffMs, 90_000, "duration comes from total failures count");
  assert.equal(fb.backoffUntil, T0 + 190_000, "T0+100s + 90s, not T0+20s + 90s");
  assert.equal(fb.phase, "backing_off");
  assert.equal(fb.reason, "429", "reason tracks the latest failure, not the older-updated event");
  const host = { serverId: "srv-a", label: "A", online: true, reachable: true, status: "ok", runningCount: 0, truncated: false, sessions, telemetry: r3Signal("srv-a", now) };
  const ev = scheduler.evaluateElasticSchedule({ now, hosts: [host] }).hosts[0];
  assert.equal(ev.admitted, false);
  assert.equal(ev.elasticState, "backing_off");
  assert.equal(ev.reason, "退避中(429,剩70s)");
});

test("R123r3 R2-02: slow-start 111s combined with an old error or a newer error keeps the aggregate backoff and latest reason", () => {
  const now = T0 + 111_000;
  // Slow-start event is processed first by createdAt, then an old-updated error arrives in sort order.
  const slow = rawSession("slow", "initializing", T0, { updatedMs: T0 });
  const oldError = rawSession("old-error", "error", T0 + 10_000, { updatedMs: T0 + 20_000, lastError: "upstream unavailable" });
  const mixed = [oldError, slow]; // deliberately unsorted input: pure fold sorts by createdAt
  const fb = scheduler.deriveObservedHostFeedback(mixed, now);
  assert.equal(fb.consecutiveDegradations, 2);
  assert.equal(fb.lastFailureAt, now, "ongoing slow start is a failure at now, later than the old error's updatedAt");
  assert.equal(fb.backoffMs, 90_000);
  assert.equal(fb.backoffUntil, now + 90_000, "must not fall back to old error updatedAt+90s");
  assert.equal(fb.phase, "backing_off");
  assert.match(fb.reason, /^上次启动111s$/);
  const host = { serverId: "srv-a", label: "A", online: true, reachable: true, status: "ok", runningCount: 1, running: [{ weight: "heavy" }], truncated: false, sessions: mixed, telemetry: r3Signal("srv-a", now) };
  const ev = scheduler.evaluateElasticSchedule({ now, hosts: [host] }).hosts[0];
  assert.equal(ev.admitted, false);
  assert.equal(ev.elasticState, "backing_off");
  assert.equal(ev.reason, "退避中(上次启动111s,剩90s)");

  // Slow-start first, then a newer error whose updatedAt is still before now.
  const slow2 = rawSession("slow2", "initializing", T0, { updatedMs: T0 });
  const newError = rawSession("new-error", "error", T0 + 30_000, { updatedMs: T0 + 110_000, lastError: "HTTP 429" });
  const fb2 = scheduler.deriveObservedHostFeedback([slow2, newError], now);
  assert.equal(fb2.consecutiveDegradations, 2);
  assert.equal(fb2.lastFailureAt, now, "ongoing slow failure at now is later than the new error's updatedAt");
  assert.equal(fb2.backoffMs, 90_000);
  assert.equal(fb2.backoffUntil, now + 90_000);
  assert.match(fb2.reason, /^上次启动111s$/);
  assert.equal(fb2.phase, "backing_off");
});

/* --------------------------------------------------------------------------------------------- */
/* S2-01: slow-start fact survives transition to running via bounded local observation memory    */
/* --------------------------------------------------------------------------------------------- */

test("R123r3 S2-01: observed slow initializing (>15s) is remembered and keeps its full backoff after the session turns running, then half_open at expiry and recovers only via a new stable healthy probe", async () => {
  const serverId = "srv-a";
  let memory = scheduler.createHostObservationMemory();
  const slow = rawSession("slow-one", "initializing", T0, { updatedMs: T0 });
  const at19 = T0 + 19_000;
  memory = scheduler.advanceObservationMemory(memory, [{ serverId, sessions: [slow] }], at19, null);
  const entry = memory.hosts[serverId]["slow-one"];
  assert.equal(entry.firstSeenLocalAt, at19);
  assert.equal(entry.stableSince, null);
  assert.equal(entry.slowStartAt, at19, "cache records the local observation time of slow start");
  assert.ok(entry.slowStartDurationMs >= 19_000);
  const fb19 = scheduler.deriveObservedHostFeedback([slow], at19, { observationMemory: memory, serverId });
  assert.equal(fb19.phase, "backing_off");
  assert.equal(fb19.backoffUntil, at19 + 45_000);
  assert.equal(fb19.reason, "上次启动19s");

  const at25 = T0 + 25_000;
  const running = rawSession("slow-one", "running", T0, { updatedMs: at25 });
  memory = scheduler.advanceObservationMemory(memory, [{ serverId, sessions: [running] }], at25, null);
  assert.equal(memory.hosts[serverId]["slow-one"].slowStartAt, at19, "fact retained across status transition");
  assert.equal(memory.hosts[serverId]["slow-one"].stableSince, at25, "stable window starts when running is first observed locally");
  const fb25 = scheduler.deriveObservedHostFeedback([running], at25, { observationMemory: memory, serverId });
  assert.equal(fb25.phase, "backing_off", "turning running must not instantly clear the recorded slow-start penalty");
  assert.equal(fb25.consecutiveDegradations, 1);
  assert.equal(fb25.lastFailureAt, at19);
  assert.equal(fb25.backoffUntil, at19 + 45_000);
  assert.equal(fb25.reason, "上次启动19s");
  const host25 = { serverId, label: "A", online: true, reachable: true, status: "ok", runningCount: 1, running: [{ weight: "heavy" }], truncated: false, sessions: [running], telemetry: r3Signal(serverId, at25) };
  const ev25 = scheduler.evaluateElasticSchedule({ now: at25, hosts: [host25], observationMemory: memory }).hosts[0];
  assert.equal(ev25.admitted, false);
  assert.equal(ev25.elasticState, "backing_off");
  assert.equal(ev25.reason, "退避中(上次启动19s,剩39s)");

  const atExpiry = at19 + 45_000;
  memory = scheduler.advanceObservationMemory(memory, [{ serverId, sessions: [running] }], atExpiry, null);
  const fbExpiry = scheduler.deriveObservedHostFeedback([running], atExpiry, { observationMemory: memory, serverId });
  // r4 R3-01 unified state machine: serving the 45s window opens half_open (one brand-new probe
  // admissible); the formerly-slow session itself never resets the penalty nor occupies the slot.
  assert.equal(fbExpiry.phase, "half_open", "after the served 45s window the host is half_open, not instantly healthy");
  assert.equal(fbExpiry.consecutiveDegradations, 1);
  assert.equal(fbExpiry.backoffUntil, at19 + 45_000);
  assert.equal(fbExpiry.probeInFlight, false, "the formerly-slow session can never occupy the probe slot");
  const evExpiry = scheduler.evaluateElasticSchedule({ now: atExpiry, hosts: [{ ...host25, telemetry: r3Signal(serverId, atExpiry) }], observationMemory: memory }).hosts[0];
  assert.equal(evExpiry.admitted, true, `expected half_open admission at expiry, got ${evExpiry.elasticState} ${evExpiry.reason}`);
  assert.equal(evExpiry.elasticState, "half_open");
  assert.match(evExpiry.reason, /^半开试探\(净余/);

  // Recovery requires a brand-new healthy probe stably running for the central 5s window.
  const healthyProbe = rawSession("healthy-probe", "running", atExpiry, { updatedMs: atExpiry, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  const withProbe = [running, healthyProbe];
  memory = scheduler.advanceObservationMemory(memory, [{ serverId, sessions: withProbe }], atExpiry, null);
  const fbProbe0 = scheduler.deriveObservedHostFeedback(withProbe, atExpiry, { observationMemory: memory, serverId });
  assert.equal(fbProbe0.phase, "half_open");
  assert.equal(fbProbe0.probeInFlight, true, "the new probe just entered running and is not yet stable");
  const almostStable = atExpiry + scheduler.HOST_PROBE_STABLE_WINDOW_MS - 1;
  const fbAlmost = scheduler.deriveObservedHostFeedback(withProbe, almostStable, { observationMemory: memory, serverId });
  assert.equal(fbAlmost.probeInFlight, true, "1ms before the 5s window the probe is still in flight");
  const stableAt = atExpiry + scheduler.HOST_PROBE_STABLE_WINDOW_MS;
  const fbStable = scheduler.deriveObservedHostFeedback(withProbe, stableAt, { observationMemory: memory, serverId });
  assert.equal(fbStable.phase, "healthy", "a new healthy probe stable for the full 5s window resets to healthy");
  assert.equal(fbStable.consecutiveDegradations, 0);
  assert.equal(fbStable.backoffUntil, null);
  // A failure created after the recovered probe restarts the sequence at failures=1 (45s).
  const newError = rawSession("new-error", "error", stableAt + 1000, { updatedMs: stableAt + 1000, lastError: "HTTP 429" });
  const fbRestart = scheduler.deriveObservedHostFeedback([...withProbe, newError], stableAt + 1000, { observationMemory: memory, serverId });
  assert.equal(fbRestart.consecutiveDegradations, 1, "post-recovery failures restart at 1");
  assert.equal(fbRestart.backoffMs, 45_000);
  assert.equal(fbRestart.backoffUntil, stableAt + 1000 + 45_000);

  // If the slow initializing state is observed again later (25s), the persisted deadline is the
  // latest slow observation +45s and can never move backwards when the session then turns running.
  let laterMemory = scheduler.createHostObservationMemory();
  laterMemory = scheduler.advanceObservationMemory(laterMemory, [{ serverId, sessions: [slow] }], at19, null);
  laterMemory = scheduler.advanceObservationMemory(laterMemory, [{ serverId, sessions: [rawSession("slow-one", "initializing", T0, { updatedMs: at25 })] }], at25, null);
  assert.equal(laterMemory.hosts[serverId]["slow-one"].slowStartAt, at19);
  assert.equal(laterMemory.hosts[serverId]["slow-one"].slowStartLastObservedAt, at25);
  const at31 = T0 + 31_000;
  const running31 = rawSession("slow-one", "running", T0, { updatedMs: at31 });
  laterMemory = scheduler.advanceObservationMemory(laterMemory, [{ serverId, sessions: [running31] }], at31, null);
  const fb31 = scheduler.deriveObservedHostFeedback([running31], at31, { observationMemory: laterMemory, serverId });
  assert.equal(fb31.phase, "backing_off");
  assert.equal(fb31.backoffUntil, at25 + 45_000, "latest slow observation at25 +45s, never shorter than the prior deadline");
  assert.equal(fb31.lastFailureAt, at25);

  // The singleton service must wire the same local memory automatically (not only the pure helper).
  const h = createR3Harness(T0);
  h.setNow(at19);
  h.setAgents([rawSession("slow-svc", "initializing", T0, { updatedMs: T0 })]);
  const first = await h.scan();
  assert.equal(first.hosts[0].elasticState, "backing_off", `service first slow scan: ${first.hosts[0].reason}`);
  assert.match(first.hosts[0].reason, /^退避中\(上次启动19s,剩45s\)$/);
  assert.equal(typeof h.service.getObservationMemory, "function", "service exposes read-only observation memory for verification");
  assert.equal(h.service.getObservationMemory().hosts["srv-a"]["slow-svc"].slowStartAt, at19);
  h.setNow(at25);
  h.setAgents([rawSession("slow-svc", "running", T0, { updatedMs: at25, labels: { "paseo.parent-agent-id": ctrl, "cross-host-orchestrator.task-weight": "heavy" } })]);
  const second = await h.scan();
  assert.equal(second.hosts[0].elasticState, "backing_off", `service running scan must retain slow penalty: ${second.hosts[0].elasticState} ${second.hosts[0].reason}`);
  assert.equal(second.hosts[0].admitted, false);
  assert.match(second.hosts[0].reason, /^退避中\(上次启动19s,剩39s\)$/);
  h.setNow(atExpiry);
  const third = await h.scan();
  assert.equal(third.hosts[0].elasticState, "half_open", `service at slow-start expiry must be half_open: ${third.hosts[0].elasticState} ${third.hosts[0].reason}`);
  assert.equal(third.hosts[0].admitted, true);
  assert.match(third.hosts[0].reason, /^半开试探\(净余/);
  // r4: a brand-new healthy probe occupies the single slot until stable 5s, then recovery + pacing.
  h.setAgents([
    rawSession("slow-svc", "running", T0, { updatedMs: at25, labels: { "paseo.parent-agent-id": ctrl, "cross-host-orchestrator.task-weight": "heavy" } }),
    rawSession("healthy-probe-svc", "running", atExpiry, { updatedMs: atExpiry, labels: { "cross-host-orchestrator.task-weight": "heavy" } }),
  ]);
  const fourth = await h.scan();
  assert.equal(fourth.hosts[0].elasticState, "half_open");
  assert.equal(fourth.hosts[0].admitted, false, "probe slot occupied until the stable window is served");
  assert.match(fourth.hosts[0].reason, /半开试探中/);
  h.setNow(atExpiry + scheduler.HOST_PROBE_STABLE_WINDOW_MS);
  const fifth = await h.scan();
  assert.equal(fifth.hosts[0].elasticState, "warming", `recovered feedback still honours the probe's own 45s pacing: ${fifth.hosts[0].reason}`);
  h.setNow(atExpiry + scheduler.HOST_WARMUP_MS);
  const sixth = await h.scan();
  assert.equal(sixth.hosts[0].elasticState, "open", `service fully open after probe pacing: ${sixth.hosts[0].elasticState} ${sixth.hosts[0].reason}`);
  assert.equal(sixth.hosts[0].admitted, true);
});

test("R123r3 S2-01 memory bounds: first-observed/stable/slow facts are partitioned by host, TTL-expired, and capped per host and host count", () => {
  const limits = scheduler.HOST_OBSERVATION_MEMORY_LIMITS;
  assert.ok(limits && Number.isFinite(limits.ttlMs) && limits.ttlMs >= 300_000);
  assert.ok(Number.isInteger(limits.maxEntriesPerHost) && limits.maxEntriesPerHost > 0);
  assert.ok(Number.isInteger(limits.maxHosts) && limits.maxHosts > 0);
  assert.ok(limits.probeStableWindowMs > 0);
  const sessions = Array.from({ length: limits.maxEntriesPerHost + 25 }, (_, i) => rawSession(`bulk-${i}`, "running", T0 + i));
  let memory = scheduler.createHostObservationMemory();
  memory = scheduler.advanceObservationMemory(memory, [{ serverId: "srv-a", sessions }], T0 + 1000, null);
  assert.equal(Object.keys(memory.hosts["srv-a"]).length, limits.maxEntriesPerHost, "per-host cap is enforced");
  assert.equal(Object.keys(memory.hosts["srv-b"] ?? {}).length, 0, "hosts are partitioned");

  const expireAt = T0 + 1000 + limits.ttlMs + 1;
  memory = scheduler.advanceObservationMemory(memory, [{ serverId: "srv-a", sessions: [rawSession("fresh", "running", expireAt)] }], expireAt, null);
  const afterExpiry = Object.keys(memory.hosts["srv-a"]);
  assert.deepEqual(afterExpiry.length <= limits.maxEntriesPerHost, true);
  assert.equal(afterExpiry.includes("bulk-0"), false, "stale old anchors expire");
  assert.equal(afterExpiry.includes("fresh"), true);

  let manyHosts = scheduler.createHostObservationMemory();
  const hosts = Array.from({ length: limits.maxHosts + 5 }, (_, i) => ({ serverId: `host-${i}`, sessions: [rawSession(`s-${i}`, "running", T0)] }));
  manyHosts = scheduler.advanceObservationMemory(manyHosts, hosts, T0, null);
  assert.equal(Object.keys(manyHosts.hosts).length, limits.maxHosts, "host map is bounded");
  // Inputs are never mutated (pure).
  assert.deepEqual(Object.keys(memory.hosts).length <= limits.maxHosts, true);
});

/* --------------------------------------------------------------------------------------------- */
/* S2-02: invariants / exhaustive small event sequences                                          */
/* --------------------------------------------------------------------------------------------- */

function permutations(items) {
  if (items.length <= 1) return [items.slice()];
  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    const rest = items.slice(0, i).concat(items.slice(i + 1));
    for (const tail of permutations(rest)) out.push([items[i], ...tail]);
  }
  return out;
}

test("R123r3 S2-02 invariants: backoffUntil == latestFailureAt + schedule[count] under permutations/random orders; fresh running/idle locks 45s; unstable new probe id is in flight", () => {
  const schedule = [45_000, 90_000, 180_000, 300_000];
  const expectedDuration = (count) => schedule[Math.min(count, schedule.length) - 1];
  const failureTimes = [T0 + 50_000, T0 + 10_000, T0 + 80_000];
  for (const order of permutations([0, 1, 2])) {
    const sessions = order.map((failureIndex, createdIndex) =>
      rawSession(`err-${failureIndex}`, "error", T0 + createdIndex * 1000, { updatedMs: failureTimes[failureIndex], lastError: failureIndex === 0 ? "429" : `failure ${failureIndex}` }),
    );
    const now = T0 + 90_000;
    const fb = scheduler.deriveObservedHostFeedback(sessions, now);
    const expectedLatest = Math.max(...failureTimes);
    assert.equal(fb.consecutiveDegradations, 3, `order ${order}`);
    assert.equal(fb.lastFailureAt, expectedLatest, `order ${order}: latest failure is max updatedAt`);
    assert.equal(fb.backoffMs, expectedDuration(3), `order ${order}: schedule from total count`);
    assert.equal(fb.backoffUntil, expectedLatest + expectedDuration(3), `order ${order}`);
    assert.ok(fb.backoffUntil >= expectedLatest + expectedDuration(fb.consecutiveDegradations));
  }

  // Deterministic pseudo-random small sequences: all are error events with shuffled createdAt vs updatedAt.
  let seed = 0x1234abcd;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let round = 0; round < 40; round += 1) {
    const n = 1 + Math.floor(rand() * 7);
    const sessions = [];
    const failureAts = [];
    for (let i = 0; i < n; i += 1) {
      const created = T0 + Math.floor(rand() * 10_000);
      const updated = created + 1000 + Math.floor(rand() * 60_000);
      failureAts.push(updated);
      sessions.push(rawSession(`rnd-${round}-${i}`, "error", created, { updatedMs: updated, lastError: i % 2 === 0 ? "429" : "boom" }));
    }
    // Shuffle input order too; the fold must be deterministic by createdAt/id.
    for (let i = sessions.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      [sessions[i], sessions[j]] = [sessions[j], sessions[i]];
    }
    const now = T0 + 130_000;
    const fb = scheduler.deriveObservedHostFeedback(sessions, now);
    const latestExpected = Math.max(...failureAts);
    const duration = expectedDuration(n);
    assert.equal(fb.consecutiveDegradations, n, `round ${round}`);
    assert.equal(fb.lastFailureAt, latestExpected, `round ${round}`);
    assert.equal(fb.backoffMs, duration, `round ${round}`);
    assert.equal(fb.backoffUntil, latestExpected + duration, `round ${round}`);
    assert.ok(fb.backoffUntil >= latestExpected + schedule[Math.min(fb.consecutiveDegradations, schedule.length) - 1]);
  }

  // New running/idle sessions (including future target clocks) lock at least 45s from local first observation.
  for (const status of ["running", "idle"]) {
    for (const offset of [0, 9_000, 3_600_000]) {
      const now = T0 + 200_000;
      const created = now + offset;
      const session = rawSession(`new-${status}-${offset}`, status, created, { updatedMs: created });
      const host = {
        serverId: `srv-${status}-${offset}`,
        label: "A",
        online: true,
        reachable: true,
        status: "ok",
        runningCount: status === "running" ? 1 : 0,
        running: status === "running" ? [{ weight: "heavy" }] : [],
        truncated: false,
        sessions: [session],
        telemetry: r3Signal(`srv-${status}-${offset}`, now),
      };
      const memory = scheduler.advanceObservationMemory(scheduler.createHostObservationMemory(), [host], now, null);
      const fb = scheduler.deriveObservedHostFeedback([session], now, { observationMemory: memory, serverId: host.serverId });
      assert.equal(fb.phase, "healthy", `${status}/${offset}: no penalty yet`);
      const ev = scheduler.evaluateElasticSchedule({ now, hosts: [host], observationMemory: memory }).hosts[0];
      assert.equal(ev.admitted, false, `${status}/${offset}: fresh session must be paced`);
      assert.equal(ev.elasticState, "warming", `${status}/${offset}`);
      assert.equal(ev.reason, "观察中(剩45s)", `${status}/${offset}: at least 45s from local first observation`);
    }
  }

  // Any previously unseen id settling after backoff expiry is in-flight until stable window reached.
  for (const status of ["initializing", "running", "idle"]) {
    for (const offset of [0, 9_000, 3_600_000]) {
      const now = T0 + 60_000;
      const failed = rawSession("prior-failure", "error", T0, { updatedMs: T0, lastError: "429" });
      const probe = rawSession(`unseen-${status}-${offset}`, status, now + offset, { updatedMs: now + offset });
      const sessions = [failed, probe];
      const host = { serverId: "srv-a", label: "A", online: true, reachable: true, status: "ok", runningCount: status === "initializing" ? 0 : 1, running: status === "running" || status === "initializing" ? [{ weight: "heavy" }] : [], truncated: false, sessions, telemetry: r3Signal("srv-a", now) };
      const memory = scheduler.advanceObservationMemory(scheduler.createHostObservationMemory(), [host], now, null);
      const fb = scheduler.deriveObservedHostFeedback(sessions, now, { observationMemory: memory, serverId: "srv-a" });
      assert.equal(fb.phase, "half_open", `${status}/${offset}`);
      assert.equal(fb.probeInFlight, true, `${status}/${offset}: any new unstable id occupies the single probe slot`);
    }
  }
});

/* --------------------------------------------------------------------------------------------- */
/* O2-02: local agents.list pagination + short timeout; no undocumented follower activity        */
/* --------------------------------------------------------------------------------------------- */

function r3CpuFeed() {
  const counters = { busy: 100, idle: 900 };
  return {
    now: () => [{ model: "test-cpu", speed: 1000, times: { user: counters.busy, nice: 0, sys: 0, idle: counters.idle, irq: 0 } }],
    add(busyDelta, idleDelta) {
      counters.busy += busyDelta;
      counters.idle += idleDelta;
    },
  };
}

function r3Publisher({ feed, paseo, writes, extra = {} }) {
  let now = T0;
  const pub = telemetry.createHostTelemetryPublisher({
    serverId: "srv-target",
    transport: { async read() { return null; }, async write(api, signal) { writes.push({ at: now, signal }); return true; } },
    now: () => now,
    sampleCpuTimes: () => feed.now(),
    sampleMemory: async () => ({ availMemMB: 20_000, basis: "linux-memavailable", fallback: false }),
    getPaseo: () => paseo,
    getSettings: () => ({ hostRole: "interactive", paused: false }),
    ...extra,
  });
  return {
    pub,
    get now() { return now; },
    async step() {
      feed.add(30, 70);
      now += 15_000;
      return pub.sampleNow();
    },
  };
}

test("R123r3 O2-02: local Paseo activity listing follows pagination and uses a short bounded timeout with local running fallback", async () => {
  assert.equal(typeof telemetry.listLocalRunningSessionCount, "function", "paginated bounded local activity helper must exist");
  const calls = [];
  const pagedPaseo = {
    agents: {
      list: async (options) => {
        calls.push(options);
        const cursor = options?.page?.cursor;
        if (!cursor) {
          // Page 1 looks idle; only page 2 contains the real running session.
          return { entries: [{ agent: { id: "idle-first-page", status: "idle" } }], pageInfo: { hasMore: true, nextCursor: "page-2" } };
        }
        return { entries: [{ agent: { id: "run-page-2", status: "running" } }, { agent: { id: "init-page-2", status: "initializing" } }], pageInfo: { hasMore: false, nextCursor: null } };
      },
    },
  };
  const counted = await telemetry.listLocalRunningSessionCount(pagedPaseo, { timeoutMs: 200, pageLimit: 50, maxPages: 5 });
  assert.equal(counted, 2, "both paginated running/initializing sessions counted, idle ignored");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].page.limit, 50);
  assert.equal(calls[0].page.cursor, undefined);
  assert.equal(calls[1].page.cursor, "page-2");

  // Publisher uses the paginated count: working host suppresses the 45s idle heartbeat and sends 60s keepalive.
  const feed = r3CpuFeed();
  const writes = [];
  const h = r3Publisher({ feed, paseo: pagedPaseo, writes });
  await h.pub.sampleNow(); // baseline warm-up
  for (let i = 0; i < 4; i += 1) await h.step(); // ready publish at +60s
  assert.equal(writes.length, 1);
  const baselineAt = h.pub.lastPublished.sampledAt;
  const after = [];
  for (let i = 0; i < 4; i += 1) after.push(await h.step()); // +15,+30,+45,+60
  assert.equal(after[2].published, false, "+45s is suppressed because paginated real runningCount>0");
  assert.equal(writes.some((w) => w.at === baselineAt + 45_000), false);
  assert.equal(after[3].decision.reasons.includes("working_keepalive"), true);
  assert.equal(writes.some((w) => w.at === baselineAt + 60_000), true, "+60s working keepalive from page-2 real activity");
  h.pub.dispose();

  // Hanging list: direct helper returns undefined within the short timeout.
  const hanging = { agents: { list: () => new Promise(() => {}) } };
  const started = Date.now();
  const timedOut = await telemetry.listLocalRunningSessionCount(hanging, { timeoutMs: 25, pageLimit: 10, maxPages: 2 });
  const elapsed = Date.now() - started;
  assert.equal(timedOut, undefined);
  assert.ok(elapsed < 300, `timeout returns fast, took ${elapsed}ms`);

  // Publisher with hanging API falls back to locally observed turn activity within the short timeout.
  const feed2 = r3CpuFeed();
  const writes2 = [];
  const h2 = r3Publisher({ feed: feed2, paseo: hanging, writes: writes2, extra: { localActivityTimeoutMs: 25 } });
  h2.pub.onTurnStarted("locally-tracked-running");
  const withLimit = async (operation) => Promise.race([operation(), wait(500).then(() => "EXTERNAL_TIMEOUT")]);
  let r = await withLimit(() => h2.pub.sampleNow());
  assert.notEqual(r, "EXTERNAL_TIMEOUT", "baseline warmup must not block");
  for (let i = 0; i < 4; i += 1) {
    r = await withLimit(() => h2.step());
    assert.notEqual(r, "EXTERNAL_TIMEOUT", `sample ${i} must return within the short local activity timeout`);
  }
  assert.equal(r.published, true, "fourth real window publishes initial signal using timeout fallback");
  assert.equal(writes2.length, 1);
  h2.pub.dispose();
});

test("R123r3 O2-02: retired follower keepalive claim is removed from source and docs; work state is only real runningCount>0", () => {
  const source = readFileSync(join(root, "server", "host-telemetry.ts"), "utf8");
  assert.equal(/activeFollowers|hasActiveFollowers|getActiveFollowers/.test(source), false, "no public follower API is invented");
  for (const file of ["OVERVIEW.md", "CHANGELOG.md", "REQUIREMENTS.md"]) {
    const doc = readFileSync(join(root, file), "utf8");
    assert.equal(/activeFollowers|hasActiveFollowers|getActiveFollowers|活跃关注者|关注者保活/.test(doc), false, `${file} must not claim follower keepalive`);
  }
  // The remaining working gate only accepts explicit running count/activity.
  const base = r3Signal("srv-a", T0);
  const baseline = { sampledAt: base.sampledAt, state: base.state, netFreeMemBucketGB: base.netFreeMemBucketGB, cpuAvg60s: base.cpuAvg60s };
  assert.equal(telemetry.evaluateTelemetryDeadband({ signal: base, lastPublished: baseline, runningCount: 0 }).publish, false);
  assert.equal(telemetry.evaluateTelemetryDeadband({ signal: base, lastPublished: baseline, runningCount: 1 }).publish, false);
  assert.equal(telemetry.evaluateTelemetryDeadband({ signal: { ...base, sampledAt: T0 + 60_000 }, lastPublished: baseline, runningCount: 1 }).reasons.includes("working_keepalive"), true);
});
