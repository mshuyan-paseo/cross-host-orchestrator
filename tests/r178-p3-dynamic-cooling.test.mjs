import assert from "node:assert/strict";
import { test } from "node:test";
import * as policy from "../shared/scheduler-policy.ts";
import {
  advanceObservationMemory,
  buildHostTelemetrySignal,
  computeRunningBufferMB,
  computeRunningVirtualBuffers,
  createHostObservationMemory,
  deriveObservedHostFeedback,
  evaluateElasticSchedule,
  getActiveHostReservations,
  HOST_RESERVATION_TTL_MS,
  HOST_WARMUP_MS,
  resolveObservedSessionClock,
  TASK_MEMORY_BUFFER_MB,
} from "../server/elastic-scheduler.ts";
import {
  formatHostRoleOptionLabel,
  HOST_ROLE_PROFILES,
  hostTelemetrySignalSchema,
} from "../server/capacity-signal.ts";
import { capacitySignalFromFacts, createHostLoadService } from "../server/host-load.ts";
import { deriveOrchestratorHostStatus } from "../server/doorbell-scheduler.ts";
import { createListHostLoadTool } from "../server/host-load-tool.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";
import { ORCHESTRATOR_CORE_RULES } from "../shared/prompt.ts";

const T0 = 1_815_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const close = (actual, expected, epsilon = 1e-6, message = "") => {
  assert.equal(typeof actual, "number", `${message}: expected numeric ${expected}, got ${typeof actual}`);
  assert.ok(Math.abs(actual - expected) <= epsilon, `${message}: expected ${expected} ±${epsilon}, got ${actual}`);
};

function signal(serverId, overrides = {}) {
  const { cpuShortRatio, ...rest } = overrides;
  return buildHostTelemetrySignal({
    serverId,
    state: overrides.state ?? "open",
    role: overrides.role ?? "interactive",
    cpuCores: overrides.cpuCores ?? 8,
    cpuAvg60s: overrides.cpuAvg60s ?? 0.1,
    availMemMB: overrides.availMemMB ?? 32_768,
    sampledAt: overrides.sampledAt ?? T0,
    ...(cpuShortRatio !== undefined ? { cpuShortRatio } : {}),
    ...rest,
  });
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
    telemetry: "telemetry" in overrides ? overrides.telemetry : signal(serverId, { sampledAt: overrides.now ?? T0, ...(overrides.signal ?? {}) }),
  };
}

function session(id, status, createdAtMs, extra = {}) {
  return { id, status, createdAt: iso(createdAtMs), updatedAt: iso(extra.updatedAtMs ?? createdAtMs), labels: {}, ...extra };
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
    availMemMB: 32_768,
    usedMemMB: 0,
    memUsageRatio: 0,
    memPercent: 0,
    containerCapped: false,
    capacityState: "open",
    runningCount: 0,
    dshRunningCount: 0,
    sampledAt: T0,
    ...overrides,
  };
}

function reservation(id, serverId, weight, claimedAt, extra = {}) {
  return { id, serverId, taskWeight: weight, claimedAt, expiresAt: claimedAt + HOST_RESERVATION_TTL_MS, knownSessionIds: [], ...extra };
}

function harness(overrides = {}) {
  const serverId = overrides.serverId ?? "srv-p3";
  const clock = { now: T0 };
  let agents = [];
  let factsOverrides = { ...(overrides.facts ?? {}) };
  const settings = crossHostOrchestratorSettingsSchema.parse({
    enabled: true,
    controllerLabel: "r178-p3-controller",
    targetHosts: [{ label: overrides.label ?? "公司-pc", serverId, os: "windows" }],
  });
  const paseo = {
    hosts: {
      list: async () => ({ self: { serverId: "ctrl-local", label: "主控" }, hosts: [{ label: overrides.label ?? "公司-pc", serverId, enabled: true, status: "online" }] }),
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
      ...facts(targetId, {
        sampledAt: clock.now,
        runningCount: agents.length,
        dshRunningCount: agents.length,
        availMemMB: 32_768,
        cpuAvg60s: 0.2,
        cpuUsageRatio: 0.2,
        cpuPercent: 20,
        ...factsOverrides,
      }),
    }),
  });
  const ctx = () => ({ agent: { id: "ctrl-agent", title: "主控", provider: "claude", workspaceId: null, parentAgentId: null, cwd: "E:\\", background: false, metadata: {} }, paseo, signal: new AbortController().signal });
  return {
    serverId, clock, service, paseo, ctx,
    setAgents: (next) => { agents = next; },
    setFacts: (next) => { factsOverrides = { ...factsOverrides, ...next }; },
    snapshot: (weight = "heavy") => service.getSnapshot(paseo, { fresh: true, taskWeight: weight }),
    dispose: () => service.dispose(),
  };
}

function runningAgent(id, createdMs, weight = "heavy", status = "running") {
  return {
    id,
    status,
    provider: "dsh-managed",
    labels: { "cross-host-orchestrator.task-weight": weight },
    createdAt: iso(createdMs),
    updatedAt: iso(createdMs),
  };
}

