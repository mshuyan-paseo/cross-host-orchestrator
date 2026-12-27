import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildHostTelemetrySignal,
  getHostRoleProfile,
  HOST_ROLE_PROFILES,
  HOST_TELEMETRY_TIMING,
  hostTelemetrySignalSchema,
} from "../server/capacity-signal.ts";
import {
  advanceObservationMemory,
  computeRunningBufferMB,
  createHostObservationMemory,
  evaluateElasticSchedule,
  HOST_BACKOFF_BASE_MS,
  HOST_BACKOFF_MAX_MS,
  HOST_BACKOFF_SCHEDULE_MS,
  HOST_RESERVATION_TTL_MS,
  HOST_WARMUP_MS,
  PREFERRED_LIGHT_LOAD_CPU_MAX,
  TASK_CPU_CORES_BUFFER,
  TASK_MEMORY_BUFFER_MB,
} from "../server/elastic-scheduler.ts";
import { deriveOrchestratorHostStatus } from "../server/doorbell-scheduler.ts";
import { capacitySignalFromFacts, createHostLoadService } from "../server/host-load.ts";
import { createHostResourcesService } from "../server/host-resources.ts";
import { hostResourcesSnapshotSchema } from "../shared/host-resources.ts";
import { ORCHESTRATOR_CORE_RULES } from "../shared/prompt.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const T0 = 1_810_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const pct = (ratio) => `${Math.round(ratio * 100)}%`;

function signal(serverId, overrides = {}) {
  return buildHostTelemetrySignal({
    serverId,
    state: overrides.state ?? "open",
    role: overrides.role ?? "interactive",
    cpuCores: overrides.cpuCores ?? 8,
    cpuAvg60s: overrides.cpuAvg60s ?? 0.1,
    availMemMB: overrides.availMemMB ?? 32_768,
    sampledAt: overrides.sampledAt ?? T0,
  });
}

function session(id, status, createdAtMs, extra = {}) {
  return {
    id,
    status,
    createdAt: iso(createdAtMs),
    updatedAt: iso(extra.updatedAtMs ?? createdAtMs),
    labels: {},
    ...extra,
  };
}

function host(serverId, overrides = {}) {
  return {
    serverId,
    label: overrides.label ?? serverId,
    online: overrides.online ?? true,
    reachable: overrides.reachable ?? true,
    status: overrides.status ?? "ok",
    runningCount: overrides.runningCount ?? 0,
    truncated: overrides.truncated ?? false,
    running: overrides.running,
    sessions: overrides.sessions,
    telemetry: "telemetry" in overrides ? overrides.telemetry : signal(serverId, overrides.signal ?? {}),
  };
}

function facts(serverId, overrides = {}) {
  return {
    serverId,
    hostname: `${serverId}-host`,
    platform: "linux",
    cpuCores: 8,
    cpuUsageRatio: 0.1,
    cpuUsedCores: 0.8,
    cpuPercent: 10,
    cpuReady: true,
    cpuAvg60s: 0.1,
    totalMemMB: 32_768,
    availMemMB: 8_192,
    usedMemMB: 24_576,
    memUsageRatio: 0.75,
    memPercent: 75,
    containerCapped: false,
    capacityState: "open",
    runningCount: 0,
    dshRunningCount: 0,
    sampledAt: T0,
    ...overrides,
  };
}

test("R178/R178P3 profiles: HOST_ROLE_PROFILES is the frozen single authority with symmetric alert/admit/stop marks and base/alert memory buffers", () => {
  assert.deepEqual(HOST_ROLE_PROFILES.interactive, { role: "interactive", alertCpuThreshold: 0.55, admitThreshold: 0.70, stopThreshold: 0.82, baseReserveMB: 3072, alertMemBufferMB: 2048 });
  assert.deepEqual(HOST_ROLE_PROFILES.worker, { role: "worker", alertCpuThreshold: 0.65, admitThreshold: 0.80, stopThreshold: 0.90, baseReserveMB: 2048, alertMemBufferMB: 2048 });
  assert.equal(Object.isFrozen(HOST_ROLE_PROFILES), true);
  assert.equal(Object.isFrozen(HOST_ROLE_PROFILES.interactive), true);
  assert.equal(Object.isFrozen(HOST_ROLE_PROFILES.worker), true);
  assert.equal(getHostRoleProfile(undefined), HOST_ROLE_PROFILES.interactive);
  assert.equal(getHostRoleProfile(null), HOST_ROLE_PROFILES.interactive);
  assert.equal(getHostRoleProfile("anything-else"), HOST_ROLE_PROFILES.interactive);
  assert.equal(getHostRoleProfile("worker"), HOST_ROLE_PROFILES.worker);
  assert.equal(PREFERRED_LIGHT_LOAD_CPU_MAX, HOST_ROLE_PROFILES.interactive.admitThreshold);

  const interactive = signal("srv-i", { role: "interactive" });
  const worker = signal("srv-w", { role: "worker" });
  assert.equal(interactive.baseReserveMB, 3072);
  assert.equal(worker.baseReserveMB, 2048);
  assert.equal(HOST_ROLE_PROFILES.interactive.baseReserveMB + HOST_ROLE_PROFILES.interactive.alertMemBufferMB, 5120);
  assert.equal(HOST_ROLE_PROFILES.worker.baseReserveMB + HOST_ROLE_PROFILES.worker.alertMemBufferMB, 4096);
  assert.equal(hostTelemetrySignalSchema.parse(interactive).baseReserveMB, 3072);
  assert.equal(interactive.cpuShortRatio, undefined, "legacy build input without short ratio omits the optional field");
});

