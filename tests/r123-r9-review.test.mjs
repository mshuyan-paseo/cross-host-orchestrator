import assert from "node:assert/strict";
import { test } from "node:test";
import * as telemetry from "../server/host-telemetry.ts";
import * as scheduler from "../server/elastic-scheduler.ts";
import * as transport from "../server/telemetry-transport.ts";
import { createHostLoadService } from "../server/host-load.ts";

/**
 * R123 r9 final seal tests:
 *  - R8-01: restrict `historicalOnFirstSight` to cold start (`!hostInitialized`) so a brand-new
 *    session on a hot host always starts with `pacingServedMs = 0` and serves the full 45s warmup
 *    even when the target clock lags 100s or the controller wall clock jumps forward +10min under
 *    `monotonicNow`, while cold-start first scans still avoid locking pre-existing old sessions.
 *  - W1: reservations carry optional monotonic bounds (`claimedMonotonicAt` / `expiresMonotonicAt`)
 *    so pending reservations expire on schedule and preserve served progress across -3h wall-clock
 *    rollbacks under `monotonicNow`, and cap wall-clock-only remaining time at `HOST_RESERVATION_TTL_MS`
 *    (45s) instead of inflating to ~3 hours.
 *
 * Red baseline is commit 88cc66e234fe8d1e9e61190e128af60fd18f469a.
 */

const T0 = 1_970_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const SELF = "srv-self";
const SERVER = "srv-a";

function r9Signal(serverId, sampledAt) {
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

function r9Host(sessions, now) {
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
    telemetry: r9Signal(SERVER, now - 1000),
  };
}

function scanMemory(memory, sessions, now, monotonicNow, reservations = null) {
  return scheduler.advanceObservationMemory(memory, [{ serverId: SERVER, sessions }], now, reservations, monotonicNow);
}

function evalAt(sessions, memory, now, monotonicNow, reservations = null) {
  return scheduler.evaluateElasticSchedule({
    now,
    ...(monotonicNow !== undefined ? { monotonicNow } : {}),
    hosts: [r9Host(sessions, now)],
    observationMemory: memory,
    ...(reservations !== null ? { reservations } : {}),
  }).hosts[0];
}