test("R178-P3 01 single frozen parameter table: alert/admit/stop CPU, base+alert memory, CPU-core buffers and optional cpuShortRatio", () => {
  assert.deepEqual(HOST_ROLE_PROFILES.interactive, {
    role: "interactive", alertCpuThreshold: 0.55, admitThreshold: 0.70, stopThreshold: 0.82, baseReserveMB: 3072, alertMemBufferMB: 2048,
  });
  assert.deepEqual(HOST_ROLE_PROFILES.worker, {
    role: "worker", alertCpuThreshold: 0.65, admitThreshold: 0.80, stopThreshold: 0.90, baseReserveMB: 2048, alertMemBufferMB: 2048,
  });
  assert.equal(Object.isFrozen(HOST_ROLE_PROFILES.interactive), true);
  assert.equal(Object.isFrozen(HOST_ROLE_PROFILES.worker), true);
  assert.equal(HOST_ROLE_PROFILES.interactive.alertCpuThreshold < HOST_ROLE_PROFILES.interactive.admitThreshold, true);
  assert.equal(HOST_ROLE_PROFILES.interactive.admitThreshold < HOST_ROLE_PROFILES.interactive.stopThreshold, true);
  assert.equal(HOST_ROLE_PROFILES.worker.alertCpuThreshold < HOST_ROLE_PROFILES.worker.admitThreshold, true);
  assert.equal(HOST_ROLE_PROFILES.worker.admitThreshold < HOST_ROLE_PROFILES.worker.stopThreshold, true);
  assert.equal(HOST_ROLE_PROFILES.interactive.baseReserveMB + HOST_ROLE_PROFILES.interactive.alertMemBufferMB, 5120);
  assert.equal(HOST_ROLE_PROFILES.worker.baseReserveMB + HOST_ROLE_PROFILES.worker.alertMemBufferMB, 4096);
  assert.deepEqual(policy.TASK_CPU_CORES_BUFFER, { light: 0.25, normal: 0.5, heavy: 1.0 });
  assert.equal(Object.isFrozen(policy.TASK_CPU_CORES_BUFFER), true);
  assert.deepEqual(TASK_MEMORY_BUFFER_MB, { light: 256, normal: 512, heavy: 1024 });
  assert.equal(policy.HOST_WARMUP_MS, 20_000);
  assert.equal(HOST_RESERVATION_TTL_MS, HOST_WARMUP_MS);

  const withShort = signal("srv-short", { cpuAvg60s: 0.2, cpuShortRatio: 0.75 });
  assert.equal(withShort.cpuAvg60s, 0.2);
  assert.equal(withShort.cpuShortRatio, 0.75, "cpuShortRatio must pass through buildHostTelemetrySignal/schema");
  const legacy = signal("srv-legacy", { cpuAvg60s: 0.3 });
  assert.equal("cpuShortRatio" in legacy, false, "optional cpuShortRatio is omitted for legacy targets");
  assert.equal(hostTelemetrySignalSchema.safeParse({ ...withShort, cpuShortRatio: 0.75 }).success, true);
  assert.equal(hostTelemetrySignalSchema.safeParse({ ...withShort, cpuShortRatio: 1.2 }).success, false);
});

test("R178-P3 02 capacitySignalFromFacts carries only objective facts and short ratio; every non-paused signal is open", () => {
  const highInteractive = capacitySignalFromFacts(facts("srv-i", { hostRole: "interactive", cpuAvg60s: 0.86, cpuUsageRatio: 0.91, cpuPercent: 91, capacityState: "full" }), "srv-i");
  assert.equal(highInteractive.state, "open", "facts collector must never pre-judge cruise/full");
  assert.equal(highInteractive.cpuShortRatio, 0.91);
  assert.equal(highInteractive.cpuAvg60s, 0.86);
  assert.equal(highInteractive.role, "interactive");
  assert.equal(highInteractive.baseReserveMB, 3072);
  const midWorker = capacitySignalFromFacts(facts("srv-w", { hostRole: "worker", cpuAvg60s: 0.85, cpuUsageRatio: 0.72, cpuPercent: 72, capacityState: "cruise", availMemMB: 8192 }), "srv-w");
  assert.equal(midWorker.state, "open");
  assert.equal(midWorker.role, "worker");
  assert.equal(midWorker.baseReserveMB, 2048);
  assert.equal(midWorker.cpuShortRatio, 0.72);
  assert.equal(capacitySignalFromFacts(facts("srv-pause", { cpuAvg60s: 0.95, capacityState: "paused" }), "srv-pause").state, "paused");
  // Legacy facts without hostRole still default to interactive without a short-window fallback to 60s.
  const legacy = capacitySignalFromFacts(facts("srv-old", { cpuAvg60s: 0.2, cpuUsageRatio: 0.75 }), "srv-old");
  assert.equal(legacy.role, "interactive");
  assert.equal(legacy.cpuShortRatio, 0.75);
});

test("R178-P3 03 strict 1-to-1 reservation reconciliation: sorted claimedAt and one landed session consumes exactly one reservation", () => {
  const s1 = session("new-1", "running", T0 + 500);
  const hostInput = { serverId: "srv-fifo", sessions: [s1] };
  const shuffled = [
    reservation("r3", "srv-fifo", "heavy", T0 + 300),
    reservation("r1", "srv-fifo", "normal", T0 + 100),
    reservation("r2", "srv-fifo", "light", T0 + 200),
  ];
  const active = getActiveHostReservations(shuffled, hostInput, T0 + 1_000);
  assert.deepEqual(active.map((entry) => entry.id), ["r2", "r3"], "only the earliest reservation may be consumed by new-1");

  const memory = advanceObservationMemory(createHostObservationMemory(), [hostInput], T0 + 1_000, shuffled, undefined);
  const entries = memory.hosts["srv-fifo"];
  assert.equal(Object.keys(entries).length, 1);
  assert.equal(entries["new-1"].reservationId, "r1");
  assert.equal(entries["new-1"].firstObservedAt, T0 + 100);

  // Five reservations and only three real sessions: exactly three are reconciled, two remain active.
  const sessions = ["a", "b", "c"].map((id, index) => session(id, "running", T0 + 500 + index));
  const five = [0, 1, 2, 3, 4].map((index) => reservation(`f${index}`, "srv-fifo", "heavy", T0 + index * 10));
  const remaining = getActiveHostReservations([...five].reverse(), { serverId: "srv-fifo", sessions }, T0 + 2_000);
  assert.deepEqual(remaining.map((entry) => entry.id), ["f3", "f4"]);
  const memory5 = advanceObservationMemory(createHostObservationMemory(), [{ serverId: "srv-fifo", sessions }], T0 + 2_000, [...five].reverse(), undefined);
  for (const [index, id] of ["a", "b", "c"].entries()) assert.equal(memory5.hosts["srv-fifo"][id].reservationId, `f${index}`);
});

test("R178-P3 04 abundant zone zero-second claims: two consecutive claims granted and one landed session only retires the first reservation", async () => {
  const h = harness({ serverId: "srv-abundant" });
  try {
    const initial = await h.snapshot();
    assert.equal(initial.hosts[0].admitted, true);
    const c1 = h.service.tryClaimDispatch(h.serverId, "heavy");
    assert.equal(c1.granted, true, c1.reason);
    const c2 = h.service.tryClaimDispatch(h.serverId, "heavy");
    assert.equal(c2.granted, true, `second 0s claim in abundant zone must be granted, got ${c2.reason}`);
    assert.deepEqual(h.service.getActiveReservations().map((entry) => entry.id), [c1.claim.id, c2.claim.id]);

    // The first real child lands while both reservations are still unexpired. Only the oldest is consumed.
    h.clock.now = T0 + 1_000;
    h.setAgents([runningAgent("child-1", T0 + 500)]);
    const landed = await h.snapshot();
    const entry = landed.hosts[0];
    assert.deepEqual(h.service.getActiveReservations().map((res) => res.id), [c2.claim.id], "second reservation must remain active and fully charged");
    assert.equal(h.service.getObservationMemory().hosts[h.serverId]["child-1"].reservationId, c1.claim.id);
    assert.equal(entry.pendingBufferMB, TASK_MEMORY_BUFFER_MB.heavy, "remaining reservation keeps its full 1024MB weight");
    close(entry.runningBufferMB, 1024 * 0.95, 1e-6, "1s served observed child linearly weighs 0.95");
    close(entry.virtualCores, 0.95 + 1 + 1, 1e-6, "observed 0.95 + remaining reservation 1 + pending heavy 1 cores");
  } finally {
    h.dispose();
  }
});