test("R178 windows: task buffers are 256/512/1024 MB, warmup and reservation TTL are 20s, failure backoff and freshness stay intact", () => {
  assert.deepEqual(TASK_MEMORY_BUFFER_MB, { light: 256, normal: 512, heavy: 1024 });
  assert.equal(Object.isFrozen(TASK_MEMORY_BUFFER_MB), true);
  assert.equal(HOST_WARMUP_MS, 20_000);
  assert.equal(HOST_RESERVATION_TTL_MS, 20_000);
  assert.equal(HOST_RESERVATION_TTL_MS, HOST_WARMUP_MS);
  assert.deepEqual(HOST_BACKOFF_SCHEDULE_MS, [45_000, 90_000, 180_000, 300_000]);
  assert.equal(HOST_BACKOFF_BASE_MS, 45_000);
  assert.equal(HOST_BACKOFF_MAX_MS, 300_000);
  assert.equal(HOST_TELEMETRY_TIMING.ttlMs, 90_000);
  assert.equal(HOST_TELEMETRY_TIMING.maxFutureSkewMs, 5_000);
});

test("R178 static legacy running inputs: missing observation timestamps stay on the conservative startup-buffer path with new weights", () => {
  assert.equal(computeRunningBufferMB({ runningCount: 1, running: [{ weight: "normal" }] }), 512);
  assert.equal(computeRunningBufferMB({ runningCount: 1, running: ["normal"] }), 512);
  assert.equal(computeRunningBufferMB({ runningCount: 2, running: [{ weight: "light" }, { weight: "heavy" }] }), 256 + 1024);
  assert.equal(computeRunningBufferMB({ runningCount: 3, running: [{ weight: "light" }] }), 256 + 1024 + 1024);
  assert.equal(computeRunningBufferMB({ runningCount: 2, running: ["light", "heavy"] }), 256 + 1024);
  assert.equal(computeRunningBufferMB({ runningCount: 1, running: ["heavy"] }), 1024);
  assert.equal(computeRunningBufferMB({ runningCount: 0, running: [{ weight: "heavy" }] }), 0);
  // Sessions present without a usable createdAt also cannot prove maturity.
  assert.equal(computeRunningBufferMB({ runningCount: 1, running: [{ weight: "light" }], sessions: [{ id: "legacy", status: "running" }] }, { now: T0 }), 256);
});

