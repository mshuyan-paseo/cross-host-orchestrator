import assert from "node:assert/strict";
import { test } from "node:test";
import * as telemetry from "../server/host-telemetry.ts";
import * as scheduler from "../server/elastic-scheduler.ts";
import * as transport from "../server/telemetry-transport.ts";
import { createHostLoadService } from "../server/host-load.ts";

/**
 * R123 r6 review close-out: monotonic integer causal epochs replace wall-clock causality.
 * Red baseline is commit e3eb833d85e0fe7e0206cfb6d67078baebbfafb9.
 *
 * R5-01: with the recovery witness still listed, a brand-new error whose target clock lags 100s
 * sorted before the witness by createdAt, was wiped by the witness reset(), and the pushed
 * recoveredAt then consumed it forever; it also never served a real 45s backoff.
 * R5-02: after a large controller clock rollback, a brand-new error's firstSeenLocalAt/failureAt
 * both fell below the old wall-clock watermark and were wrongly consumed.
 *
 * r6 model under test: per-host integer epochs (nextEpoch/clearedFailureEpoch/initialized in
 * hostEpochs; seenEpoch/failureEpoch/errorObservedAt per entry). Memory-mode folds sort by
 * eventEpoch = failureEpoch ?? seenEpoch; consumption is the pure integer test
 * failureEpoch <= clearedFailureEpoch; reset() requires the witness seenEpoch to be strictly
 * greater than every active failure epoch; hot new errors anchor a real 45s backoff at their
 * local observation time (errorObservedAt), cold-start historical errors keep the clamped target
 * timestamp. Cleared watermarks only advance when a real failures>0 -> reset() happens.
 */

const T0 = 1_970_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const SELF = "srv-self";
const ctrl = "ctrl-r6";
const SERVER = "srv-a";

function r6Signal(serverId, sampledAt) {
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

function r6Host(sessions, now) {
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
    telemetry: r6Signal(SERVER, now - 1000),
  };
}

function scanMemory(memory, sessions, now) {
  return scheduler.advanceObservationMemory(memory, [{ serverId: SERVER, sessions }], now, null);
}

function feedbackAt(sessions, memory, now) {
  return scheduler.deriveObservedHostFeedback(sessions, now, { observationMemory: memory, serverId: SERVER });
}