test("R178-P3 05 continuous linear warmup ledger: 0s=100%, 5s=75%, 10s=50%, 15s=25%, 20s=0% with no double charge or cliff", () => {
  const now = T0 + 100_000;
  const cases = [
    [0, 1],
    [5_000, 0.75],
    [10_000, 0.5],
    [15_000, 0.25],
    [19_999, 1 / 20_000],
    [20_000, 0],
  ];
  let previousMem = null;
  for (const [servedMs, weight] of cases) {
    const s1 = session("child-linear", "running", now - servedMs, { weight: "heavy" });
    const input = {
      serverId: "srv-linear", runningCount: 1, running: [{ id: "child-linear", weight: "heavy" }], sessions: [s1],
      telemetry: signal("srv-linear", { sampledAt: now, cpuAvg60s: 0.1, availMemMB: 32_768 }),
    };
    const expectedMem = TASK_MEMORY_BUFFER_MB.heavy * weight;
    close(computeRunningBufferMB(input, { now }), expectedMem, 1e-9, `${servedMs}ms computeRunningBufferMB`);
    const ev = evaluateElasticSchedule({ now, taskWeight: "heavy", hosts: [input] }).hosts[0];
    const expectedCores = weight;
    close(ev.runningBufferMB, expectedMem, 1e-9, `${servedMs}ms runningBufferMB`);
    close(ev.virtualMemMB, expectedMem + TASK_MEMORY_BUFFER_MB.heavy, 1e-9, `${servedMs}ms virtualMemMB`);
    close(ev.virtualCores, expectedCores + 1, 1e-9, `${servedMs}ms virtualCores`);
    close(ev.projectedCpu60s, Math.min(1, 0.1 + (expectedCores + 1) / 8), 1e-9, `${servedMs}ms projectedCpu60s`);
    close(ev.projectedMemAvailMB, 32_768 - (expectedMem + TASK_MEMORY_BUFFER_MB.heavy), 1e-9, `${servedMs}ms projectedMemAvailMB`);
    assert.equal(ev.admitted, true, `${servedMs}ms: well inside abundant zone, residual warmup must not block`);
    assert.equal(ev.elasticState, "open");
    if (previousMem !== null && servedMs <= 20_000) {
      const delta = previousMem - expectedMem;
      if (servedMs === 20_000) {
        close(delta, 1024 / 20_000, 1e-9, "last sub-millisecond of the 20s window decays the final slice");
      } else {
        assert.ok(delta > 0, `${servedMs}ms: strictly declining, no plateau then cliff`);
        if (servedMs !== 19_999) close(delta, 256, 1e-6, `${servedMs}ms linear 256MB per 5s delta`);
      }
    }
    previousMem = expectedMem;
  }

  // Reservation -> observed handoff is 1-to-1: at 10s the remaining reservation is gone and only the
  // half-weight observed session is charged, never both.
  const claimedAt = now;
  const handoff = evaluateElasticSchedule({
    now: now + 10_000,
    taskWeight: "heavy",
    reservations: [reservation("r-linear", "srv-linear", "heavy", claimedAt)],
    hosts: [{
      serverId: "srv-linear", runningCount: 1, running: [{ id: "child-linear", weight: "heavy" }],
      sessions: [session("child-linear", "running", now, { weight: "heavy" })],
      telemetry: signal("srv-linear", { sampledAt: now + 10_000, cpuAvg60s: 0.1, availMemMB: 32_768 }),
    }],
    observationMemory: createHostObservationMemory(),
  }).hosts[0];
  assert.equal(handoff.pendingBufferMB, 0, "consumed reservation is no longer active");
  close(handoff.runningBufferMB, 512, 1e-6, "10s observed heavy weighs 50%");
  close(handoff.virtualMemMB, 512 + 1024, 1e-6, "observed half weight + pending task only");
  close(handoff.virtualCores, 0.5 + 1, 1e-6);
});

test("R178-P3 06 alert-zone gate: consecutive abundant claims project into alert and the next claim immediately returns warming 警惕区冷却中", async () => {
  // R196: 8-core host at 20% used (80% remaining) admits 4 consecutive heavy claims (projected 30% < 40% after 4th),
  // then the 5th claim immediately returns warming "刚派出任务，约 20 秒后再看" without adding a reservation.
  const h = harness({ serverId: "srv-alert" });
  try {
    await h.snapshot();
    for (let i = 0; i < 4; i += 1) {
      const c = h.service.tryClaimDispatch(h.serverId, "heavy");
      assert.equal(c.granted, true, c.reason);
    }
    const denied = h.service.tryClaimDispatch(h.serverId, "heavy");
    assert.equal(denied.granted, false, "5th consecutive heavy claim drops projected remaining to 30% < 40%");
    assert.equal(denied.elasticState, "warming");
    assert.equal(denied.reason, "刚派出任务，约 20 秒后再看");
    assert.equal(h.service.getActiveReservations().length, 4, "denied claim records no reservation");
  } finally {
    h.dispose();
  }
});