function createR9Harness(startNow, { serverId = SERVER, label = "A桌机", startMonotonic } = {}) {
  let now = startNow;
  let mono = startMonotonic;
  let agents = [];
  let signal = r9Signal(serverId, now - 1000);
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
      signal = r9Signal(serverId, next - 1000);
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
/* R8-01 Scenario 1: hot host (empty first scan & existing-task first scan) + lagging -100s task */
/* --------------------------------------------------------------------------------------------- */

test("R123r9 R8-01 scenario 1: on a hot host (initialized via empty or non-empty scan), a newly appearing running task whose target clock lags 100s starts at pacingServedMs=0 and warms full 45s", async () => {
  const existingOld = rawSession("existing-old", "running", T0 - 120_000, {
    updatedMs: T0 - 120_000,
    labels: { "cross-host-orchestrator.task-weight": "heavy" },
  });
  const laggingNew = rawSession("lagging-new-task", "running", T0 - 20_000, {
    updatedMs: T0 - 20_000,
    labels: { "cross-host-orchestrator.task-weight": "heavy" },
  });

  // Pure function verification for both hot-init shapes: empty [] first scan and existing-task first scan.
  for (const mode of [
    { name: "empty-first-scan", initial: [] },
    { name: "existing-task-first-scan", initial: [existingOld] },
  ]) {
    let mem = scheduler.createHostObservationMemory();
    mem = scanMemory(mem, mode.initial, T0);
    assert.equal(mem.hostEpochs?.[SERVER]?.initialized, true, `${mode.name}: host must be initialized after first scan`);

    const sessions = [...mode.initial, laggingNew];
    const seenAt = T0 + 80_000; // target timestamp T0-20s lags local now by 100s
    mem = scanMemory(mem, sessions, seenAt);
    assert.equal(mem.hosts[SERVER]["lagging-new-task"].pacingServedMs, 0, `${mode.name}: hot brand-new lagging task starts at 0ms served`);

    const ev0 = evalAt(sessions, mem, seenAt);
    assert.equal(ev0.elasticState, "warming", `${mode.name} +0s: must be warming`);
    assert.equal(ev0.admitted, false, `${mode.name} +0s: must not admit`);
    assert.equal(ev0.reason, "观察中(剩45s)", `${mode.name} +0s: exact 45s remaining`);

    const evAlmost = evalAt(sessions, mem, seenAt + 44_999);
    assert.equal(evAlmost.elasticState, "warming", `${mode.name} +44.999s: still warming`);
    assert.equal(evAlmost.admitted, false, `${mode.name} +44.999s: admitted=false`);
    assert.equal(evAlmost.reason, "观察中(剩1s)", `${mode.name} +44.999s: 1s left`);

    mem = scanMemory(mem, sessions, seenAt + 45_000);
    const evDone = evalAt(sessions, mem, seenAt + 45_000);
    assert.equal(evDone.elasticState, "open", `${mode.name} +45s: opens on exact millisecond`);
    assert.equal(evDone.admitted, true, `${mode.name} +45s: admitted=true`);
  }

  // Real HostLoadService verification for both hot-init shapes.
  for (const mode of [
    { name: "service-empty-first-scan", initial: [] },
    { name: "service-existing-task-first-scan", initial: [existingOld] },
  ]) {
    const h = createR9Harness(T0);
    h.setAgents(mode.initial);
    const initSnap = await h.scan();
    assert.equal(initSnap.hosts[0].elasticState, "open", `${mode.name}: baseline open`);

    const seenAt = T0 + 80_000;
    const sessions = [...mode.initial, laggingNew];
    h.setNow(seenAt);
    h.setAgents(sessions);
    const s0 = await h.scan();
    assert.equal(h.service.getObservationMemory().hosts[SERVER]["lagging-new-task"].pacingServedMs, 0, `${mode.name}: pacingServedMs=0`);
    assert.equal(s0.hosts[0].elasticState, "warming", `${mode.name} +0s: warming`);
    assert.equal(s0.hosts[0].admitted, false, `${mode.name} +0s: admitted=false`);
    assert.equal(s0.hosts[0].reason, "观察中(剩45s)", `${mode.name} +0s: reason`);

    h.setNow(seenAt + 44_999);
    const sAlmost = await h.scan();
    assert.equal(sAlmost.hosts[0].elasticState, "warming", `${mode.name} +44.999s: warming`);
    assert.equal(sAlmost.hosts[0].admitted, false, `${mode.name} +44.999s: admitted=false`);

    h.setNow(seenAt + 45_000);
    const sDone = await h.scan();
    assert.equal(sDone.hosts[0].elasticState, "open", `${mode.name} +45s: open`);
    assert.equal(sDone.hosts[0].admitted, true, `${mode.name} +45s: admitted=true`);
  }
});

/* --------------------------------------------------------------------------------------------- */
/* R8-01 Scenario 2: hot host + explicit monotonicNow + wall clock jumps +10min then new task    */
/* --------------------------------------------------------------------------------------------- */

test("R123r9 R8-01 scenario 2: on a hot host with monotonicNow, a brand-new task seen after a +10min wall-clock jump starts at pacingServedMs=0 and warms full 45s on monotonic time", async () => {
  const wallJumpNow = T0 + 10 * 60_000;
  const newTask = rawSession("new-after-wall-jump", "running", T0, {
    updatedMs: T0,
    labels: { "cross-host-orchestrator.task-weight": "heavy" },
  });

  // Pure function verification
  let mem = scheduler.createHostObservationMemory();
  mem = scanMemory(mem, [], T0, 1_000);
  assert.equal(mem.hostEpochs?.[SERVER]?.initialized, true);

  mem = scanMemory(mem, [newTask], wallJumpNow, 2_000);
  assert.equal(mem.hosts[SERVER]["new-after-wall-jump"].pacingServedMs, 0, "pure: brand-new hot task must not skip warmup after +10min wall jump");
  const ev0 = evalAt([newTask], mem, wallJumpNow, 2_000);
  assert.equal(ev0.elasticState, "warming");
  assert.equal(ev0.admitted, false);
  assert.equal(ev0.reason, "观察中(剩45s)");

  const evAlmost = evalAt([newTask], mem, wallJumpNow, 46_999);
  assert.equal(evAlmost.elasticState, "warming");
  assert.equal(evAlmost.admitted, false);
  assert.equal(evAlmost.reason, "观察中(剩1s)");

  const evDone = evalAt([newTask], mem, wallJumpNow, 47_000);
  assert.equal(evDone.elasticState, "open");
  assert.equal(evDone.admitted, true);

  // Real HostLoadService verification with explicit monotonicNow
  const h = createR9Harness(T0, { startMonotonic: 5_000 });
  h.setAgents([]);
  const initSnap = await h.scan();
  assert.equal(initSnap.hosts[0].elasticState, "open");

  h.setNow(wallJumpNow);
  h.setMonotonic(6_000);
  h.setAgents([newTask]);
  const s0 = await h.scan();
  assert.equal(h.service.getObservationMemory().hosts[SERVER]["new-after-wall-jump"].pacingServedMs, 0, "service: pacingServedMs=0");
  assert.equal(s0.hosts[0].elasticState, "warming");
  assert.equal(s0.hosts[0].admitted, false);
  assert.equal(s0.hosts[0].reason, "观察中(剩45s)");

  h.setMonotonic(50_999);
  const sAlmost = await h.scan();
  assert.equal(sAlmost.hosts[0].elasticState, "warming");
  assert.equal(sAlmost.hosts[0].admitted, false);
  assert.equal(sAlmost.hosts[0].reason, "观察中(剩1s)");

  h.setMonotonic(51_000);
  const sDone = await h.scan();
  assert.equal(sDone.hosts[0].elasticState, "open");
  assert.equal(sDone.hosts[0].admitted, true);
});

/* --------------------------------------------------------------------------------------------- */
/* Cold-start positive control vs hot second scan                                                */
/* --------------------------------------------------------------------------------------------- */

test("R123r9 cold-start positive control: empty memory first scan sees 60s and 3h old running tasks as pacingServedMs=45000 (open, admitted=true) with or without monotonicNow, while a same-age task appearing on a subsequent hot scan warms 45s", async () => {
  const old60s = rawSession("old-60s", "running", T0 - 60_000, {
    updatedMs: T0 - 60_000,
    labels: { "cross-host-orchestrator.task-weight": "heavy" },
  });
  const old3h = rawSession("old-3h", "running", T0 - 3 * 3_600_000, {
    updatedMs: T0 - 3 * 3_600_000,
    labels: { "cross-host-orchestrator.task-weight": "heavy" },
  });
  const hotLagging = rawSession("hot-lagging-60s", "running", T0 - 60_000, {
    updatedMs: T0 - 60_000,
    labels: { "cross-host-orchestrator.task-weight": "heavy" },
  });

  for (const mono of [undefined, 10_000]) {
    const tag = mono === undefined ? "wall-only" : "with-monotonic";
    let mem = scheduler.createHostObservationMemory();
    mem = scanMemory(mem, [old60s, old3h], T0, mono);
    assert.equal(mem.hosts[SERVER]["old-60s"].pacingServedMs, scheduler.HOST_WARMUP_MS, `${tag}: cold 60s old task served=45000`);
    assert.equal(mem.hosts[SERVER]["old-3h"].pacingServedMs, scheduler.HOST_WARMUP_MS, `${tag}: cold 3h old task served=45000`);
    const evCold = evalAt([old60s, old3h], mem, T0, mono);
    assert.equal(evCold.elasticState, "open", `${tag}: cold-start old tasks never false-lock`);
    assert.equal(evCold.admitted, true, `${tag}: cold-start admitted=true`);

    // Contrast: now host is hot, a brand-new task with the exact same T0-60s timestamp MUST warm 45s.
    const nextMono = mono === undefined ? undefined : mono + 1_000;
    mem = scanMemory(mem, [old60s, old3h, hotLagging], T0 + 1_000, nextMono);
    assert.equal(mem.hosts[SERVER]["hot-lagging-60s"].pacingServedMs, 0, `${tag}: hot-scan brand-new task must warm 45s`);
    const evHot = evalAt([old60s, old3h, hotLagging], mem, T0 + 1_000, nextMono);
    assert.equal(evHot.elasticState, "warming", `${tag}: hot-scan brand-new task is warming`);
    assert.equal(evHot.admitted, false, `${tag}: hot-scan brand-new task admitted=false`);
  }

  // Real HostLoadService cold-start check (with and without monotonicNow)
  for (const startMonotonic of [undefined, 10_000]) {
    const h = createR9Harness(T0, { startMonotonic });
    h.setAgents([old60s, old3h]);
    const snap = await h.scan();
    assert.equal(snap.hosts[0].elasticState, "open");
    assert.equal(snap.hosts[0].admitted, true);
    const mem = h.service.getObservationMemory();
    assert.equal(mem.hosts[SERVER]["old-60s"].pacingServedMs, scheduler.HOST_WARMUP_MS);
    assert.equal(mem.hosts[SERVER]["old-3h"].pacingServedMs, scheduler.HOST_WARMUP_MS);
  }
});

/* --------------------------------------------------------------------------------------------- */
/* W1: reservation rollback resilience (monotonic expiry/conversion + wall-only 45s cap)         */
/* --------------------------------------------------------------------------------------------- */

test("R123r9 W1 reservations: under monotonicNow a pending reservation survives -3h rollback, expires at exact +45s monotonic, and preserves monotonic served progress on conversion; without monotonicNow remaining time caps at <=45s", async () => {
  // Part A: HostLoadService with explicit monotonicNow — pending reservation under -3h wall rollback
  const hMono = createR9Harness(T0, { startMonotonic: 10_000 });
  hMono.setAgents([]);
  await hMono.scan();

  const claimed = hMono.service.tryClaimDispatch(SERVER, "heavy");
  assert.equal(claimed.granted, true);
  const active0 = hMono.service.getActiveReservations();
  assert.equal(active0.length, 1);
  assert.equal(active0[0].claimedMonotonicAt, 10_000, "reservation records claimedMonotonicAt");
  assert.equal(active0[0].expiresMonotonicAt, 55_000, "reservation records expiresMonotonicAt");

  // Wall clock rolls back -3h, monotonic advances +20s -> 25s remaining (NOT ~10825s).
  const rolledNow = T0 - 3 * 3_600_000;
  hMono.setNow(rolledNow);
  hMono.setMonotonic(30_000);
  const s20 = await hMono.scan();
  assert.equal(s20.hosts[0].elasticState, "warming");
  assert.equal(s20.hosts[0].admitted, false);
  assert.equal(s20.hosts[0].reason, "观察中(剩25s)");
  assert.equal(hMono.service.getActiveReservations().length, 1);

  // Monotonic at +44.999s (54_999) while wall is still -3h -> 1s left.
  hMono.setMonotonic(54_999);
  const sAlmost = await hMono.scan();
  assert.equal(sAlmost.hosts[0].elasticState, "warming");
  assert.equal(sAlmost.hosts[0].admitted, false);
  assert.equal(sAlmost.hosts[0].reason, "观察中(剩1s)");

  // Monotonic hits +45s (55_000) while wall is still -3h -> reservation expires cleanly and host opens.
  hMono.setMonotonic(55_000);
  const sExpired = await hMono.scan();
  assert.equal(hMono.service.getActiveReservations().length, 0, "monotonic expiry releases pending reservation despite -3h wall rollback");
  assert.equal(sExpired.hosts[0].elasticState, "open");
  assert.equal(sExpired.hosts[0].admitted, true);

  // Part B: Reservation -> observed conversion under monotonicNow + -3h rollback preserves 20s served progress
  const hConv = createR9Harness(T0, { startMonotonic: 100_000 });
  hConv.setAgents([]);
  await hConv.scan();
  assert.equal(hConv.service.tryClaimDispatch(SERVER, "heavy").granted, true);

  hConv.setNow(rolledNow);
  hConv.setMonotonic(120_000); // +20s monotonic after claim
  const convertedTask = rawSession("converted-after-rollback", "running", T0 + 1_000, {
    updatedMs: T0 + 1_000,
    labels: { "cross-host-orchestrator.task-weight": "heavy" },
  });
  hConv.setAgents([convertedTask]);
  const convSnap = await hConv.scan();
  assert.equal(hConv.service.getActiveReservations().length, 0, "converted to observed session");
  assert.equal(hConv.service.getObservationMemory().hosts[SERVER]["converted-after-rollback"].pacingServedMs, 20_000, "preserves 20s monotonic progress on conversion");
  assert.equal(convSnap.hosts[0].elasticState, "warming");
  assert.equal(convSnap.hosts[0].reason, "观察中(剩25s)");

  hConv.setMonotonic(144_999);
  assert.equal((await hConv.scan()).hosts[0].elasticState, "warming");
  hConv.setMonotonic(145_000);
  const convOpen = await hConv.scan();
  assert.equal(convOpen.hosts[0].elasticState, "open");
  assert.equal(convOpen.hosts[0].admitted, true);

  // Part C: Wall-only mode (no monotonicNow) — -3h rollback caps pending reservation remaining at <=45s
  const hWall = createR9Harness(T0);
  hWall.setAgents([]);
  await hWall.scan();
  assert.equal(hWall.service.tryClaimDispatch(SERVER, "heavy").granted, true);

  hWall.setNow(rolledNow);
  const wallSnap = await hWall.scan();
  assert.equal(wallSnap.hosts[0].elasticState, "warming");
  assert.equal(wallSnap.hosts[0].admitted, false);
  assert.equal(wallSnap.hosts[0].reason, "观察中(剩45s)", "wall-only pending reservation caps remaining at <=45s instead of ~10845s");

  // Pure evaluateElasticSchedule wall-only cap check as well
  const pureRes = {
    id: "claim-pure",
    serverId: SERVER,
    taskWeight: "heavy",
    claimedAt: T0,
    expiresAt: T0 + scheduler.HOST_RESERVATION_TTL_MS,
    probe: false,
    knownSessionIds: [],
  };
  const evPureWall = evalAt([], scheduler.createHostObservationMemory(), rolledNow, undefined, [pureRes]);
  assert.equal(evPureWall.elasticState, "warming");
  assert.equal(evPureWall.admitted, false);
  assert.equal(evPureWall.reason, "观察中(剩45s)");
});
