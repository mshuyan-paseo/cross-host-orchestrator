import assert from "node:assert/strict";
import { test } from "node:test";
import * as telemetry from "../server/host-telemetry.ts";
import * as scheduler from "../server/elastic-scheduler.ts";
import * as transport from "../server/telemetry-transport.ts";
import { createHostLoadService } from "../server/host-load.ts";

/**
 * R123 r8 final seal tests (R7-01): monotonic accumulated `pacingServedMs` + optional `monotonicNow`
 * eliminate wall-clock rollback regression in warmup pacing.
 *
 * Red baseline is commit c006ceb015b931c8f51e48a8160a1b3fca9b0316.
 *
 * R7-01: when an older healthy witness (`healthy-probe`, running or idle) remains listed and the
 * controller wall clock rolls back (-30s / -59s / -3h), the error backoff expires cleanly at
 * rolledNow + 45s, but wall-clock warmup `now - firstObservedAt` went negative and trapped the host
 * in `warming / admitted=false` for up to ~3 hours.
 */

const T0 = 1_970_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const SELF = "srv-self";
const SERVER = "srv-a";

function r8Signal(serverId, sampledAt) {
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

function r8Host(sessions, now) {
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
    telemetry: r8Signal(SERVER, now - 1000),
  };
}

function scanMemory(memory, sessions, now, monotonicNow) {
  return scheduler.advanceObservationMemory(memory, [{ serverId: SERVER, sessions }], now, null, monotonicNow);
}

function evalAt(sessions, memory, now, monotonicNow) {
  return scheduler.evaluateElasticSchedule({
    now,
    ...(monotonicNow !== undefined ? { monotonicNow } : {}),
    hosts: [r8Host(sessions, now)],
    observationMemory: memory,
  }).hosts[0];
}

function buildRecoveredMemory(probeStatus = "running") {
  const slowInit = rawSession("slow-one", "initializing", T0, { updatedMs: T0 });
  const slowRun = rawSession("slow-one", "running", T0, {
    updatedMs: T0 + 25_000,
    labels: { "cross-host-orchestrator.task-weight": "heavy" },
  });
  const probe = rawSession("healthy-probe", probeStatus, T0 + 64_000, {
    updatedMs: T0 + 64_000,
    labels: probeStatus === "running" ? { "cross-host-orchestrator.task-weight": "heavy" } : {},
  });
  let memory = scheduler.createHostObservationMemory();
  memory = scanMemory(memory, [slowInit], T0 + 19_000);
  memory = scanMemory(memory, [slowRun], T0 + 25_000);
  memory = scanMemory(memory, [slowRun, probe], T0 + 64_000);
  memory = scanMemory(memory, [slowRun, probe], T0 + 69_000);
  return { memory, slowRun, probe };
}