test("R178-P3 07 symmetric memory alert band uses projectedMemAvailMB <= baseReserveMB + alertMemBufferMB (interactive 5120MB / worker 4096MB)", () => {
  // R196: physical available memory grading replaces the old 5120/4096 alert band:
  // >=40% always normal; <40% uses <10%||<3GB red, >=20%&&>=5GB normal, else yellow (small_only).
  const now = T0;
  const evalAt = (availMemMB, totalMemMB, taskWeight = "heavy") => evaluateElasticSchedule({
    now, taskWeight,
    hosts: [host("srv-mem", { signal: { role: "interactive", sampledAt: now, cpuAvg60s: 0.1, cpuShortRatio: 0.1, availMemMB, totalMemMB } })],
  }).hosts[0];
  const smallMemNormal = evalAt(5018, 10_240);
  assert.equal(smallMemNormal.elasticState, "open");
  assert.equal(smallMemNormal.admitted, true);
  const yellowHeavy = evalAt(4916, 32_768, "heavy");
  assert.equal(yellowHeavy.verdictCode, "small_only");
  assert.equal(yellowHeavy.admitted, false);
  assert.equal(yellowHeavy.reason, "内存仅剩 4.8GB");
  const yellowLight = evalAt(4916, 32_768, "light");
  assert.equal(yellowLight.admitted, true);
  const red = evalAt(2868, 8_192, "light");
  assert.equal(red.elasticState, "full");
  assert.equal(red.admitted, false);
  assert.equal(red.reason, "内存仅剩 2.8GB");
});

test("R178-P3 08 5s CPU burst only triggers alert cooling, never hard stop, and clears on the very next tick when the short window falls", () => {
  // R196: 5s instantaneous CPU spikes stay read-only diagnostics (accessibility only) and NEVER block/colour dispatch.
  const now = T0;
  const evAt = (cpuShortRatio, cpuAvg60s = 0.2, extra = {}) => evaluateElasticSchedule({
    now, taskWeight: "heavy",
    hosts: [host("srv-burst", { signal: { sampledAt: now, cpuAvg60s, cpuShortRatio, availMemMB: 32_768, totalMemMB: 32_768 }, ...extra })],
  }).hosts[0];
  const burst = evAt(0.75);
  assert.equal(burst.cpuShortRatio, 0.75);
  close(burst.projectedCpu60s, 0.325, 1e-12, "sustained projection uses 60s average only");
  close(burst.projectedCpuPeak, 0.875, 1e-12, "diagnostic peak still recorded");
  assert.equal(burst.elasticState, "open", "R196: 5s spike alone never blocks or colours");
  assert.equal(burst.admitted, true);
  assert.equal(burst.cpuColor, "normal");

  const extremeBurst = evAt(0.98);
  assert.equal(extremeBurst.elasticState, "open");
  assert.equal(extremeBurst.admitted, true);

  // Real 60s sustained remaining thresholds drive red (<20%), wait ([20%,30%)), small_only ([30%,40%)).
  const stopped = evAt(0.15, 0.82);
  assert.equal(stopped.elasticState, "full");
  assert.equal(stopped.admitted, false);
  const wait = evAt(0.15, 0.75);
  assert.equal(wait.verdictCode, "wait");
  assert.equal(wait.admitted, false);
  const small = evAt(0.15, 0.65);
  assert.equal(small.verdictCode, "small_only");
  assert.equal(small.admitted, false);
  // Legacy externally supplied signal.state verdicts stay honored.
  const legacyFull = evaluateElasticSchedule({ now, hosts: [host("legacy-full", { signal: { state: "full", sampledAt: now } })] }).hosts[0];
  assert.equal(legacyFull.elasticState, "full");
});

test("R178-P3 09 half_open remains single-probe: abundant zero-cooldown admits one probe, an unretired probe reservation blocks a second", () => {
  const now = T0 + 45_000;
  const failed = session("bad", "error", T0, { lastError: "429 rate limited" });
  assert.equal(deriveObservedHostFeedback([failed], now).phase, "half_open");
  const base = { serverId: "srv-half", runningCount: 0, running: [], sessions: [failed], telemetry: signal("srv-half", { sampledAt: now, cpuAvg60s: 0.1, cpuShortRatio: 0.1, availMemMB: 32_768 }) };
  const first = evaluateElasticSchedule({ now, taskWeight: "heavy", hosts: [base] }).hosts[0];
  assert.equal(first.elasticState, "half_open");
  assert.equal(first.admitted, true, "abundant zone must allow the first recovery probe");
  assert.match(first.reason, /^半开试探/);

  const probeReservation = reservation("probe-1", "srv-half", "heavy", now, { probe: true, knownSessionIds: ["bad"] });
  const blocked = evaluateElasticSchedule({ now, taskWeight: "heavy", reservations: [probeReservation], hosts: [base] }).hosts[0];
  assert.equal(blocked.elasticState, "half_open", "unretired probe reservation must hold the single probe slot");
  assert.equal(blocked.admitted, false);
  assert.match(blocked.reason, /半开试探中/);
  assert.equal(getActiveHostReservations([probeReservation], base, now).length, 1);
});

test("R178-P3 10 projected metrics drive score and multi-host ranking: one warmup charge on A makes B the recommended host", () => {
  const now = T0;
  const mk = (id) => host(id, { signal: { sampledAt: now, cpuCores: 8, cpuAvg60s: 0.1, cpuShortRatio: 0.1, availMemMB: 1_000_000 } });
  const rA = reservation("rA", "srv-a", "heavy", now);
  const result = evaluateElasticSchedule({ now, taskWeight: "heavy", reservations: [rA], hosts: [mk("srv-a"), mk("srv-b")] });
  const a = result.hosts.find((entry) => entry.serverId === "srv-a");
  const b = result.hosts.find((entry) => entry.serverId === "srv-b");
  close(a.virtualCores, 2, 1e-12, "A reservation1 + pending1");
  close(a.projectedCpu60s, 0.1 + 2 / 8, 1e-12);
  close(b.projectedCpu60s, 0.1 + 1 / 8, 1e-12);
  close(a.netFreeCores, 8 * (1 - (0.1 + 2 / 8)), 1e-6, "A netFreeCores uses projectedCpu60s");
  close(b.netFreeCores, 8 * (1 - (0.1 + 1 / 8)), 1e-6, "B netFreeCores uses projectedCpu60s");
  close(a.netFreeMemGB, Math.max(0, (1_000_000 - 2048 - 3072) / 1024), 1e-9);
  close(b.netFreeMemGB, Math.max(0, (1_000_000 - 1024 - 3072) / 1024), 1e-9);
  assert.ok(a.score < b.score, `projected charge must lower A score: ${a.score}/${b.score}`);
  assert.deepEqual(result.recommendedServerIds, ["srv-b", "srv-a"]);
  assert.equal(result.recommendedOrder[0].serverId, "srv-b");
});

