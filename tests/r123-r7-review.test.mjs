import assert from "node:assert/strict";
import { test } from "node:test";
import * as telemetry from "../server/host-telemetry.ts";
import * as scheduler from "../server/elastic-scheduler.ts";
import * as transport from "../server/telemetry-transport.ts";
import { createHostLoadService } from "../server/host-load.ts";

/**
 * R123 r7 final close-out tests:
 *  - R6-01: fixed errorObservedAt anchor never slides backoffUntil right under repeated scans
 *    after controller clock rollback (-30s / -59s / -3h) or lagging target clocks; cold-start
 *    historical errors still fall back to clamped failureAt; error -> non-error -> error
 *    allocates a fresh errorEpoch and refreshes errorObservedAt.
 *  - W1: slowStartEpoch and errorEpoch are decoupled so a recovered slow-start session later
 *    erroring and returning to running never resurrects its settled slowStartAt debt.
 *  - S1: direct unit tests killing M1 (orderedObservedSessions eventEpoch ordering over lagging
 *    target createdAt + consumed slowStartEpoch fallback to seenEpoch) and M2 (witness
 *    eligibility gate seenEpoch > latestActiveFailureEpoch blocking wrongful reset()).
 *
 * Red baseline is commit 936d98367c945a6d86f905419138a5ffb1fa9701.
 */

const T0 = 1_970_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const SELF = "srv-self";
const SERVER = "srv-a";

function r7Signal(serverId, sampledAt) {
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

function r7Host(sessions, now) {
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
    telemetry: r7Signal(SERVER, now - 1000),
  };
}

function scanMemory(memory, sessions, now) {
  return scheduler.advanceObservationMemory(memory, [{ serverId: SERVER, sessions }], now, null);
}

function feedbackAt(sessions, memory, now) {
  return scheduler.deriveObservedHostFeedback(sessions, now, { observationMemory: memory, serverId: SERVER });
}

function evalAt(sessions, memory, now) {
  return scheduler.evaluateElasticSchedule({ now, hosts: [r7Host(sessions, now)], observationMemory: memory }).hosts[0];
}

/** slow-one slow at T0+19s, running T0+25s; healthy-probe seen T0+64s, stable recovery T0+69s. */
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