function createR8Harness(startNow, { serverId = SERVER, label = "A桌机", startMonotonic } = {}) {
  let now = startNow;
  let mono = startMonotonic;
  let agents = [];
  let signal = r8Signal(serverId, now - 1000);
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
    ...(startMonotonic !== undefined ? { monotonicNow: () => mono } : {}),
    perHostTimeoutMs: 400,
    directoryTimeoutMs: 400,
    overallTimeoutMs: 2000,
  });
  return {
    service,
    setNow(next) {
      now = next;
      signal = r8Signal(serverId, next - 1000);
    },
    setMonotonic(next) {
      mono = next;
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
/* R7-01 pure: keep [slowRun, healthyProbe(running|idle), newErr] under -30s / -59s / -3h        */
/* --------------------------------------------------------------------------------------------- */

test("R123r8 R7-01 pure: with slowRun and healthy-probe (running or idle) still listed, -30s/-59s/-3h rollback reaches half_open admitted=true at exact +45s instead of warming", () => {
  const modes = [
    { name: "-30s", rolledNow: T0 + 39_000 },
    { name: "-59s", rolledNow: T0 + 10_000 },
    { name: "-3h", rolledNow: T0 + 69_000 - 3 * 3_600_000 },
  ];
  const backingOffOffsets = [0, 1_000, 10_000, 30_000, 44_999];

  for (const probeStatus of ["running", "idle"]) {
    for (const mode of modes) {
      const { memory: recovered, slowRun, probe } = buildRecoveredMemory(probeStatus);
      const newErr = rawSession("new-err-after-rollback", "error", T0 + 80_000, {
        updatedMs: T0 + 80_000,
        lastError: "HTTP 429",
      });
      const sessions = [slowRun, probe, newErr];
      let mem = recovered;

      for (const offset of backingOffOffsets) {
        const t = mode.rolledNow + offset;
        mem = scanMemory(mem, sessions, t);
        const ev = evalAt(sessions, mem, t);
        assert.equal(ev.elasticState, "backing_off", `${probeStatus}/${mode.name} +${offset}ms backing_off (got ${ev.elasticState} ${ev.reason})`);
        assert.equal(ev.admitted, false, `${probeStatus}/${mode.name} +${offset}ms admitted=false`);
      }

      const t45 = mode.rolledNow + 45_000;
      mem = scanMemory(mem, sessions, t45);
      const ev45 = evalAt(sessions, mem, t45);
      assert.equal(
        ev45.elasticState,
        "half_open",
        `${probeStatus}/${mode.name} +45s must enter half_open, never stuck in warming (got ${ev45.elasticState} ${ev45.reason})`,
      );
      assert.equal(ev45.admitted, true, `${probeStatus}/${mode.name} +45s admitted=true`);
    }
  }
});

/* --------------------------------------------------------------------------------------------- */
/* R7-01 service: real HostLoadService keeping [slowRun, healthyProbe(running|idle), newErr]     */
/* --------------------------------------------------------------------------------------------- */

test("R123r8 R7-01 service: real HostLoadService with unarchived slowRun + healthy-probe (running or idle) admits half_open at exact +45s after -30s/-59s/-3h rollback", async () => {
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

  for (const probeStatus of ["running", "idle"]) {
    for (const mode of modes) {
      const slowInit = rawSession("slow-one", "initializing", T0, { updatedMs: T0 });
      const slowRun = rawSession("slow-one", "running", T0, {
        updatedMs: T0 + 25_000,
        labels: { "cross-host-orchestrator.task-weight": "heavy" },
      });
      const probe = rawSession("healthy-probe", probeStatus, T0 + 64_000, {
        updatedMs: T0 + 64_000,
        labels: probeStatus === "running" ? { "cross-host-orchestrator.task-weight": "heavy" } : {},
      });
      const h = createR8Harness(T0);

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

      const newErr = rawSession("new-err-after-rollback", "error", T0 + 80_000, {
        updatedMs: T0 + 80_000,
        lastError: "HTTP 429",
      });
      const liveSessions = [slowRun, probe, newErr];

      for (const step of expectedBackingOff) {
        h.setNow(mode.rolledNow + step.offset);
        h.setAgents(liveSessions);
        const snap = await h.scan();
        const host = snap.hosts[0];
        assert.equal(host.elasticState, "backing_off", `${probeStatus}/${mode.name} +${step.offset}ms state`);
        assert.equal(host.admitted, false, `${probeStatus}/${mode.name} +${step.offset}ms admitted=false`);
        assert.equal(host.reason, `退避中(429,剩${step.remainingSec}s)`, `${probeStatus}/${mode.name} +${step.offset}ms countdown`);
      }

      h.setNow(mode.rolledNow + 45_000);
      h.setAgents(liveSessions);
      const snap45 = await h.scan();
      const host45 = snap45.hosts[0];
      assert.equal(
        host45.elasticState,
        "half_open",
        `${probeStatus}/${mode.name} +45s must admit half_open with probe still listed (got ${host45.elasticState} ${host45.reason})`,
      );
      assert.equal(host45.admitted, true, `${probeStatus}/${mode.name} +45s admitted=true`);
    }
  }
});

/* --------------------------------------------------------------------------------------------- */
/* Monotonic pacingServedMs: 20s served before -3h rollback freezes (no rewind, no early release)*/
/* --------------------------------------------------------------------------------------------- */

test("R123r8 pacingServedMs continuity: a session with 20s served before a -3h rollback stays warming until +24.999s and opens at exact +25s (total 45s)", async () => {
  const s1 = rawSession("normal-task", "running", T0, {
    updatedMs: T0,
    labels: { "cross-host-orchestrator.task-weight": "heavy" },
  });

  // 1. Pure function verification
  let mem = scheduler.createHostObservationMemory();
  mem = scanMemory(mem, [s1], T0);
  assert.equal(mem.hosts[SERVER]["normal-task"].pacingServedMs, 0);
  assert.equal(evalAt([s1], mem, T0).elasticState, "warming");

  mem = scanMemory(mem, [s1], T0 + 20_000);
  assert.equal(mem.hosts[SERVER]["normal-task"].pacingServedMs, 20_000);
  const ev20 = evalAt([s1], mem, T0 + 20_000);
  assert.equal(ev20.elasticState, "warming");
  assert.equal(ev20.admitted, false);
  assert.equal(ev20.reason, "观察中(剩25s)");

  // Roll back -3h: served progress freezes at 20s and re-anchors lastWallClockAt to rolledNow.
  const rolledNow = T0 + 20_000 - 3 * 3_600_000;
  mem = scanMemory(mem, [s1], rolledNow);
  assert.equal(mem.hosts[SERVER]["normal-task"].pacingServedMs, 20_000, "rollback never rewinds pacingServedMs");
  assert.equal(mem.hosts[SERVER]["normal-task"].lastWallClockAt, rolledNow, "rollback re-anchors lastWallClockAt");
  const evRolled0 = evalAt([s1], mem, rolledNow);
  assert.equal(evRolled0.elasticState, "warming");
  assert.equal(evRolled0.admitted, false);
  assert.equal(evRolled0.reason, "观察中(剩25s)");

  // +24.999s after rollback (44.999s total served): must NOT release early.
  const evAlmost = evalAt([s1], mem, rolledNow + 24_999);
  assert.equal(evAlmost.elasticState, "warming", "must not release 1ms early");
  assert.equal(evAlmost.admitted, false);
  assert.equal(evAlmost.reason, "观察中(剩1s)");

  // +25s after rollback (45.000s total served): releases on the exact millisecond.
  mem = scanMemory(mem, [s1], rolledNow + 25_000);
  assert.equal(mem.hosts[SERVER]["normal-task"].pacingServedMs, 45_000);
  const evDone = evalAt([s1], mem, rolledNow + 25_000);
  assert.equal(evDone.elasticState, "open");
  assert.equal(evDone.admitted, true);

  // 2. Real HostLoadService verification of the same sequence
  const h = createR8Harness(T0);
  h.setAgents([s1]);
  const s0 = await h.scan();
  assert.equal(s0.hosts[0].elasticState, "warming");
  assert.equal(s0.hosts[0].reason, "观察中(剩45s)");

  h.setNow(T0 + 20_000);
  const s20 = await h.scan();
  assert.equal(s20.hosts[0].elasticState, "warming");
  assert.equal(s20.hosts[0].reason, "观察中(剩25s)");

  h.setNow(rolledNow);
  const sr0 = await h.scan();
  assert.equal(sr0.hosts[0].elasticState, "warming");
  assert.equal(sr0.hosts[0].reason, "观察中(剩25s)");

  h.setNow(rolledNow + 24_999);
  const srAlmost = await h.scan();
  assert.equal(srAlmost.hosts[0].elasticState, "warming");
  assert.equal(srAlmost.hosts[0].admitted, false);
  assert.equal(srAlmost.hosts[0].reason, "观察中(剩1s)");

  h.setNow(rolledNow + 25_000);
  const srDone = await h.scan();
  assert.equal(srDone.hosts[0].elasticState, "open");
  assert.equal(srDone.hosts[0].admitted, true);
});

/* --------------------------------------------------------------------------------------------- */
/* Explicit monotonicNow: immune to wall-clock +10min forward jump and -3h rollback              */
/* --------------------------------------------------------------------------------------------- */

test("R123r8 monotonicNow mode: wall-clock +10min forward jump never releases pacing early, and -3h rollback still releases at real 45s", async () => {
  const s1 = rawSession("mono-task", "running", T0, {
    updatedMs: T0,
    labels: { "cross-host-orchestrator.task-weight": "heavy" },
  });

  // Part A (pure + service): wall clock jumps +10min (+600_000ms) while monotonic clock moves only +10s/+44.999s/+45s.
  let memJump = scheduler.createHostObservationMemory();
  memJump = scanMemory(memJump, [s1], T0, 1_000);
  assert.equal(memJump.hosts[SERVER]["mono-task"].lastMonotonicAt, 1_000);

  const wallPlus10m = T0 + 10 * 60_000;
  memJump = scanMemory(memJump, [s1], wallPlus10m, 11_000);
  assert.equal(memJump.hosts[SERVER]["mono-task"].pacingServedMs, 10_000, "monotonic delta=10s despite +10min wall jump");
  const evJump10 = evalAt([s1], memJump, wallPlus10m, 11_000);
  assert.equal(evJump10.elasticState, "warming");
  assert.equal(evJump10.admitted, false);
  assert.equal(evJump10.reason, "观察中(剩35s)");

  // Even +11min wall jump (beyond 600s wall TTL) must not evict entry when monotonic age is only 44.999s.
  const wallPlus11m = T0 + 11 * 60_000;
  const evJumpAlmost = evalAt([s1], memJump, wallPlus11m, 45_999);
  assert.equal(evJumpAlmost.elasticState, "warming", "still warming at 44.999s monotonic despite +11min wall jump");
  assert.equal(evJumpAlmost.admitted, false);
  assert.equal(evJumpAlmost.reason, "观察中(剩1s)");

  const evJump45 = evalAt([s1], memJump, wallPlus11m, 46_000);
  assert.equal(evJump45.elasticState, "open", "releases cleanly at exact 45s monotonic");
  assert.equal(evJump45.admitted, true);

  // Part B (HostLoadService with explicit monotonicNow): wall clock jumps +10min AND rolls back -3h.
  const h = createR8Harness(T0, { startMonotonic: 5_000 });
  h.setAgents([s1]);
  const a0 = await h.scan();
  assert.equal(a0.hosts[0].elasticState, "warming");
  assert.equal(a0.hosts[0].reason, "观察中(剩45s)");

  // Wall clock jumps +10min, monotonic only advances +15s -> 30s left.
  h.setNow(T0 + 10 * 60_000);
  h.setMonotonic(20_000);
  const a1 = await h.scan();
  assert.equal(a1.hosts[0].elasticState, "warming");
  assert.equal(a1.hosts[0].admitted, false);
  assert.equal(a1.hosts[0].reason, "观察中(剩30s)");

  // Wall clock rolls back -3h, monotonic advances another +29.999s (total 44.999s) -> 1s left.
  h.setNow(T0 - 3 * 3_600_000);
  h.setMonotonic(49_999);
  const a2 = await h.scan();
  assert.equal(a2.hosts[0].elasticState, "warming");
  assert.equal(a2.hosts[0].admitted, false);
  assert.equal(a2.hosts[0].reason, "观察中(剩1s)");

  // Monotonic hits +45s (50_000) while wall clock is still -3h -> releases on the exact millisecond.
  h.setMonotonic(50_000);
  const a3 = await h.scan();
  assert.equal(a3.hosts[0].elasticState, "open");
  assert.equal(a3.hosts[0].admitted, true);
});