test("R178-P3 11 single-source copy: settings role labels, list_host_load and prompt describe linear virtual ledger, alert cooling and zero-second abundant admission without stale pacing language", () => {
  const pct = (ratio) => `${Math.round(ratio * 100)}%`;
  const labelI = formatHostRoleOptionLabel("interactive");
  const labelW = formatHostRoleOptionLabel("worker");
  for (const [role, label] of [["interactive", labelI], ["worker", labelW]]) {
    const p = HOST_ROLE_PROFILES[role];
    assert.ok(label.includes(`警戒 ${pct(p.alertCpuThreshold)}`), `${role} label must expose alert CPU from authority: ${label}`);
    assert.ok(label.includes(`准入 ${pct(p.admitThreshold)}`));
    assert.ok(label.includes(`停派 ${pct(p.stopThreshold)}`));
    assert.ok(label.includes(`保留 ${p.baseReserveMB} MB`));
    assert.ok(label.includes(`警戒缓冲 ${p.alertMemBufferMB} MB`));
  }
  assert.ok(labelI.includes("CPU 警戒 55%"));
  assert.ok(labelI.includes("警戒缓冲 2048 MB"));
  assert.ok(labelW.includes("CPU 警戒 65%"));

  const tool = createListHostLoadTool({ service: {} });
  const description = tool.description;
  const coresCopy = `${policy.TASK_CPU_CORES_BUFFER.light}/${policy.TASK_CPU_CORES_BUFFER.normal}/${policy.TASK_CPU_CORES_BUFFER.heavy}`;
  const memCopy = `${TASK_MEMORY_BUFFER_MB.light}/${TASK_MEMORY_BUFFER_MB.normal}/${TASK_MEMORY_BUFFER_MB.heavy}MB`;
  for (const needle of [coresCopy, "0.25/0.5/1", memCopy, "256/512/1024MB", "线性衰减", "虚拟账本", "稍后再派", "1对1", "5120", "4096"]) {
    assert.ok(description.includes(needle), `tool description missing ${needle}`);
  }
  for (const stale of ["节拍锁", "45s观察期", "刚派单冷却中"]) assert.equal(description.includes(stale), false, `tool description still carries stale ${stale}`);

  for (const needle of ["线性衰减", "虚拟账本", "警惕区", "冷却", "充裕区", "0秒", `${HOST_WARMUP_MS / 1000}s`]) {
    assert.ok(ORCHESTRATOR_CORE_RULES.includes(needle), `core prompt missing ${needle}`);
  }
  for (const stale of ["节拍锁", "刚派单冷却中", "45s"]) assert.equal(ORCHESTRATOR_CORE_RULES.includes(stale), false, `core prompt still carries stale ${stale}`);
});

test("R178-P3 12 deriveOrchestratorHostStatus and list_host_load agree: freshly claimed abundant host stays 可承接, alert cooling shows 警惕区冷却中", async () => {
  const h = harness({ serverId: "srv-same-source" });
  try {
    await h.snapshot();
    const c1 = h.service.tryClaimDispatch(h.serverId, "heavy");
    assert.equal(c1.granted, true);
    const tool = createListHostLoadTool({ service: h.service });
    // After the first claim the ledger (reservation + next pending heavy) still projects peak 0.45 < 0.55:
    // zero-second admission leaves the host green even though residual pacing exists.
    const toolAbundant = await tool.execute({ weight: "heavy" }, h.ctx());
    assert.equal(toolAbundant.isError, undefined);
    const abundant = toolAbundant.structuredContent.hosts[0];
    assert.equal(abundant.admitted, true);
    assert.equal(abundant.elasticState, "open");
    assert.equal(h.service.getActiveReservations().length, 1, "the read-only tool call must not consume reservations");
    const statusAbundant = deriveOrchestratorHostStatus(abundant, { isController: false });
    assert.equal(statusAbundant.statusText, "可承接 · 空闲");
    assert.equal(statusAbundant.statusTone, "ok");
    assert.ok(toolAbundant.text.includes("可承接"));

    for (let i = 0; i < 3; i += 1) {
      const ci = h.service.tryClaimDispatch(h.serverId, "heavy");
      assert.equal(ci.granted, true);
    }
    assert.equal(h.service.getActiveReservations().length, 4);
    // The 4th claim drops projected remaining CPU to 30% < 40%; tool snapshot, claim rejection and
    // UI status phrase all read that same R196 engine verdict (稍后再派).
    const coolingSnap = await h.snapshot();
    const cooling = coolingSnap.hosts[0];
    assert.equal(cooling.admitted, false);
    assert.equal(cooling.elasticState, "warming");
    assert.equal(cooling.reason, "刚派出任务，约 20 秒后再看");
    const statusCooling = deriveOrchestratorHostStatus(cooling, { isController: false });
    assert.equal(statusCooling.statusText, "稍后再派 · 空闲");
    assert.equal(statusCooling.statusTone, "cool");
    const toolCooling = await tool.execute({ weight: "heavy" }, h.ctx());
    const fromTool = toolCooling.structuredContent.hosts[0];
    assert.equal(fromTool.elasticState, cooling.elasticState);
    assert.equal(fromTool.admitted, cooling.admitted);
    assert.equal(fromTool.reason, cooling.reason);
    assert.ok(toolCooling.text.includes("刚派出任务，约 20 秒后再看"));
    assert.equal(toolCooling.text.includes("刚派单冷却中"), false);
    const denied = h.service.tryClaimDispatch(h.serverId, "heavy");
    assert.equal(denied.granted, false);
    assert.equal(denied.reason, cooling.reason);
  } finally {
    h.dispose();
  }
});

test("R178-P3 13 REV178-01 pure reconciliation is chronological: forward, reverse and arbitrary session order always retire r-old against older S1 and r-mid against newer S2", () => {
  const serverId = "srv-r4-order-pure";
  const now = T0 + 6_000;
  // S1 landed first (older createdAt), S2 landed second. The API commonly returns newest-first [S2, S1].
  const s1 = session("S1", "running", T0 + 1_000, { weight: "heavy" });
  const s2 = session("S2", "running", T0 + 2_000, { weight: "light" });
  const rOld = reservation("r-old", serverId, "heavy", T0, { knownSessionIds: [] });
  // r-mid was claimed after S1 was already known and before S2 appeared.
  const rMid = reservation("r-mid", serverId, "normal", T0 + 1_500, { knownSessionIds: ["S1"] });
  for (const sessions of [[s1, s2], [s2, s1]]) {
    const host = { serverId, sessions };
    const active = getActiveHostReservations([rOld, rMid], host, now);
    assert.deepEqual(active.map((entry) => entry.id), [], `both reservations must retire 1-to-1 for session order ${sessions.map((s) => s.id).join(",")}`);
    const memory = advanceObservationMemory(createHostObservationMemory(), [host], now, [rOld, rMid], undefined);
    const entries = memory.hosts[serverId];
    assert.equal(entries.S1.reservationId, "r-old", `older S1 belongs to earliest r-old under order ${sessions.map((s) => s.id).join(",")}`);
    assert.equal(entries.S2.reservationId, "r-mid", `newer S2 belongs to later r-mid under order ${sessions.map((s) => s.id).join(",")}`);
    assert.equal(entries.S1.firstObservedAt, T0);
    assert.equal(entries.S2.firstObservedAt, T0 + 1_500);
  }
});