function createR7Harness(startNow, serverId = SERVER, label = "A桌机") {
  let now = startNow;
  let agents = [];
  let signal = r7Signal(serverId, now - 1000);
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
      signal = r7Signal(serverId, next - 1000);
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
/* R6-01 pure: rollback -30s/-59s/-3h repeated scans never slide backoffUntil + lagging/cold/re-error */
/* --------------------------------------------------------------------------------------------- */

test("R123r7 R6-01 pure: rollback -30s/-59s/-3h repeated scans keep lastFailureAt and backoffUntil locked and enter half_open at exact +45s", () => {
  const modes = [
    { name: "-30s", rolledNow: T0 + 39_000 },
    { name: "-59s", rolledNow: T0 + 10_000 },
    { name: "-3h", rolledNow: T0 + 69_000 - 3 * 3_600_000 },
  ];
  const backingOffOffsets = [0, 1_000, 10_000, 30_000, 44_999];

  for (const mode of modes) {
    const { memory: recovered, slowRun, probe } = buildRecoveredMemory();
    const newErr = rawSession("new-err-after-rollback", "error", T0 + 80_000, { updatedMs: T0 + 80_000, lastError: "HTTP 429" });
    const expectedUntil = mode.rolledNow + 45_000;

    // 1. Feedback fold with witness still present: deadline must stay pinned to rolledNow + 45s.
    let memWithWitness = recovered;
    for (const offset of backingOffOffsets) {
      const t = mode.rolledNow + offset;
      memWithWitness = scanMemory(memWithWitness, [slowRun, probe, newErr], t);
      assert.equal(memWithWitness.hosts[SERVER]["new-err-after-rollback"].errorObservedAt, mode.rolledNow, `${mode.name} +${offset}ms anchor fixed`);
      const fb = feedbackAt([slowRun, probe, newErr], memWithWitness, t);
      assert.equal(fb.consecutiveDegradations, 1, `${mode.name} +${offset}ms failures`);
      assert.equal(fb.lastFailureAt, mode.rolledNow, `${mode.name} +${offset}ms lastFailureAt never slides`);
      assert.equal(fb.backoffUntil, expectedUntil, `${mode.name} +${offset}ms backoffUntil never slides`);
      assert.equal(fb.phase, "backing_off", `${mode.name} +${offset}ms still backing_off`);
    }
    const t45 = mode.rolledNow + 45_000;
    memWithWitness = scanMemory(memWithWitness, [slowRun, probe, newErr], t45);
    const fb45 = feedbackAt([slowRun, probe, newErr], memWithWitness, t45);
    assert.equal(fb45.lastFailureAt, mode.rolledNow, `${mode.name} +45s lastFailureAt`);
    assert.equal(fb45.backoffUntil, expectedUntil, `${mode.name} +45s backoffUntil`);
    assert.equal(fb45.phase, "half_open", `${mode.name} +45s enters half_open on exact millisecond`);
    assert.equal(fb45.halfOpen, true, `${mode.name} +45s halfOpen=true`);

    // 2. Full schedule evaluation (archived prior sessions so pacing does not mask half_open admission).
    let memEval = recovered;
    for (const offset of backingOffOffsets) {
      const t = mode.rolledNow + offset;
      memEval = scanMemory(memEval, [newErr], t);
      const ev = evalAt([newErr], memEval, t);
      assert.equal(ev.elasticState, "backing_off", `${mode.name} eval +${offset}ms backing_off`);
      assert.equal(ev.admitted, false, `${mode.name} eval +${offset}ms not admitted`);
    }
    memEval = scanMemory(memEval, [newErr], t45);
    const ev45 = evalAt([newErr], memEval, t45);
    assert.equal(ev45.elasticState, "half_open", `${mode.name} eval +45s half_open`);
    assert.equal(ev45.admitted, true, `${mode.name} eval +45s admitted=true`);
  }

  // Normal clock + lagging target (-100s behindErr): repeated scans keep T0+125s fixed and admit at T0+125s.
  const { memory: recNormal, slowRun, probe } = buildRecoveredMemory();
  const behindErr = rawSession("behind-err", "error", T0 - 20_000, { updatedMs: T0 - 20_000, lastError: "HTTP 429" });
  let mLag = recNormal;
  for (const offset of backingOffOffsets) {
    const t = T0 + 80_000 + offset;
    mLag = scanMemory(mLag, [slowRun, probe, behindErr], t);
    const fb = feedbackAt([slowRun, probe, behindErr], mLag, t);
    assert.equal(fb.lastFailureAt, T0 + 80_000, `lagging +${offset}ms anchor fixed`);
    assert.equal(fb.backoffUntil, T0 + 125_000, `lagging +${offset}ms until fixed`);
    assert.equal(fb.phase, "backing_off", `lagging +${offset}ms backing_off`);
  }
  mLag = scanMemory(mLag, [slowRun, probe, behindErr], T0 + 125_000);
  const evLag45 = evalAt([slowRun, probe, behindErr], mLag, T0 + 125_000);
  assert.equal(evLag45.elasticState, "half_open");
  assert.equal(evLag45.admitted, true);

  // Cold start 3h-old error: errorObservedAt stays null -> falls back to failureAt, never penalized 45s.
  const oldErr = rawSession("cold-old-err", "error", T0 - 3 * 3_600_000, { updatedMs: T0 - 3 * 3_600_000, lastError: "HTTP 429" });
  const mCold = scanMemory(scheduler.createHostObservationMemory(), [oldErr], T0);
  assert.equal(mCold.hosts[SERVER]["cold-old-err"].errorObservedAt, null);
  const fbCold = feedbackAt([oldErr], mCold, T0);
  assert.equal(fbCold.lastFailureAt, T0 - 3 * 3_600_000);
  assert.equal(fbCold.backoffUntil, T0 - 3 * 3_600_000 + 45_000);
  assert.equal(fbCold.phase, "half_open");

  // Re-error transition: error -> running -> error refreshes errorObservedAt and allocates a fresh errorEpoch.
  const baseWarm = rawSession("base-warm", "running", T0 - 60_000, { updatedMs: T0 - 60_000 });
  let mRe = scanMemory(scheduler.createHostObservationMemory(), [baseWarm], T0);
  const flappyErr1 = rawSession("flappy", "error", T0 + 10_000, { updatedMs: T0 + 10_000, lastError: "HTTP 429" });
  mRe = scanMemory(mRe, [baseWarm, flappyErr1], T0 + 10_000);
  const firstErrEpoch = mRe.hosts[SERVER].flappy.errorEpoch;
  assert.equal(mRe.hosts[SERVER].flappy.errorObservedAt, T0 + 10_000);
  assert.ok(Number.isInteger(firstErrEpoch) && firstErrEpoch > 0);
  const flappyRun = rawSession("flappy", "running", T0 + 10_000, { updatedMs: T0 + 20_000 });
  mRe = scanMemory(mRe, [baseWarm, flappyRun], T0 + 20_000);
  const flappyErr2 = rawSession("flappy", "error", T0 + 10_000, { updatedMs: T0 + 20_000, lastError: "HTTP 429" });
  mRe = scanMemory(mRe, [baseWarm, flappyErr2], T0 + 70_000);
  assert.ok(mRe.hosts[SERVER].flappy.errorEpoch > firstErrEpoch, "re-entering error allocates a fresh errorEpoch");
  assert.equal(mRe.hosts[SERVER].flappy.errorObservedAt, T0 + 70_000, "re-entering error refreshes errorObservedAt");
  const fbRe = feedbackAt([baseWarm, flappyErr2], mRe, T0 + 70_000);
  assert.equal(fbRe.lastFailureAt, T0 + 70_000);
  assert.equal(fbRe.backoffUntil, T0 + 115_000);
  assert.equal(fbRe.phase, "backing_off");
});

/* --------------------------------------------------------------------------------------------- */
/* R6-01 service: real HostLoadService repeated scans across -30s / -59s / -3h rollback          */
/* --------------------------------------------------------------------------------------------- */

test("R123r7 R6-01 service: HostLoadService repeated scans after -30s/-59s/-3h rollback keep backoffUntil fixed and admit half_open at exact +45s", async () => {
  const modes = [
    { name: "-30s", rolledNow: T0 + 39_000 },
    { name: "-59s", rolledNow: T0 + 10_000 },
    { name: "-3h", rolledNow: T0 + 69_000 - 3 * 3_600_000 },
  ];
  const expectedBackingOff = [
    { offset: 0, remainingSec: 45 },
    { offset: 1_000, remainingSec: 44 },
    { offset: 10_000, remainingSec: 35 },
    { offset: 30_000, remainingSec: 15 },
    { offset: 44_999, remainingSec: 1 },
  ];

  for (const mode of modes) {
    const slowInit = rawSession("slow-one", "initializing", T0, { updatedMs: T0 });
    const slowRun = rawSession("slow-one", "running", T0, { updatedMs: T0 + 25_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
    const probe = rawSession("healthy-probe", "running", T0 + 64_000, { updatedMs: T0 + 64_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
    const h = createR7Harness(T0);

    h.setNow(T0 + 19_000);
    h.setAgents([slowInit]);
    await h.scan();
    h.setNow(T0 + 25_000);
    h.setAgents([slowRun]);
    await h.scan();
    h.setNow(T0 + 64_000);
    h.setAgents([slowRun, probe]);
    await h.scan();
    h.setNow(T0 + 69_000);
    h.setAgents([slowRun, probe]);
    await h.scan();
    const cleared = h.service.getObservationMemory().hostEpochs[SERVER].clearedFailureEpoch;
    assert.ok(cleared > 0, `${mode.name}: recovery watermark established`);

    // Roll back controller clock; prior sessions archived, brand-new future-stamped error arrives.
    const newErr = rawSession("new-err-after-rollback", "error", T0 + 80_000, { updatedMs: T0 + 80_000, lastError: "HTTP 429" });
    for (const step of expectedBackingOff) {
      const t = mode.rolledNow + step.offset;
      h.setNow(t);
      h.setAgents([newErr]);
      const snap = await h.scan();
      const host = snap.hosts[0];
      assert.equal(host.elasticState, "backing_off", `${mode.name} +${step.offset}ms state`);
      assert.equal(host.admitted, false, `${mode.name} +${step.offset}ms admitted=false`);
      assert.equal(host.reason, `退避中(429,剩${step.remainingSec}s)`, `${mode.name} +${step.offset}ms countdown never stalls`);
      const mem = h.service.getObservationMemory();
      assert.equal(mem.hosts[SERVER]["new-err-after-rollback"].errorObservedAt, mode.rolledNow, `${mode.name} +${step.offset}ms anchor fixed`);
      const fb = feedbackAt([newErr], mem, t);
      assert.equal(fb.lastFailureAt, mode.rolledNow, `${mode.name} +${step.offset}ms lastFailureAt`);
      assert.equal(fb.backoffUntil, mode.rolledNow + 45_000, `${mode.name} +${step.offset}ms backoffUntil`);
    }

    const t45 = mode.rolledNow + 45_000;
    h.setNow(t45);
    h.setAgents([newErr]);
    const snap45 = await h.scan();
    assert.equal(snap45.hosts[0].elasticState, "half_open", `${mode.name} +45s half_open`);
    assert.equal(snap45.hosts[0].admitted, true, `${mode.name} +45s admitted=true`);
    assert.equal(h.service.getObservationMemory().hostEpochs[SERVER].clearedFailureEpoch, cleared, `${mode.name}: cleared epoch unchanged until new probe recovers`);
  }
});

/* --------------------------------------------------------------------------------------------- */
/* W1: slow-start -> recovered -> same session errors -> turns back to running (no slow zombie)  */
/* --------------------------------------------------------------------------------------------- */

test("R123r7 W1: slowStartEpoch and errorEpoch are decoupled so slow->recovered->error->running never resurrects settled slowStartAt", async () => {
  const { memory: recovered, slowRun, probe } = buildRecoveredMemory();
  const slowEpoch = recovered.hosts[SERVER]["slow-one"].slowStartEpoch;
  const clearedAtRecovery = recovered.hostEpochs[SERVER].clearedFailureEpoch;
  assert.ok(Number.isInteger(slowEpoch) && slowEpoch > 0, "slowStartEpoch allocated on first slow detection");
  assert.equal(recovered.hosts[SERVER]["slow-one"].errorEpoch, null, "no errorEpoch before any error");
  assert.equal(clearedAtRecovery, slowEpoch, "recovery clears slowStartEpoch");

  // T0+80s: slow-one itself hits 429 -> must serve normal 45s backoff without touching slowStartEpoch.
  const slowErr = rawSession("slow-one", "error", T0, { updatedMs: T0 + 80_000, lastError: "HTTP 429" });
  const m80 = scanMemory(recovered, [slowErr, probe], T0 + 80_000);
  const errEntry = m80.hosts[SERVER]["slow-one"];
  assert.equal(errEntry.slowStartEpoch, slowEpoch, "error transition must never overwrite slowStartEpoch");
  assert.ok(Number.isInteger(errEntry.errorEpoch) && errEntry.errorEpoch > clearedAtRecovery, "error transition allocates independent errorEpoch");
  const fb80 = feedbackAt([slowErr, probe], m80, T0 + 80_000);
  assert.equal(fb80.consecutiveDegradations, 1);
  assert.equal(fb80.backoffMs, 45_000);
  assert.equal(fb80.backoffUntil, T0 + 125_000);
  assert.equal(fb80.phase, "backing_off");
  assert.equal(fb80.reason, "429");

  // T0+130s: slow-one returns to running (both with old witness present and without it):
  // old slowStartAt is already settled (slowStartEpoch <= clearedFailureEpoch) and must NEVER resurrect.
  const slowBackRunning = rawSession("slow-one", "running", T0, { updatedMs: T0 + 130_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  const m130WithWitness = scanMemory(m80, [slowBackRunning, probe], T0 + 130_000);
  assert.equal(m130WithWitness.hosts[SERVER]["slow-one"].slowStartEpoch, slowEpoch);
  const fb130WithWitness = feedbackAt([slowBackRunning, probe], m130WithWitness, T0 + 130_000);
  assert.equal(fb130WithWitness.consecutiveDegradations, 0, "settled slow debt must not resurrect with old witness present");
  assert.equal(fb130WithWitness.phase, "healthy");
  const ev130WithWitness = evalAt([slowBackRunning, probe], m130WithWitness, T0 + 130_000);
  assert.equal(ev130WithWitness.elasticState, "open");
  assert.equal(ev130WithWitness.admitted, true);

  // Also without the old witness: still healthy/open (no zombie slow debt).
  const m130Alone = scanMemory(m80, [slowBackRunning], T0 + 130_000);
  const fb130Alone = feedbackAt([slowBackRunning], m130Alone, T0 + 130_000);
  assert.equal(fb130Alone.consecutiveDegradations, 0, "settled slow debt must not resurrect when slow-one is alone");
  assert.equal(fb130Alone.phase, "healthy");

  // End-to-end via HostLoadService: same lifecycle yields healthy/open at T0+130s.
  const slowInit = rawSession("slow-one", "initializing", T0, { updatedMs: T0 });
  const h = createR7Harness(T0);
  h.setNow(T0 + 19_000);
  h.setAgents([slowInit]);
  await h.scan();
  h.setNow(T0 + 25_000);
  h.setAgents([slowRun]);
  await h.scan();
  h.setNow(T0 + 64_000);
  h.setAgents([slowRun, probe]);
  await h.scan();
  h.setNow(T0 + 69_000);
  h.setAgents([slowRun, probe]);
  await h.scan();
  h.setNow(T0 + 80_000);
  h.setAgents([slowErr, probe]);
  const s80 = await h.scan();
  assert.equal(s80.hosts[0].elasticState, "backing_off");
  assert.equal(s80.hosts[0].reason, "退避中(429,剩45s)");
  h.setNow(T0 + 130_000);
  h.setAgents([slowBackRunning, probe]);
  const s130 = await h.scan();
  assert.equal(s130.hosts[0].elasticState, "open", "HostLoadService stays healthy/open without reviving old slow debt");
  assert.equal(s130.hosts[0].admitted, true);
});

/* --------------------------------------------------------------------------------------------- */
/* S1 M1: direct unit test of orderedObservedSessions killing eventEpoch ordering mutations      */
/* --------------------------------------------------------------------------------------------- */

test("R123r7 S1 M1: orderedObservedSessions orders strictly by eventEpoch over lagging target createdAt and falls back to seenEpoch for consumed slow debt", () => {
  const olderWitness = rawSession("older-witness", "running", T0 + 64_000, { updatedMs: T0 + 64_000 });
  const newerLaggingErr = rawSession("newer-lagging-err", "error", T0 - 20_000, { updatedMs: T0 - 20_000, lastError: "HTTP 429" });
  const entries = {
    "older-witness": {
      firstObservedAt: T0 + 64_000,
      firstSeenLocalAt: T0 + 64_000,
      lastSeenAt: T0 + 80_000,
      status: "running",
      statusSince: T0 + 64_000,
      stableSince: T0 + 64_000,
      slowStartAt: null,
      slowStartLastObservedAt: null,
      slowStartDurationMs: null,
      seenEpoch: 3,
      failureEpoch: null,
      slowStartEpoch: null,
      errorEpoch: null,
      errorObservedAt: null,
    },
    "newer-lagging-err": {
      firstObservedAt: T0 + 80_000,
      firstSeenLocalAt: T0 + 80_000,
      lastSeenAt: T0 + 80_000,
      status: "error",
      statusSince: T0 + 80_000,
      stableSince: null,
      slowStartAt: null,
      slowStartLastObservedAt: null,
      slowStartDurationMs: null,
      seenEpoch: 4,
      failureEpoch: 5,
      slowStartEpoch: null,
      errorEpoch: 5,
      errorObservedAt: T0 + 80_000,
    },
  };

  // Both input orders must put older-witness (eventEpoch=3) before newer-lagging-err (eventEpoch=5)
  // even though newer-lagging-err has a target createdAt 84s earlier (kills M1 fallback-to-createdAt mutation).
  for (const input of [
    [newerLaggingErr, olderWitness],
    [olderWitness, newerLaggingErr],
  ]) {
    const ordered = scheduler.orderedObservedSessions(input, T0 + 80_000, entries);
    assert.deepEqual(
      ordered.map((item) => item.id),
      ["older-witness", "newer-lagging-err"],
    );
    assert.equal(ordered[0].eventEpoch, 3);
    assert.equal(ordered[1].eventEpoch, 5);
    assert.ok(ordered[0].createdAt > ordered[1].createdAt, "eventEpoch ordering strictly overrides lagging target createdAt");
  }

  // Stateless mode (no memory entries) keeps the original createdAt tie-break with eventEpoch=null.
  const stateless = scheduler.orderedObservedSessions([olderWitness, newerLaggingErr], T0 + 80_000, null);
  assert.deepEqual(
    stateless.map((item) => item.id),
    ["newer-lagging-err", "older-witness"],
  );
  assert.equal(stateless[0].eventEpoch, null);
  assert.equal(stateless[1].eventEpoch, null);

  // W1 eventEpoch rule: when slow-one's slowStartEpoch is consumed (<= clearedFailureEpoch) and it
  // previously had a later errorEpoch=4, running status uses seenEpoch=1 (not 2 or 4).
  const slowBackRunning = rawSession("slow-one", "running", T0 + 90_000, { updatedMs: T0 + 130_000 });
  const w1Entries = {
    "slow-one": {
      firstObservedAt: T0 + 19_000,
      firstSeenLocalAt: T0 + 19_000,
      lastSeenAt: T0 + 130_000,
      status: "running",
      statusSince: T0 + 130_000,
      stableSince: T0 + 130_000,
      slowStartAt: T0 + 19_000,
      slowStartLastObservedAt: T0 + 19_000,
      slowStartDurationMs: 19_000,
      seenEpoch: 1,
      failureEpoch: 4,
      slowStartEpoch: 2,
      errorEpoch: 4,
      errorObservedAt: T0 + 80_000,
    },
    "older-witness": entries["older-witness"],
  };
  const orderedAfterConsume = scheduler.orderedObservedSessions([olderWitness, slowBackRunning], T0 + 130_000, w1Entries, 2);
  assert.deepEqual(
    orderedAfterConsume.map((item) => item.id),
    ["slow-one", "older-witness"],
    "consumed slow-start running session uses seenEpoch=1, not stale slowStartEpoch=2 or old errorEpoch=4",
  );
  assert.equal(orderedAfterConsume[0].eventEpoch, 1);
  assert.equal(orderedAfterConsume[1].eventEpoch, 3);
});

/* --------------------------------------------------------------------------------------------- */
/* S1 M2: controlled unit test killing witness eligibility gate seenEpoch > latestActiveFailureEpoch */
/* --------------------------------------------------------------------------------------------- */

test("R123r7 S1 M2: witness eligibility gate seenEpoch > latestActiveFailureEpoch blocks wrongful reset even when firstSeenAt >= until and stable window is met", () => {
  const errSession = rawSession("err-a", "error", T0, { updatedMs: T0, lastError: "HTTP 429" });
  const witnessSession = rawSession("old-witness", "running", T0 + 50_000, { updatedMs: T0 + 50_000 });
  const now = T0 + 60_000;

  // Boundary case: err-a has errorEpoch=5 (until = T0+45s); old-witness has firstSeenLocalAt = T0+50s >= until
  // AND stableFor = 10s >= 5s, AND eventEpoch tie (5 === 5) places old-witness AFTER err-a by createdAt,
  // so the ONLY guard preventing reset() is `entry.seenEpoch > latestActiveFailureEpoch` (5 > 5 is false).
  const blockedMemory = {
    hosts: {
      [SERVER]: {
        "err-a": {
          firstObservedAt: T0,
          firstSeenLocalAt: T0,
          lastSeenAt: T0,
          status: "error",
          statusSince: T0,
          stableSince: null,
          slowStartAt: null,
          slowStartLastObservedAt: null,
          slowStartDurationMs: null,
          seenEpoch: 4,
          failureEpoch: 5,
          slowStartEpoch: null,
          errorEpoch: 5,
          errorObservedAt: T0,
        },
        "old-witness": {
          firstObservedAt: T0 + 50_000,
          firstSeenLocalAt: T0 + 50_000,
          lastSeenAt: T0 + 50_000,
          status: "running",
          statusSince: T0 + 50_000,
          stableSince: T0 + 50_000,
          slowStartAt: null,
          slowStartLastObservedAt: null,
          slowStartDurationMs: null,
          seenEpoch: 5,
          failureEpoch: null,
          slowStartEpoch: null,
          errorEpoch: null,
          errorObservedAt: null,
        },
      },
    },
    hostEpochs: {
      [SERVER]: { nextEpoch: 5, clearedFailureEpoch: 0, initialized: true },
    },
  };

  const advancedBlocked = scanMemory(blockedMemory, [errSession, witnessSession], now);
  assert.equal(advancedBlocked.hosts[SERVER]["err-a"].errorEpoch, 5);
  assert.equal(advancedBlocked.hosts[SERVER]["old-witness"].errorEpoch, null);
  assert.equal(advancedBlocked.hostEpochs[SERVER].clearedFailureEpoch, 0, "seenEpoch === latestActiveFailureEpoch must NOT advance clearedFailureEpoch");
  const fbBlocked = feedbackAt([errSession, witnessSession], blockedMemory, now);
  assert.equal(fbBlocked.consecutiveDegradations, 1, "M2 gate must block wrongful reset when seenEpoch <= latestActiveFailureEpoch");
  assert.equal(fbBlocked.phase, "half_open");
  assert.equal(fbBlocked.lastFailureAt, T0);
  assert.equal(fbBlocked.backoffUntil, T0 + 45_000);

  // Control case: identical timestamps and stability, only bumping witness seenEpoch from 5 -> 6 (> 5)
  // satisfies the strict inequality and triggers reset() cleanly.
  const allowedMemory = structuredClone(blockedMemory);
  allowedMemory.hosts[SERVER]["old-witness"].seenEpoch = 6;
  allowedMemory.hostEpochs[SERVER].nextEpoch = 6;
  const advancedAllowed = scanMemory(allowedMemory, [errSession, witnessSession], now);
  assert.equal(advancedAllowed.hostEpochs[SERVER].clearedFailureEpoch, 5, "seenEpoch > latestActiveFailureEpoch advances clearedFailureEpoch");
  const fbAllowed = feedbackAt([errSession, witnessSession], allowedMemory, now);
  assert.equal(fbAllowed.consecutiveDegradations, 0);
  assert.equal(fbAllowed.phase, "healthy");
});