function evalAt(sessions, memory, now) {
  return scheduler.evaluateElasticSchedule({ now, hosts: [r6Host(sessions, now)], observationMemory: memory }).hosts[0];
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

/** Mutable-clock HostLoadService harness with one target host (same shape as r3/r4/r5). */
function createR6Harness(startNow, serverId = SERVER, label = "A桌机") {
  let now = startNow;
  let agents = [];
  let signal = r6Signal(serverId, now - 1000);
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
      signal = r6Signal(serverId, next - 1000);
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
/* R5-01: witness still listed + brand-new error whose target clock lags 100s                     */
/* --------------------------------------------------------------------------------------------- */

test("R123r6 R5-01: with the recovery witness still running, a lagging-clock brand-new error is never wiped/consumed and serves a real 45s backoff from its local observation", () => {
  const { memory, slowRun, probe } = buildRecoveredMemory();
  const clearedAtRecovery = memory.hostEpochs[SERVER].clearedFailureEpoch;
  assert.ok(clearedAtRecovery > 0, "recovery must persist a causal clearedFailureEpoch");
  const recoveredAt = memory.hostRecoveries[SERVER].recoveredAt;
  assert.equal(recoveredAt, T0 + 69_000);

  const behindErr = rawSession("behind-err", "error", T0 - 20_000, { updatedMs: T0 - 20_000, lastError: "HTTP 429" });
  const m80 = scanMemory(memory, [slowRun, probe, behindErr], T0 + 80_000);
  const probeEntry = m80.hosts[SERVER]["healthy-probe"];
  const behindEntry = m80.hosts[SERVER]["behind-err"];
  assert.ok(behindEntry.seenEpoch > probeEntry.seenEpoch, "causal order: the new error is strictly after the witness regardless of target createdAt");
  assert.ok(behindEntry.failureEpoch > clearedAtRecovery, "new failure epoch is above the cleared watermark");
  assert.equal(behindEntry.errorObservedAt, T0 + 80_000, "hot new error anchors its real backoff at local observation");

  const fb80 = feedbackAt([slowRun, probe, behindErr], m80, T0 + 80_000);
  assert.equal(fb80.consecutiveDegradations, 1, "only the new error counts; the witness must not wipe it");
  assert.equal(fb80.backoffMs, 45_000);
  assert.equal(fb80.backoffUntil, T0 + 125_000, "real 45s backoff from local observation T0+80s");
  assert.equal(fb80.lastFailureAt, T0 + 80_000);
  assert.equal(fb80.phase, "backing_off");
  assert.equal(fb80.reason, "429");
  const ev80 = evalAt([slowRun, probe, behindErr], m80, T0 + 80_000);
  assert.equal(ev80.admitted, false);
  assert.equal(ev80.elasticState, "backing_off");

  assert.equal(m80.hostEpochs[SERVER].clearedFailureEpoch, clearedAtRecovery, "no reset may raise the cleared epoch over the new failure");
  assert.equal(m80.hostRecoveries[SERVER].recoveredAt, recoveredAt, "recoveredAt must not be pushed to swallow the new error");
});

/* --------------------------------------------------------------------------------------------- */
/* R5-02: large controller rollback after recovery + brand-new error                              */
/* --------------------------------------------------------------------------------------------- */

test("R123r6 R5-02: after recovery, controller rollback -59s/-30s/-3h never consumes a brand-new error; it serves a real 45s backoff from the rolled-back now", () => {
  const modes = [
    { name: "-59s", rolledNow: T0 + 10_000 },
    { name: "-30s", rolledNow: T0 + 39_000 },
    { name: "-3h", rolledNow: T0 + 69_000 - 3 * 3_600_000 },
  ];
  for (const mode of modes) {
    const { memory, slowRun, probe } = buildRecoveredMemory();
    const cleared = memory.hostEpochs[SERVER].clearedFailureEpoch;
    const newErr = rawSession("new-err-after-rollback", "error", T0 + 80_000, { updatedMs: T0 + 80_000, lastError: "HTTP 429" });
    const m = scanMemory(memory, [slowRun, probe, newErr], mode.rolledNow);
    const entry = m.hosts[SERVER]["new-err-after-rollback"];
    assert.ok(entry.failureEpoch > cleared, `${mode.name}: new failure epoch must exceed the cleared watermark`);
    assert.equal(entry.errorObservedAt, mode.rolledNow, `${mode.name}: hot error anchors at the current local now`);
    const fb = feedbackAt([slowRun, probe, newErr], m, mode.rolledNow);
    assert.equal(fb.consecutiveDegradations, 1, `${mode.name}: brand-new error must count`);
    assert.equal(fb.backoffMs, 45_000, mode.name);
    assert.equal(fb.backoffUntil, mode.rolledNow + 45_000, `${mode.name}: real 45s from rolled-back now`);
    assert.equal(fb.phase, "backing_off", mode.name);
    const ev = evalAt([slowRun, probe, newErr], m, mode.rolledNow);
    assert.equal(ev.admitted, false, mode.name);
    assert.equal(ev.elasticState, "backing_off", mode.name);
    assert.equal(m.hostEpochs[SERVER].clearedFailureEpoch, cleared, `${mode.name}: no wrongful watermark advance`);
  }
});

/* --------------------------------------------------------------------------------------------- */
/* Old witness never repeatedly pushes the recovery state                                         */
/* --------------------------------------------------------------------------------------------- */

test("R123r6 recovery stability: repeated normal scans with the witness present and no new failures keep clearedFailureEpoch/recoveredAt unchanged", () => {
  const { memory, slowRun, probe } = buildRecoveredMemory();
  const epoch0 = memory.hostEpochs[SERVER].clearedFailureEpoch;
  const recovery0 = structuredClone(memory.hostRecoveries[SERVER]);
  let m = memory;
  for (const now of [T0 + 80_000, T0 + 90_000, T0 + 100_000]) {
    m = scanMemory(m, [slowRun, probe], now);
    assert.equal(m.hostEpochs[SERVER].clearedFailureEpoch, epoch0, `now=${now - T0}ms cleared epoch stable`);
    assert.deepEqual(m.hostRecoveries[SERVER], recovery0, `now=${now - T0}ms compat watermark stable`);
    const fb = feedbackAt([slowRun, probe], m, now);
    assert.equal(fb.phase, "healthy");
    assert.equal(fb.consecutiveDegradations, 0);
  }
});

/* --------------------------------------------------------------------------------------------- */
/* Cold-start historical errors are not freshly punished; hot new errors are                      */
/* --------------------------------------------------------------------------------------------- */

test("R123r6 cold start: a 3h-old error already listed on the first scan keeps errorObservedAt=null and its clamped target deadline; the same error newly appearing on a hot host anchors a real 45s backoff", () => {
  const oldErr = rawSession("old-err", "error", T0 - 3 * 3_600_000, { updatedMs: T0 - 3 * 3_600_000, lastError: "HTTP 429" });
  const cold = scanMemory(scheduler.createHostObservationMemory(), [oldErr], T0);
  const coldEntry = cold.hosts[SERVER]["old-err"];
  assert.equal(coldEntry.errorObservedAt, null, "cold-start historical error must not be re-anchored to now");
  assert.equal(cold.hostEpochs[SERVER].initialized, true, "host baseline established after the first scan");
  const fbCold = feedbackAt([oldErr], cold, T0);
  assert.equal(fbCold.consecutiveDegradations, 1);
  assert.equal(fbCold.lastFailureAt, T0 - 3 * 3_600_000);
  assert.equal(fbCold.backoffUntil, T0 - 3 * 3_600_000 + 45_000, "no fresh 45s punishment from now for a 3h-old cold error");
  assert.equal(fbCold.phase, "half_open", "the old deadline is long expired");

  const warm = rawSession("warm", "running", T0 - 10_000, { updatedMs: T0 - 10_000 });
  let hot = scanMemory(scheduler.createHostObservationMemory(), [warm], T0 - 10_000);
  hot = scanMemory(hot, [rawSession("warm", "running", T0 - 10_000, { updatedMs: T0 }), oldErr], T0);
  const hotEntry = hot.hosts[SERVER]["old-err"];
  assert.equal(hotEntry.errorObservedAt, T0, "hot newly-appearing error anchors at local now");
  const fbHot = feedbackAt([warm, oldErr], hot, T0);
  assert.equal(fbHot.consecutiveDegradations, 1);
  assert.equal(fbHot.backoffUntil, T0 + 45_000);
  assert.equal(fbHot.phase, "backing_off");
});

/* --------------------------------------------------------------------------------------------- */
/* Epoch monotonicity / immutability across transitions and rollback                              */
/* --------------------------------------------------------------------------------------------- */

test("R123r6 epoch invariants: seenEpoch is immutable, failureEpoch survives slow->running, the per-host counter never decreases under rollback, and new failures always land above the cleared epoch", () => {
  const slowInit = rawSession("slow-one", "initializing", T0, { updatedMs: T0 });
  const slowRun = rawSession("slow-one", "running", T0, { updatedMs: T0 + 25_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  const probe = rawSession("healthy-probe", "running", T0 + 64_000, { updatedMs: T0 + 64_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  let memory = scheduler.createHostObservationMemory();
  memory = scanMemory(memory, [slowInit], T0 + 19_000);
  const slowSeen = memory.hosts[SERVER]["slow-one"].seenEpoch;
  const slowFailure = memory.hosts[SERVER]["slow-one"].failureEpoch;
  assert.ok(Number.isInteger(slowSeen) && slowSeen >= 1);
  assert.ok(Number.isInteger(slowFailure) && slowFailure > slowSeen, "first slow detection allocates a fresh failure epoch");
  const counter1 = memory.hostEpochs[SERVER].nextEpoch;

  memory = scanMemory(memory, [slowRun], T0 + 25_000);
  assert.equal(memory.hosts[SERVER]["slow-one"].seenEpoch, slowSeen, "seenEpoch never changes");
  assert.equal(memory.hosts[SERVER]["slow-one"].failureEpoch, slowFailure, "failureEpoch preserved across slow->running");

  memory = scanMemory(memory, [slowRun, probe], T0 + 64_000);
  const probeSeen = memory.hosts[SERVER]["healthy-probe"].seenEpoch;
  assert.ok(probeSeen > slowSeen);
  assert.equal(memory.hosts[SERVER]["healthy-probe"].failureEpoch, null);
  memory = scanMemory(memory, [slowRun, probe], T0 + 69_000);
  const cleared = memory.hostEpochs[SERVER].clearedFailureEpoch;
  assert.equal(cleared, slowFailure, "recovery clears exactly the active failure epoch");

  // Rollback: a brand-new error still gets strictly greater epochs; the counter never decreases.
  const newErr = rawSession("new-err", "error", T0 + 80_000, { updatedMs: T0 + 80_000, lastError: "HTTP 429" });
  memory = scanMemory(memory, [slowRun, probe, newErr], T0 + 10_000);
  assert.ok(memory.hostEpochs[SERVER].nextEpoch > counter1, "per-host counter monotonic under rollback");
  const newEntry = memory.hosts[SERVER]["new-err"];
  assert.ok(newEntry.seenEpoch > probeSeen);
  assert.ok(newEntry.failureEpoch > cleared, "new failure epoch above cleared watermark");
  assert.equal(memory.hosts[SERVER]["slow-one"].seenEpoch, slowSeen);
  assert.equal(memory.hosts[SERVER]["healthy-probe"].seenEpoch, probeSeen);
  assert.equal(memory.hostEpochs[SERVER].clearedFailureEpoch, cleared, "no reset happened, watermark stable");
});

/* --------------------------------------------------------------------------------------------- */
/* End-to-end: HostLoadService under R5-01 and R5-02                                              */
/* --------------------------------------------------------------------------------------------- */

test("R123r6 service end-to-end: HostLoadService keeps a real 45s backing_off for a lagging-clock new error with the witness present, and for a new error after a large rollback", async () => {
  const slowInit = rawSession("slow-one", "initializing", T0, { updatedMs: T0 });
  const slowRun = rawSession("slow-one", "running", T0, { updatedMs: T0 + 25_000, labels: { "paseo.parent-agent-id": ctrl, "cross-host-orchestrator.task-weight": "heavy" } });
  const probe = rawSession("healthy-probe", "running", T0 + 64_000, { updatedMs: T0 + 64_000, labels: { "cross-host-orchestrator.task-weight": "heavy" } });
  const h = createR6Harness(T0);
  h.setNow(T0 + 19_000);
  h.setAgents([slowInit]);
  const s1 = await h.scan();
  assert.match(s1.hosts[0].reason, /^退避中\(上次启动19s,剩45s\)$/);
  h.setNow(T0 + 25_000);
  h.setAgents([slowRun]);
  const s2 = await h.scan();
  assert.match(s2.hosts[0].reason, /^退避中\(上次启动19s,剩39s\)$/);
  h.setNow(T0 + 64_000);
  h.setAgents([slowRun, probe]);
  const s3 = await h.scan();
  assert.equal(s3.hosts[0].elasticState, "half_open");
  assert.equal(s3.hosts[0].admitted, false);
  h.setNow(T0 + 69_000);
  const s4 = await h.scan();
  assert.equal(s4.hosts[0].elasticState, "warming");
  const mem = h.service.getObservationMemory();
  const cleared = mem.hostEpochs[SERVER].clearedFailureEpoch;
  assert.ok(cleared > 0);
  const recoveredAt = mem.hostRecoveries[SERVER].recoveredAt;
  assert.equal(recoveredAt, T0 + 69_000);

  // R5-01: witness still running, brand-new error with target clock 100s behind.
  const behindErr = rawSession("behind-err", "error", T0 - 20_000, { updatedMs: T0 - 20_000, lastError: "HTTP 429" });
  h.setNow(T0 + 80_000);
  h.setAgents([slowRun, probe, behindErr]);
  const s5 = await h.scan();
  assert.equal(s5.hosts[0].admitted, false, `lagging new error must back off: ${s5.hosts[0].elasticState} ${s5.hosts[0].reason}`);
  assert.equal(s5.hosts[0].elasticState, "backing_off");
  assert.match(s5.hosts[0].reason, /^退避中\(429,剩45s\)$/);
  const mem5 = h.service.getObservationMemory();
  assert.equal(mem5.hostEpochs[SERVER].clearedFailureEpoch, cleared);
  assert.equal(mem5.hostRecoveries[SERVER].recoveredAt, recoveredAt);

  // R5-02: large rollback, brand-new error (future target timestamp clamped to rolled-back now).
  const newErr = rawSession("new-err-after-rollback", "error", T0 + 80_000, { updatedMs: T0 + 80_000, lastError: "HTTP 429" });
  h.setNow(T0 + 10_000);
  h.setAgents([slowRun, probe, newErr]);
  const s6 = await h.scan();
  assert.equal(s6.hosts[0].admitted, false, `rollback new error must back off: ${s6.hosts[0].elasticState} ${s6.hosts[0].reason}`);
  assert.equal(s6.hosts[0].elasticState, "backing_off");
  assert.match(s6.hosts[0].reason, /^退避中\(429,剩45s\)$/);
  assert.equal(h.service.getObservationMemory().hostEpochs[SERVER].clearedFailureEpoch, cleared);
});