test("R178/R178P3 linear warmup buffer: active sessions inside HOST_WARMUP_MS charge fractionally (100%→0%); mature steady sessions cost zero", () => {
  const now = T0 + 100_000;
  const freshLight = session("fresh-light", "running", now - 5_000, { weight: "light" });
  const freshNormal = session("fresh-normal", "initializing", now - 19_999, { weight: "normal" });
  const freshHeavy = session("fresh-heavy", "running", now - 19_999, { weight: "heavy" });
  const mature = session("mature", "running", now - 25_000, { weight: "heavy" });
  const approx = (actual, expected, eps = 1e-9) => assert.ok(Math.abs(actual - expected) < eps, `expected ${expected}, got ${actual}`);

  approx(computeRunningBufferMB({ runningCount: 1, running: [{ weight: "light" }], sessions: [freshLight] }, { now }), 192, 1e-9);
  approx(computeRunningBufferMB({ runningCount: 1, running: [{ weight: "normal" }], sessions: [freshNormal] }, { now }), 512 / 20_000);
  approx(computeRunningBufferMB({ runningCount: 1, running: [{ weight: "heavy" }], sessions: [freshHeavy] }, { now }), 1024 / 20_000);
  assert.equal(computeRunningBufferMB({ runningCount: 1, running: [{ weight: "heavy" }], sessions: [mature] }, { now }), 0);
  // Exact boundary: 20_000 ms served is already steady; one millisecond less is still linearly warming.
  assert.equal(computeRunningBufferMB({ runningCount: 1, sessions: [session("edge", "running", now - HOST_WARMUP_MS, { weight: "normal" })] }, { now }), 0);
  approx(computeRunningBufferMB({ runningCount: 1, sessions: [session("edge", "running", now - HOST_WARMUP_MS + 1, { weight: "normal" })] }, { now }), 512 / 20_000);
  // A future timestamp is clamped to now and remains at full weight.
  assert.equal(computeRunningBufferMB({ runningCount: 1, sessions: [session("future", "running", now + 60_000, { weight: "light" })] }, { now }), 256);

  // Mixed: mature heavy session is already accounted in availMemMB; fresh light at 5s keeps 75% weight.
  const mixed = evaluateElasticSchedule({
    now,
    taskWeight: "heavy",
    hosts: [
      host("srv-mixed", {
        runningCount: 2,
        running: [{ weight: "heavy" }, { weight: "light" }],
        sessions: [mature, freshLight],
        signal: { sampledAt: now, availMemMB: 32_768 },
      }),
    ],
  }).hosts[0];
  assert.equal(mixed.runningBufferMB, 192);
  assert.equal(mixed.pendingTaskBufferMB, 1024);
  approx(mixed.virtualCores, 0.1875 + 1);
  assert.equal(mixed.requiredMemMB, 3072 + 192 + 1024);
  assert.equal(mixed.elasticState, "open", "R178P3: residual warmup pacing never blocks the abundant zone");
  assert.equal(mixed.admitted, true);
  assert.equal(mixed.needCooldown, false);

  // Sessions-only input follows the same continuous rule.
  approx(computeRunningBufferMB({ runningCount: 1, sessions: [freshNormal] }, { now }), 512 / 20_000);
  assert.equal(computeRunningBufferMB({ runningCount: 1, sessions: [mature] }, { now }), 0);
});

test("R178/R178P3 memory gate: mature sessions charge zero, warming sessions charge linearly, hard floor and alert band stay distinct", () => {
  const now = T0 + 100_000;
  const matureHost = (availMemMB) =>
    host("srv-steady", {
      runningCount: 1,
      running: [{ weight: "heavy" }],
      sessions: [session("steady", "running", now - 30_000)],
      signal: { sampledAt: now, availMemMB },
    });
  const steadyExact = evaluateElasticSchedule({ now, taskWeight: "heavy", hosts: [matureHost(4096)] }).hosts[0];
  assert.equal(steadyExact.runningBufferMB, 0);
  assert.equal(steadyExact.pendingTaskBufferMB, 1024);
  assert.equal(steadyExact.requiredMemMB, 4096);
  assert.equal(steadyExact.projectedMemAvailMB, 3072);
  assert.equal(steadyExact.admitted, false, "strict > still rejects equality at the 3GB interactive hard floor");
  assert.equal(steadyExact.elasticState, "full");
  assert.equal(steadyExact.reason, "内存留底线(可用4.0GB/需要4.0GB，含基础保留3.0GB)");
  const steadyAlert = evaluateElasticSchedule({ now, taskWeight: "heavy", hosts: [matureHost(4097)] }).hosts[0];
  assert.equal(steadyAlert.projectedMemAvailMB, 3073);
  assert.equal(steadyAlert.elasticState, "warming", "just above the hard floor is inside the 3GB+2GB alert band");
  assert.equal(steadyAlert.inAlertZone, true);
  assert.equal(steadyAlert.admitted, false);
  const steadyAbove = evaluateElasticSchedule({ now, taskWeight: "heavy", hosts: [matureHost(3072 + 2048 + 1024 + 1)] }).hosts[0];
  assert.equal(steadyAbove.projectedMemAvailMB, 5121);
  assert.equal(steadyAbove.admitted, true);
  assert.equal(steadyAbove.elasticState, "open");
  assert.ok(Math.abs(steadyAbove.netFreeMemGB - (2048 + 1) / 1024) < 1e-9);

  const warmingHost = (availMemMB) =>
    host("srv-warm", {
      runningCount: 1,
      running: [{ weight: "light" }],
      sessions: [session("warming", "running", now - 5_000, { weight: "light" })],
      signal: { sampledAt: now, availMemMB },
    });
  const warming = evaluateElasticSchedule({ now, taskWeight: "normal", hosts: [warmingHost(3072 + 256 + 512 + 1)] }).hosts[0];
  assert.equal(warming.runningBufferMB, 192, "light 256MB × 75% remaining warmup");
  assert.equal(warming.pendingTaskBufferMB, 512);
  assert.ok(Math.abs(warming.virtualMemMB - 704) < 1e-9);
  assert.equal(warming.requiredMemMB, 3072 + 192 + 512);
  assert.equal(warming.projectedMemAvailMB, 3841 - 704);
  assert.equal(warming.elasticState, "warming", "projected memory below base+alert buffer = dynamic cooling");
  assert.equal(warming.inAlertZone, true);
  assert.equal(warming.admitted, false);
  assert.match(warming.reason, /^警惕区冷却中/);
});