test("R178-P3 14 REV178-01 virtual ledger and score are bit-identical under every sessions/reservations permutation", () => {
  const serverId = "srv-r4-order-eval";
  const now = T0 + 6_000;
  const s1 = session("S1", "running", T0 + 1_000, { weight: "heavy" });
  const s2 = session("S2", "running", T0 + 2_000, { weight: "light" });
  const rOld = reservation("r-old", serverId, "heavy", T0, { knownSessionIds: [] });
  const rMid = reservation("r-mid", serverId, "normal", T0 + 1_500, { knownSessionIds: ["S1"] });
  const evalOrder = (sessions, reservations) => evaluateElasticSchedule({
    now,
    taskWeight: "heavy",
    reservations,
    observationMemory: createHostObservationMemory(),
    hosts: [{
      serverId, online: true, reachable: true, status: "ok", runningCount: 2,
      running: [{ id: "S1", weight: "heavy" }, { id: "S2", weight: "light" }],
      sessions,
      telemetry: signal(serverId, { sampledAt: now, cpuAvg60s: 0.1, cpuShortRatio: 0.1, availMemMB: 32_768 }),
    }],
  }).hosts[0];
  const forward = evalOrder([s1, s2], [rOld, rMid]);
  // Correct chronology at now=T0+6000: r-old(heavy, claimed T0) anchors S1 at 6s served → w=0.70;
  // r-mid at T0+1500 anchors S2 at 4.5s served → w=0.775. pending reservations are both retired.
  close(forward.pendingBufferMB, 0, 1e-12, "both reservations retired");
  close(forward.runningBufferMB, 1024 * 0.7 + 256 * 0.775, 1e-9, "weighted observed heavy(S1)+light(S2)");
  close(forward.virtualMemMB, 1024 * 0.7 + 256 * 0.775 + 1024, 1e-9, "observed + pending heavy task");
  close(forward.virtualCores, 1 * 0.7 + 0.25 * 0.775 + 1, 1e-12, "weighted observed cores + pending task");
  assert.equal(forward.elasticState, "open");
  assert.equal(forward.admitted, true);
  const snapshotOf = (ev) => ({
    pendingBufferMB: ev.pendingBufferMB,
    runningBufferMB: ev.runningBufferMB,
    pendingTaskBufferMB: ev.pendingTaskBufferMB,
    runningCoresExposed: ev.virtualCores - 1,
    virtualMemMB: ev.virtualMemMB,
    virtualCores: ev.virtualCores,
    projectedMemAvailMB: ev.projectedMemAvailMB,
    projectedCpu60s: ev.projectedCpu60s,
    projectedCpuPeak: ev.projectedCpuPeak,
    netFreeCores: ev.netFreeCores,
    netFreeMemGB: ev.netFreeMemGB,
    score: ev.score,
    admitted: ev.admitted,
    elasticState: ev.elasticState,
    reason: ev.reason,
  });
  const expected = snapshotOf(forward);
  for (const [sessions, reservations, label] of [
    [[s2, s1], [rOld, rMid], "reverse sessions"],
    [[s2, s1], [rMid, rOld], "reverse sessions + reverse reservations"],
    [[s1, s2], [rMid, rOld], "reverse reservations"],
  ]) {
    assert.deepEqual(snapshotOf(evalOrder(sessions, reservations)), expected, `permutation changed ledger: ${label}`);
  }
});