test("R178/R178P3 observation memory: pacingServedMs drives continuous linear decay to zero at 20s; residual warmup never blocks the abundant zone", () => {
  const serverId = "srv-mem";
  const inputAt = (now, mono) => ({
    ...host(serverId, {
      runningCount: 1,
      running: [{ id: "s-fresh", weight: "heavy" }],
      sessions: [session("s-fresh", "running", T0)],
      signal: { sampledAt: now, availMemMB: 32_768 },
    }),
  });
  let memory = createHostObservationMemory();
  memory = advanceObservationMemory(memory, [inputAt(T0, 0)], T0, null, 0);
  const first = evaluateElasticSchedule({ now: T0, monotonicNow: 0, hosts: [inputAt(T0, 0)], observationMemory: memory }).hosts[0];
  assert.equal(first.runningBufferMB, 1024);
  assert.equal(first.requiredMemMB, 3072 + 1024 + 1024);
  assert.equal(first.elasticState, "open");
  assert.equal(first.admitted, true);

  const almost = T0 + HOST_WARMUP_MS - 1;
  const almostMono = HOST_WARMUP_MS - 1;
  memory = advanceObservationMemory(memory, [inputAt(almost, almostMono)], almost, null, almostMono);
  const stillWarming = evaluateElasticSchedule({ now: almost, monotonicNow: almostMono, hosts: [inputAt(almost, almostMono)], observationMemory: memory }).hosts[0];
  assert.ok(Math.abs(stillWarming.runningBufferMB - 1024 / 20_000) < 1e-12, `one ms remaining weighs 1/20000, got ${stillWarming.runningBufferMB}`);
  assert.ok(Math.abs(stillWarming.virtualCores - (1 + 1 / 20_000)) < 1e-12);
  assert.equal(stillWarming.elasticState, "open");
  assert.equal(stillWarming.admitted, true);
  assert.equal(stillWarming.needCooldown, false);

  const served = T0 + HOST_WARMUP_MS;
  const servedMono = HOST_WARMUP_MS;
  memory = advanceObservationMemory(memory, [inputAt(served, servedMono)], served, null, servedMono);
  const mature = evaluateElasticSchedule({ now: served, monotonicNow: servedMono, hosts: [inputAt(served, servedMono)], observationMemory: memory }).hosts[0];
  assert.equal(memory.hosts[serverId]["s-fresh"].pacingServedMs, HOST_WARMUP_MS);
  assert.equal(mature.runningBufferMB, 0);
  assert.equal(mature.requiredMemMB, 3072 + 1024);
  assert.equal(mature.admitted, true);

  // The exported pure helper accepts the already-advanced per-host entries as well.
  assert.equal(
    computeRunningBufferMB(
      { runningCount: 1, running: [{ id: "s-fresh", weight: "heavy" }], sessions: [session("s-fresh", "running", T0)] },
      { now: served, monotonicNow: servedMono, memoryEntries: memory.hosts[serverId] },
    ),
    0,
  );
});

test("R178 pending buffers: active reservations and the pending task still stack with the new weights on mature hosts and expire at 20s", () => {
  const now = T0 + 100_000;
  const hostInput = host("srv-pending", {
    runningCount: 1,
    running: [{ weight: "heavy" }],
    sessions: [session("old", "running", now - 30_000)],
    signal: { sampledAt: now, availMemMB: 32_768 },
  });
  const reservations = [
    { id: "r-normal", serverId: "srv-pending", taskWeight: "normal", claimedAt: now - 1_000, expiresAt: now + 19_000 },
    { id: "r-light", serverId: "srv-pending", taskWeight: "light", claimedAt: now - 1_000, expiresAt: now + 19_000 },
    { id: "r-heavy", serverId: "srv-pending", taskWeight: "heavy", claimedAt: now - 1_000, expiresAt: now + 19_000 },
  ];
  const evaluated = evaluateElasticSchedule({ now, taskWeight: "heavy", reservations, hosts: [hostInput] }).hosts[0];
  assert.equal(evaluated.runningBufferMB, 0);
  assert.equal(evaluated.pendingBufferMB, 512 + 256 + 1024);
  assert.equal(evaluated.pendingTaskBufferMB, 1024);
  assert.equal(evaluated.requiredMemMB, 3072 + 0 + (512 + 256 + 1024) + 1024);

  const edgeHost = host("srv-edge", { signal: { sampledAt: now, availMemMB: 32_000 } });
  const edgeReservation = { id: "r-edge", serverId: "srv-edge", taskWeight: "light", claimedAt: now, expiresAt: now + HOST_RESERVATION_TTL_MS };
  const justBefore = evaluateElasticSchedule({ now: now + HOST_RESERVATION_TTL_MS - 1, taskWeight: "normal", reservations: [edgeReservation], hosts: [edgeHost] }).hosts[0];
  assert.equal(justBefore.pendingBufferMB, 256);
  assert.equal(justBefore.pendingTaskBufferMB, 512);
  assert.equal(justBefore.requiredMemMB, 3072 + 256 + 512);
  const expired = evaluateElasticSchedule({ now: now + HOST_RESERVATION_TTL_MS, taskWeight: "normal", reservations: [edgeReservation], hosts: [edgeHost] }).hosts[0];
  assert.equal(expired.pendingBufferMB, 0);
  assert.equal(expired.requiredMemMB, 3072 + 512);
});

test("R178 role thresholds live only in evaluateHost: R188 removed the duplicate local deriveCapacityState short-window judge", async () => {
  const module = await import("../server/host-resources.ts");
  assert.equal("deriveCapacityState" in module, false, "no second short-window cruise/full judge remains in the collector");
  // The collector's legacy capacityState field is lifecycle-only: paused / controller / unknown
  // or open for every ready ordinary host, independent of instantaneous CPU or available memory.
  let now = 1_000;
  let sample = [{ times: { user: 0, nice: 0, sys: 0, irq: 0, idle: 1_000 } }];
  const service = createHostResourcesService({
    serverId: "srv-r188-lifecycle", hostname: "lifecycle", platform: "test", cpuCount: 8,
    cpuTimes: () => sample, now: () => now, totalmemBytes: () => 32 * 1024 ** 3, freememBytes: () => 2 * 1024 ** 3,
    getScheduling: () => ({ paused: false, role: "interactive", controller: false }),
  });
  sample = [{ times: { user: 950, nice: 0, sys: 0, irq: 0, idle: 1_050 } }];
  const hot = await service.getSnapshot();
  assert.equal(hot.cpuPercent, 95);
  assert.equal(hot.capacityState, "open", "high short-window CPU no longer creates a local full/cruise badge");
  service.dispose();
});

test("R178/R178P3 role propagation: facts publish hostRole and short ratio; capacitySignalFromFacts forwards objective role facts as open (only paused stays paused)", async () => {
  const workerFacts = facts("srv-worker", { hostRole: "worker", cpuAvg60s: 0.72, cpuUsageRatio: 0.72, cpuPercent: 72, availMemMB: 8192 });
  assert.equal(hostResourcesSnapshotSchema.parse(workerFacts).hostRole, "worker");
  const workerSignal = capacitySignalFromFacts(workerFacts, "srv-worker");
  assert.equal(workerSignal.role, "worker");
  assert.equal(workerSignal.state, "open");
  assert.equal(workerSignal.cpuAvg60s, 0.72);
  assert.equal(workerSignal.cpuShortRatio, 0.72, "5s short ratio is forwarded from facts.cpuUsageRatio");
  assert.equal(workerSignal.baseReserveMB, 2048);

  const interactiveSignal = capacitySignalFromFacts({ ...workerFacts, hostRole: "interactive" }, "srv-worker");
  assert.equal(interactiveSignal.role, "interactive");
  assert.equal(interactiveSignal.state, "open", "R178P3: no intermediate cruise pre-judgement in the collector");
  assert.equal(interactiveSignal.cpuShortRatio, 0.72);
  assert.equal(interactiveSignal.baseReserveMB, 3072);

  const { hostRole: _omitted, ...legacyWithoutRole } = workerFacts;
  const legacySignal = capacitySignalFromFacts(legacyWithoutRole, "srv-worker");
  assert.equal(legacySignal.role, "interactive", "older facts without hostRole default to interactive");
  assert.equal(legacySignal.baseReserveMB, 3072);
  assert.equal(capacitySignalFromFacts({ ...workerFacts, cpuAvg60s: 0.90 }, "srv-worker").state, "open", "evaluateHost alone decides full");
  assert.equal(capacitySignalFromFacts({ ...workerFacts, hostRole: "interactive", cpuAvg60s: 0.82 }, "srv-worker").state, "open");
  assert.equal(capacitySignalFromFacts({ ...workerFacts, capacityState: "paused" }, "srv-worker").state, "paused");

  let now = 1_000;
  let sample = [{ times: { user: 0, nice: 0, sys: 0, irq: 0, idle: 1_000 } }];
  const service = createHostResourcesService({
    serverId: "srv-facts-role",
    hostname: "facts-role-host",
    platform: "linux",
    cpuCount: 8,
    cpuTimes: () => sample,
    now: () => now,
    readFileText: async (path) => {
      if (path === "/proc/meminfo") return "MemTotal: 33554432 kB\nMemAvailable: 16777216 kB\n";
      const error = new Error("ENOENT");
      error.code = "ENOENT";
      throw error;
    },
    getScheduling: () => ({ paused: false, role: "worker", controller: false }),
  });
  try {
    sample = [{ times: { user: 10, nice: 0, sys: 0, irq: 0, idle: 1_090 } }];
    const snapshot = await service.getSnapshot();
    assert.equal(snapshot.hostRole, "worker");
    assert.equal(snapshot.capacityState, "open");
  } finally {
    service.dispose();
  }
});