test("R178-P3 15 REV178-01 real HostLoadService heavy-then-light claims with newest-first API return: exact 448MB / 0.4375 observed charge, +384MB / +0.375 avoided", async () => {
  const run = async (order) => {
    const h = harness({ serverId: "srv-r4-order-service" });
    try {
      await h.snapshot();
      const cOld = h.service.tryClaimDispatch(h.serverId, "heavy");
      assert.equal(cOld.granted, true, cOld.reason);
      // The second light claim happens 10s later, still before either child appears.
      h.clock.now = T0 + 10_000;
      const cLight = h.service.tryClaimDispatch(h.serverId, "light");
      assert.equal(cLight.granted, true, cLight.reason);
      h.clock.now = T0 + 15_000;
      const heavyS1 = runningAgent("child-heavy-S1", T0 + 11_000, "heavy");
      const lightS2 = runningAgent("child-light-S2", T0 + 12_000, "light");
      // Production agents.list typically returns updatedAt/newest first: S2 before older S1.
      h.setAgents(order === "reverse" ? [lightS2, heavyS1] : [heavyS1, lightS2]);
      const snap = await h.snapshot("heavy");
      const entry = snap.hosts[0];
      const memory = h.service.getObservationMemory().hosts[h.serverId];
      return {
        claims: [cOld.claim.id, cLight.claim.id],
        active: h.service.getActiveReservations().map((entry) => entry.id),
        s1Owner: memory["child-heavy-S1"].reservationId,
        s2Owner: memory["child-light-S2"].reservationId,
        snapshot: {
          pendingBufferMB: entry.pendingBufferMB,
          runningBufferMB: entry.runningBufferMB,
          pendingTaskBufferMB: entry.pendingTaskBufferMB,
          virtualMemMB: entry.virtualMemMB,
          virtualCores: entry.virtualCores,
          projectedMemAvailMB: entry.projectedMemAvailMB,
          projectedCpu60s: entry.projectedCpu60s,
          projectedCpuPeak: entry.projectedCpuPeak,
          netFreeCores: entry.netFreeCores,
          netFreeMemGB: entry.netFreeMemGB,
          score: entry.elasticScore,
          elasticState: entry.elasticState,
          admitted: entry.admitted,
          reason: entry.reason,
        },
      };
    } finally {
      h.dispose();
    }
  };
  const forward = await run("forward");
  const reverse = await run("reverse");
  for (const [label, result] of [["forward oldest-first", forward], ["reverse newest-first", reverse]]) {
    assert.deepEqual(result.active, [], `${label}: both claims must be retired 1-to-1`);
    assert.equal(result.s1Owner, result.claims[0], `${label}: older heavy S1 must be owned by first heavy claim`);
    assert.equal(result.s2Owner, result.claims[1], `${label}: newer light S2 must be owned by later light claim`);
    const s = result.snapshot;
    // r-old claimed T0 served now-T0=15s → w=0.25 on heavy S1: 1024×0.25=256MB, 1×0.25=0.25 core.
    // r-light claimed T0+10s served5s → w=0.75 on light S2: 256×0.75=192MB, 0.25×0.75=0.1875 core.
    close(s.pendingBufferMB, 0, 1e-12, `${label}: pending reservations`);
    close(s.runningBufferMB, 448, 1e-9, `${label}: observed running memory 256+192, not 768+64=832`);
    close(s.virtualMemMB, 448 + 1024, 1e-9, `${label}: observed + pending heavy task`);
    close(s.virtualCores, 0.4375 + 1, 1e-12, `${label}: observed cores 0.25+0.1875 + pending heavy 1, not 0.8125+1`);
    close(s.projectedCpu60s, 0.2 + 1.4375 / 8, 1e-12, `${label}: projected CPU uses exact ledger`);
    assert.equal(s.elasticState, "open");
    assert.equal(s.admitted, true);
    assert.equal(s.score, 32.525, "same projected score under either API return order");
  }
  assert.deepEqual(reverse.claims, forward.claims);
  // Independent services with the same deterministic clock produce the same timestamped claim IDs.
  assert.deepEqual(reverse.snapshot, forward.snapshot, "newest-first API order must be bit-identical to oldest-first");
  // Explicitly quantify the avoided regression from the reversed order.
  const wrongRunningMB = 1024 * 0.75 + 256 * 0.25;
  const wrongCores = 1 * 0.75 + 0.25 * 0.25;
  close(wrongRunningMB - reverse.snapshot.runningBufferMB, 384, 1e-9, "avoided +384MB double-wrong-weight charge");
  close(wrongCores - (reverse.snapshot.virtualCores - 1), 0.375, 1e-12, "avoided +0.375 core wrong-weight charge");
});

test("R178-P3 16 Z1 legacy non-authoritative degraded branch never admits a second route while half_open probe is in flight or an unretired probe reservation exists", () => {
  const now = T0 + 45_000;
  const failed = session("bad", "error", T0, { lastError: "429 rate limited" });
  // Cold-start observation memory: the brand-new running probe is first seen after backoff expiry,
  // is still inside its 5s stability window (probeInFlight=true), while its historical createdAt
  // already carries full pacing progress so the old degraded guard alone would fall through.
  const probeRunning = session("probe-running", "running", T0 + 10_000, { weight: "heavy", updatedAtMs: now });
  const degradedHost = (sessions) => ({
    serverId: "srv-r4-z1-degraded", online: true, reachable: true, status: "ok",
    runningCount: 0, running: [], telemetry: null, sessions,
  });
  const observedProbe = evaluateElasticSchedule({
    now, taskWeight: "heavy", hosts: [degradedHost([failed, probeRunning])], observationMemory: createHostObservationMemory(),
  }).hosts[0];
  assert.equal(observedProbe.elasticState, "half_open", "in-flight observed probe must report half_open");
  assert.equal(observedProbe.admitted, false, "degraded branch must not admit a second route past probeInFlight");
  assert.match(observedProbe.reason, /^半开试探中/);

  const probeRes = reservation("probe-degraded", "srv-r4-z1-degraded", "heavy", now, { probe: true, knownSessionIds: ["bad"] });
  const reservedProbe = evaluateElasticSchedule({
    now, taskWeight: "heavy", hosts: [degradedHost([failed])], reservations: [probeRes],
  }).hosts[0];
  assert.equal(reservedProbe.elasticState, "half_open", "unretired local probe reservation must hold the single half_open slot");
  assert.equal(reservedProbe.admitted, false);
  assert.match(reservedProbe.reason, /^半开试探中/);

  // Control: a non-half_open legacy degraded host with zero observed runs still admits one degraded task.
  const control = evaluateElasticSchedule({ now, taskWeight: "heavy", hosts: [degradedHost([])] }).hosts[0];
  assert.equal(control.elasticState, "degraded");
  assert.equal(control.admitted, true);
  assert.equal(control.reason, "未装采集降级(0在跑可接1路)");
});