test("R178 doorbell status: missing baseReserveMB falls back to HOST_ROLE_PROFILES.interactive.baseReserveMB", () => {
  const baseEntry = {
    label: "公司-pc",
    serverId: "pc-company",
    isLocal: false,
    online: true,
    reachable: true,
    status: "ok",
    runningCount: 0,
    idleCount: 0,
    totalRunningCount: 0,
    controllerRunningCount: 0,
    dshRunningCount: 0,
    elasticState: "full",
    telemetryStatus: "valid",
    cpuReady: true,
    cpuAvg60s: 0.1,
    reason: "内存留底线(可用1.0GB/需要3.0GB，含基础保留3.0GB)",
    admitted: false,
  };
  const fallback = deriveOrchestratorHostStatus(baseEntry, { isController: false });
  assert.equal(fallback.statusText, `达内存安全线（留 ${Math.round(HOST_ROLE_PROFILES.interactive.baseReserveMB / 1024)}G 保底）· 空闲`);
  assert.equal(fallback.statusText, "达内存安全线（留 3G 保底）· 空闲");
  const worker = deriveOrchestratorHostStatus({ ...baseEntry, baseReserveMB: HOST_ROLE_PROFILES.worker.baseReserveMB }, { isController: false });
  assert.equal(worker.statusText, "达内存安全线（留 2G 保底）· 空闲");
});

test("R178 settings copy: role labels are formatted dynamically from HOST_ROLE_PROFILES with zero hardcoded drift", async () => {
  const module = await import("../server/capacity-signal.ts");
  assert.equal(typeof module.formatHostRoleOptionLabel, "function", "capacity-signal must export the role label formatter");
  const expected = {
    interactive: `日常办公机 interactive（CPU 警戒 ${pct(HOST_ROLE_PROFILES.interactive.alertCpuThreshold)} / 准入 ${pct(HOST_ROLE_PROFILES.interactive.admitThreshold)} / 停派 ${pct(HOST_ROLE_PROFILES.interactive.stopThreshold)}，保留 ${HOST_ROLE_PROFILES.interactive.baseReserveMB} MB + 警戒缓冲 ${HOST_ROLE_PROFILES.interactive.alertMemBufferMB} MB）`,
    worker: `后台算力机 worker（CPU 警戒 ${pct(HOST_ROLE_PROFILES.worker.alertCpuThreshold)} / 准入 ${pct(HOST_ROLE_PROFILES.worker.admitThreshold)} / 停派 ${pct(HOST_ROLE_PROFILES.worker.stopThreshold)}，保留 ${HOST_ROLE_PROFILES.worker.baseReserveMB} MB + 警戒缓冲 ${HOST_ROLE_PROFILES.worker.alertMemBufferMB} MB）`,
  };
  assert.equal(expected.interactive, "日常办公机 interactive（CPU 警戒 55% / 准入 70% / 停派 82%，保留 3072 MB + 警戒缓冲 2048 MB）");
  assert.equal(expected.worker, "后台算力机 worker（CPU 警戒 65% / 准入 80% / 停派 90%，保留 2048 MB + 警戒缓冲 2048 MB）");
  for (const role of ["interactive", "worker"]) {
    assert.equal(module.formatHostRoleOptionLabel(role), expected[role]);
  }
  // Synthetic profile proves the formatter derives every number from its input rather than literals.
  assert.equal(
    module.formatHostRoleOptionLabel("worker", { role: "worker", alertCpuThreshold: 0.22, admitThreshold: 0.33, stopThreshold: 0.44, baseReserveMB: 555, alertMemBufferMB: 777 }),
    "后台算力机 worker（CPU 警戒 22% / 准入 33% / 停派 44%，保留 555 MB + 警戒缓冲 777 MB）",
  );
  const source = readFileSync(join(root, "client/settings.tsx"), "utf8");
  assert.match(source, /HOST_ROLE_PROFILES/);
  assert.match(source, /formatHostRoleOptionLabel/);
  for (const stale of ["45%", "60%", "65%", "6144 MB", "4096 MB", "512/1024/2048"]) {
    assert.equal(source.includes(stale), false, `client/settings.tsx must not hardcode stale threshold text ${stale}`);
  }
});

test("R178/R178P3 prompt and tool copy: 20s linear virtual ledger, core+memory buffers, alert cooling and zero-second abundant admission derive from the scheduler authorities", async () => {
  const seconds = HOST_WARMUP_MS / 1000;
  assert.equal(seconds, 20);
  assert.ok(ORCHESTRATOR_CORE_RULES.includes(`${seconds}s线性衰减虚拟账本`), "main list_host_load guidance must name the 20s linear virtual ledger");
  assert.ok(ORCHESTRATOR_CORE_RULES.includes(`claim:true\` 的 ${seconds}s 线性衰减虚拟账本占位与警惕区动态冷却`), "doorbell guidance must name the same ledger and dynamic cooldown");
  for (const needle of ["充裕区0秒冷却", "警惕区动态冷却", "5s短窗突发只减速不硬停"]) assert.ok(ORCHESTRATOR_CORE_RULES.includes(needle), `core prompt missing ${needle}`);
  assert.equal(ORCHESTRATOR_CORE_RULES.includes("45s"), false, "no stale 45s pacing/claim wording may remain in the prompt");
  assert.equal(ORCHESTRATOR_CORE_RULES.includes("节拍锁"), false, "old pacing-lock wording is retired");

  const { createListHostLoadTool } = await import("../server/host-load-tool.ts");
  const tool = createListHostLoadTool({ service: {} });
  const bufferCopy = `${TASK_MEMORY_BUFFER_MB.light}/${TASK_MEMORY_BUFFER_MB.normal}/${TASK_MEMORY_BUFFER_MB.heavy}MB`;
  const coresCopy = `${TASK_CPU_CORES_BUFFER.light}/${TASK_CPU_CORES_BUFFER.normal}/${TASK_CPU_CORES_BUFFER.heavy}核`;
  for (const needle of [
    bufferCopy,
    coresCopy,
    "256/512/1024MB",
    "0.25/0.5/1核",
    `interactive ${HOST_ROLE_PROFILES.interactive.baseReserveMB}MB`,
    `worker ${HOST_ROLE_PROFILES.worker.baseReserveMB}MB`,
    "3072MB",
    "2048MB",
    "5120MB",
    "4096MB",
    `${seconds}s`,
    "20s",
    "线性衰减",
    "虚拟账本",
    "警惕区冷却",
    "充裕区",
    "0秒",
    "1对1",
  ]) {
    assert.ok(tool.description.includes(needle), `tool description must include ${needle}`);
  }
  for (const stale of ["512/1024/2048MB", "6GB", "45s", "节拍锁", "刚派单冷却中"]) {
    assert.equal(tool.description.includes(stale), false, `tool description must not keep stale copy ${stale}`);
  }
  const toolSource = readFileSync(join(root, "server/host-load-tool.ts"), "utf8");
  assert.match(toolSource, /TASK_MEMORY_BUFFER_MB/);
  assert.match(toolSource, /TASK_CPU_CORES_BUFFER/);
  assert.match(toolSource, /HOST_WARMUP_MS|HOST_RESERVATION_TTL_MS/);
  assert.match(toolSource, /HOST_ROLE_PROFILES/);
  assert.equal(toolSource.includes("512/1024/2048MB"), false);
  assert.equal(toolSource.includes("6GB"), false);
  assert.equal(toolSource.includes("45s"), false);
  assert.equal(toolSource.includes("节拍锁"), false);
  const loadSource = readFileSync(join(root, "server/host-load.ts"), "utf8");
  assert.equal(loadSource.includes("45s观察期"), false, "claim reason text must follow the calibrated 20s window");
  assert.equal(loadSource.includes("节拍锁"), false, "old pacing-lock claim copy is retired");
  assert.match(loadSource, /充裕区0秒放行/);
  assert.match(loadSource, /已记虚拟扣账/);
});