test("R178-P3 17 REV178-01-R4 positive +3000ms target clock skew: future-clamped sessions keep same-host rawCreatedAt order z-old-child(14.0s) before a-new-child(14.8s) in both weight directions", () => {
  const now = T0 + 12_000;
  const serverId = "srv-r5-skew";
  // Target clock is +3000ms fast: both raw target timestamps lie ahead of controller now+12.0s
  // (but inside the +5s tolerance), so both clamp to the SAME effectiveCreatedAt=now.
  const zOld = session("z-old-child", "running", T0 + 14_000, { weight: "heavy" });
  const aNew = session("a-new-child", "running", T0 + 14_800, { weight: "light" });
  const zClock = resolveObservedSessionClock(zOld, now);
  const aClock = resolveObservedSessionClock(aNew, now);
  assert.equal(zClock.rawCreatedAt, T0 + 14_000);
  assert.equal(aClock.rawCreatedAt, T0 + 14_800);
  assert.equal(zClock.effectiveCreatedAt, now, "future raw timestamp must still clamp to controller now");
  assert.equal(aClock.effectiveCreatedAt, now, "future raw timestamp must still clamp to controller now");
  assert.equal(zClock.createdFutureClamped, true);
  assert.equal(aClock.createdFutureClamped, true);
  assert.ok("a-new-child" < "z-old-child", "id tie-break alone would put the newer session first");

  for (const [oldWeight, newWeight] of [["heavy", "light"], ["light", "heavy"]]) {
    const rOld = reservation("r-old", serverId, oldWeight, T0, { knownSessionIds: [] });
    const rNew = reservation("r-new", serverId, newWeight, T0 + 2_000, { knownSessionIds: [] });
    const zTask = { id: "z-old-child", weight: oldWeight };
    const aTask = { id: "a-new-child", weight: newWeight };
    for (const sessions of [[zOld, aNew], [aNew, zOld]]) {
      const host = { serverId, sessions };
      assert.deepEqual(getActiveHostReservations([rOld, rNew], host, now).map((entry) => entry.id), [], `both reservations retire for ${oldWeight}->${newWeight}`);
      const memory = advanceObservationMemory(createHostObservationMemory(), [host], now, [rOld, rNew], undefined);
      const entries = memory.hosts[serverId];
      assert.equal(entries["z-old-child"].reservationId, "r-old", `raw target 14.0s is older than 14.8s even though ids are reversed (${oldWeight}/${newWeight})`);
      assert.equal(entries["a-new-child"].reservationId, "r-new");
      // Anchors/pacing still derive from controller-local reservation times, never from the fast
      // target raw timestamps: raw only breaks ties between otherwise identical clamped instants.
      assert.equal(entries["z-old-child"].firstObservedAt, T0);
      assert.equal(entries["a-new-child"].firstObservedAt, T0 + 2_000);
      assert.equal(entries["z-old-child"].pacingServedMs, 12_000);
      assert.equal(entries["a-new-child"].pacingServedMs, 10_000);
    }
    const evalOrder = (running, sessions) => evaluateElasticSchedule({
      now, taskWeight: "heavy", reservations: [rOld, rNew], observationMemory: createHostObservationMemory(),
      hosts: [{
        serverId, online: true, reachable: true, status: "ok", runningCount: 2, running, sessions,
        telemetry: signal(serverId, { sampledAt: now, cpuAvg60s: 0.1, cpuShortRatio: 0.1, availMemMB: 32_768 }),
      }],
    }).hosts[0];
    const forward = evalOrder([zTask, aTask], [zOld, aNew]);
    // Controller-local anchors: r-old at T0 served 12s → w=0.40; r-new at T0+2s served 10s → w=0.50.
    const expectedRunningMB = TASK_MEMORY_BUFFER_MB[oldWeight] * 0.4 + TASK_MEMORY_BUFFER_MB[newWeight] * 0.5;
    const expectedRunningCores = policy.TASK_CPU_CORES_BUFFER[oldWeight] * 0.4 + policy.TASK_CPU_CORES_BUFFER[newWeight] * 0.5;
    close(forward.pendingBufferMB, 0, 1e-12);
    close(forward.runningBufferMB, expectedRunningMB, 1e-9, `clamped effective time still decays by controller anchors (${oldWeight}->${newWeight})`);
    close(forward.virtualCores, expectedRunningCores + 1, 1e-12);
    assert.equal(forward.elasticState, "open");
    assert.equal(forward.admitted, true);
    for (const [running, sessions] of [
      [[zTask, aTask], [aNew, zOld]],
      [[aTask, zTask], [zOld, aNew]],
      [[aTask, zTask], [aNew, zOld]],
    ]) {
      const permuted = evalOrder(running, sessions);
      assert.equal(permuted.runningBufferMB, forward.runningBufferMB, `exact runningBufferMB for ${oldWeight}->${newWeight}`);
      assert.equal(permuted.virtualCores, forward.virtualCores, `exact virtualCores for ${oldWeight}->${newWeight}`);
      assert.equal(permuted.projectedCpu60s, forward.projectedCpu60s);
      assert.equal(permuted.score, forward.score);
      assert.equal(permuted.admitted, true);
    }
  }
});

test("R178-P3 18 REV178-01-BIT raw IEEE-754 bit-identical accumulation: heavy 9153ms / normal 14765ms / light 2617ms across all 6 running x 6 sessions permutations", () => {
  const now = T0 + 100_000;
  const serverId = "srv-r5-bit";
  const specs = [
    { id: "child-heavy", weight: "heavy", servedMs: 9_153 },
    { id: "child-normal", weight: "normal", servedMs: 14_765 },
    { id: "child-light", weight: "light", servedMs: 2_617 },
  ];
  const permutations = (items) => items.length <= 1 ? [items] : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
  const tasks = specs.map(({ id, weight }) => ({ id, weight }));
  const sessions = specs.map(({ id, weight, servedMs }) => session(id, "running", now - servedMs, { weight }));
  const runningPermutations = permutations(tasks);
  const sessionPermutations = permutations(sessions);
  assert.equal(runningPermutations.length, 6);
  assert.equal(sessionPermutations.length, 6);
  const bitsOf = (value) => {
    assert.equal(typeof value, "number", `expected an actual numeric public field, got ${typeof value}`);
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, false);
    return view.getBigUint64(0, false).toString(16).padStart(16, "0");
  };
  const fields = ["runningBufferMB", "virtualMemMB", "virtualCores", "projectedCpu60s", "projectedCpuPeak", "netFreeCores", "netFreeMemGB", "score"];
  let referenceBits = null;
  let referenceDirect = null;
  let cases = 0;
  for (const running of runningPermutations) {
    for (const orderedSessions of sessionPermutations) {
      cases += 1;
      const tag = `running=[${running.map((task) => task.id).join(",")}] sessions=[${orderedSessions.map((entry) => entry.id).join(",")}]`;
      const direct = computeRunningVirtualBuffers({ runningCount: 3, running, sessions: orderedSessions }, { now });
      const directBits = { memMB: bitsOf(direct.memMB), cpuCores: bitsOf(direct.cpuCores) };
      const evaluated = evaluateElasticSchedule({
        now, taskWeight: "heavy",
        hosts: [{
          serverId, online: true, reachable: true, status: "ok", runningCount: 3, running, sessions: orderedSessions,
          telemetry: signal(serverId, { sampledAt: now, cpuAvg60s: 0.1, cpuShortRatio: 0.1, availMemMB: 32_768 }),
        }],
      }).hosts[0];
      const currentBits = Object.fromEntries(fields.map((field) => [field, bitsOf(evaluated[field])]));
      if (referenceBits === null) {
        referenceBits = currentBits;
        referenceDirect = directBits;
      } else {
        assert.deepEqual(directBits, referenceDirect, `computeRunningVirtualBuffers raw f64 bits drifted: ${tag}`);
        for (const field of fields) {
          assert.equal(currentBits[field], referenceBits[field], `${field} IEEE-754 bits changed (${currentBits[field]} !== ${referenceBits[field]}): ${tag}`);
        }
      }
    }
  }
  assert.equal(cases, 36, "all 6 running permutations x all 6 sessions permutations evaluated");
});