test("R178/R178P3 host-load end-to-end: real facts plus observed sessions decay the virtual ledger linearly; abundant claims reserve with zero-second cooldown", async () => {
  const serverId = "srv-r178";
  const clock = { now: T0 };
  const settings = crossHostOrchestratorSettingsSchema.parse({
    enabled: true,
    controllerLabel: "r178-controller",
    targetHosts: [{ label: "公司-pc", serverId, os: "windows" }],
  });
  let agents = [];
  const paseo = {
    hosts: {
      list: async () => ({ self: { serverId: "ctrl-local", label: "主控" }, hosts: [{ label: "公司-pc", serverId, enabled: true, status: "online" }] }),
      client: async () => ({
        agents: { list: async () => ({ entries: agents.map((agent) => ({ agent })), pageInfo: { hasMore: false } }) },
        dispose: async () => {},
      }),
    },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };
  const service = createHostLoadService({
    getSettings: () => settings,
    now: () => clock.now,
    readHostFacts: async ({ serverId: targetId }) => ({
      ...facts(targetId, { availMemMB: 8192, runningCount: 1, sampledAt: clock.now }),
    }),
  });
  const agent = (id, createdMs) => ({
    id,
    status: "running",
    provider: "dsh-managed",
    labels: { "cross-host-orchestrator.task-weight": "heavy" },
    createdAt: iso(createdMs),
    updatedAt: iso(createdMs),
  });
  try {
    // 1) Steady session older than 20s on the first (cold-start historical) scan: no startup buffer.
    agents = [agent("stable", T0 - 25_000)];
    const matureSnap = await service.getSnapshot(paseo, { fresh: true, taskWeight: "heavy" });
    const mature = matureSnap.hosts.find((entry) => entry.serverId === serverId);
    assert.equal(mature.status, "ok");
    assert.equal(mature.runningCount, 1);
    assert.equal(mature.runningBufferMB, 0);
    assert.equal(mature.baseReserveMB, 3072);
    assert.equal(mature.pendingTaskBufferMB, 1024);
    assert.equal(mature.requiredMemMB, 4096);
    assert.equal(mature.admitted, true);
    assert.equal(mature.netFreeMemGB, (8192 - 4096) / 1024);

    // 2) A newly observed fresh session on the hot controller starts at 0 served, w=1.0: heavy 1024MB + 1 core.
    // The host still projects peak CPU 0.10 + 2/8 = 0.35 < 0.55 and projected memory 8192-2048=6144MB > 5120MB:
    // it is in the abundant zone, so residual warmup pacing does NOT block admission.
    agents = [agent("fresh", T0 - 5_000)];
    const warmingSnap = await service.getSnapshot(paseo, { fresh: true, taskWeight: "heavy" });
    const warming = warmingSnap.hosts.find((entry) => entry.serverId === serverId);
    assert.equal(warming.runningBufferMB, 1024);
    assert.equal(warming.virtualMemMB, 2048);
    assert.equal(warming.virtualCores, 2);
    assert.equal(warming.requiredMemMB, 3072 + 1024 + 1024);
    assert.equal(warming.projectedMemAvailMB, 6144);
    assert.equal(warming.inAlertZone, false);
    assert.equal(warming.elasticState, "open");
    assert.equal(warming.admitted, true);
    assert.equal(warming.netFreeMemGB, 3);

    // 3) After a full 20s of monotonic/wall progression the session is steady and its buffer returns to zero.
    clock.now = T0 + HOST_WARMUP_MS;
    const steadySnap = await service.getSnapshot(paseo, { fresh: true, taskWeight: "heavy" });
    const steady = steadySnap.hosts.find((entry) => entry.serverId === serverId);
    assert.equal(steady.elasticState, "open");
    assert.equal(steady.runningBufferMB, 0);
    assert.equal(steady.requiredMemMB, 4096);
    assert.equal(steady.admitted, true);

    const claim = service.tryClaimDispatch(serverId, "heavy");
    assert.equal(claim.granted, true);
    assert.equal(claim.reason, "已预约(充裕区0秒放行，已记虚拟扣账：内存+1024MB/CPU+1核，20s内核销按热身线性衰减或到期)");
    assert.equal(claim.elasticState, "open");
    assert.equal(claim.claim.expiresAt - claim.claim.claimedAt, HOST_RESERVATION_TTL_MS);
    assert.equal(claim.claim.expiresAt - claim.claim.claimedAt, 20_000);
  } finally {
    service.dispose();
  }
});

// Keep the schema import anchored: role facts must keep passing strict public validation.
test("R178 schema guard: hostRole is optional for legacy snapshots and strict validation still rejects unknown fields", () => {
  const legacy = facts("srv-legacy");
  assert.equal(hostResourcesSnapshotSchema.safeParse(legacy).success, true);
  assert.equal(hostResourcesSnapshotSchema.safeParse({ ...legacy, hostRole: "gpu" }).success, false);
  assert.equal(hostResourcesSnapshotSchema.safeParse({ ...legacy, forged: true }).success, false);
});
