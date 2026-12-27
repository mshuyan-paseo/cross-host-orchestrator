import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * R188 r2 — red-first regressions from the 8481c969 independent final review.
 *  R-01 slow getSnapshot must never mistake a newer 5s background tick for a wall-clock rollback.
 *  R-02 Linux cgroup wall-clock rollback/gap/counter rollback share the exact re-baseline rules.
 *  R-05 sustained alert load (avg itself already past alert) is never labelled as a burst.
 * R-03 tool/view filter decoupling lives in r188-tool-view-consistency.test.mjs (R188-20b).
 */

const loadServer = () => import("../server/host-resources.ts");
const loadEngine = () => import("../server/elastic-scheduler.ts");
const loadVerdict = () => import("../shared/capacity-verdict.ts");

function createManualTimers() {
  let now = 0;
  const entries = new Map();
  let nextId = 1;
  const flush = async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };
  return {
    get now() { return now; },
    get activeCount() { return entries.size; },
    nowFn: () => now,
    setIntervalFn(handler, ms) {
      const id = nextId++;
      const handle = { id, ms, unref() {} };
      entries.set(id, { id, ms, handler, nextDue: now + ms });
      return handle;
    },
    clearIntervalFn(handle) { if (handle && typeof handle === "object") entries.delete(handle.id); },
    async advance(ms) {
      const target = now + ms;
      let guard = 0;
      for (;;) {
        if (guard++ > 100000) throw new Error("manual timer loop guard");
        let chosen = null;
        for (const entry of entries.values()) {
          if (entry.nextDue <= target && (!chosen || entry.nextDue < chosen.nextDue)) chosen = entry;
        }
        if (!chosen) break;
        now = chosen.nextDue;
        chosen.nextDue += chosen.ms;
        chosen.handler();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

/** Single logical CPU producing a constant real busy ratio every millisecond. */
function steadyCpu(load) {
  const baseIdle = 100_000;
  let lastAt = 0;
  let busy = 0;
  let idle = 0;
  return {
    read(now) {
      if (now > lastAt) {
        const dt = now - lastAt;
        busy += load * dt;
        idle += (1 - load) * dt;
        lastAt = now;
      }
      return [{ times: { user: busy, nice: 0, sys: 0, idle: baseIdle + idle } }];
    },
  };
}

function deferredPaseo() {
  let resolveList;
  const pending = new Promise((resolve) => { resolveList = resolve; });
  return {
    paseo: { agents: { list: () => pending } },
    resolve: () => resolveList({ entries: [], pageInfo: { hasMore: false } }),
  };
}

async function sampledService(overrides = {}) {
  const server = await loadServer();
  const timers = overrides.timers ?? createManualTimers();
  const cpu = overrides.cpu ?? steadyCpu(0.25);
  const service = server.createHostResourcesService({
    serverId: "srv-r2-race",
    hostname: "r2-race",
    platform: "test",
    cpuCount: 8,
    cpuTimes: () => cpu.read(timers.now),
    now: timers.nowFn,
    totalmemBytes: () => 32 * 1024 ** 3,
    freememBytes: () => 12 * 1024 ** 3,
    getScheduling: () => ({ paused: false, role: "interactive", controller: false }),
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    ...(overrides.options ?? {}),
  });
  return { server, timers, cpu, service };
}

test("R188-R2-01a R-01 slow getSnapshot vs newer 5s background tick: stale read is discarded and never clears the warmed 60s window", async () => {
  const timers = createManualTimers();
  const cpu = steadyCpu(0.25);
  const { service } = await sampledService({ timers, cpu });
  try {
    await timers.advance(30_000);
    const warmed = await service.getSnapshot();
    assert.equal(warmed.cpuReady, true);
    assert.ok(Math.abs(warmed.cpuUsageRatio - 0.25) < 0.02);
    assert.ok(Math.abs(warmed.cpuAvg60s - 0.25) < 0.02);
    assert.ok(warmed.cpuAvg60sSpanMs >= 29_000 && warmed.cpuAvg60sSpanMs <= 31_000, `warm span=${warmed.cpuAvg60sSpanMs}`);

    // Start a slow refresh at t=30s. It captures sampledAt=30s, then waits on agents.list.
    const slowAgents = deferredPaseo();
    const slow = service.getSnapshot(slowAgents.paseo);
    await new Promise((resolve) => setImmediate(resolve));
    // The independent fixed sampler advances to t=35s and commits a newer, hotter sample first.
    await timers.advance(5_000);
    // Now the old 30s read resumes. Its negative "elapsed" is out-of-order completion, not a clock rollback.
    slowAgents.resolve();
    const stale = await slow;
    assert.equal(stale.cpuReady, true, "stale read must not reset cpuReady");
    assert.ok(Math.abs(stale.cpuUsageRatio - 0.25) < 0.02);
    assert.ok(Math.abs(stale.cpuAvg60s - 0.25) < 0.02, `stale read avg=${stale.cpuAvg60s}`);
    assert.ok(stale.cpuAvg60sSpanMs >= 34_000 && stale.cpuAvg60sSpanMs <= 36_000, `stale read reports newer cached window span=${stale.cpuAvg60sSpanMs}`);
    assert.ok(stale.sampledAt >= 35_000, `stale snapshot timestamp is not older than its CPU state: ${stale.sampledAt}`);

    // The warmed window continues accumulating; it was neither cleared nor restarted.
    await timers.advance(5_000);
    const next = await service.getSnapshot();
    assert.equal(next.cpuReady, true);
    assert.ok(Math.abs(next.cpuAvg60s - 0.25) < 0.02);
    assert.ok(next.cpuAvg60sSpanMs >= 39_000 && next.cpuAvg60sSpanMs <= 41_000, `window preserved after race span=${next.cpuAvg60sSpanMs}`);
  } finally {
    service.dispose();
  }
});

test("R188-R2-01b R-01 two overlapping getSnapshots completing out of order: older read cannot roll back or wipe newer state", async () => {
  const timers = createManualTimers();
  const cpu = steadyCpu(0.25);
  const { service } = await sampledService({ timers, cpu });
  try {
    await timers.advance(30_000);
    const slowAgents = deferredPaseo();
    const slow = service.getSnapshot(slowAgents.paseo);
    await new Promise((resolve) => setImmediate(resolve));
    // A newer refresh completes first at t=31s and commits the 31s sample.
    await timers.advance(1_000);
    const newer = await service.getSnapshot();
    assert.equal(newer.cpuReady, true);
    assert.ok(Math.abs(newer.cpuAvg60s - 0.25) < 0.02);
    const newerSpan = newer.cpuAvg60sSpanMs;
    assert.ok(newerSpan >= 30_000 && newerSpan <= 32_000, `newer span=${newerSpan}`);
    slowAgents.resolve();
    const stale = await slow;
    assert.equal(stale.cpuReady, true, "older in-flight snapshot is discarded, not treated as rollback");
    assert.ok(Math.abs(stale.cpuAvg60s - 0.25) < 0.02);
    assert.ok(stale.cpuAvg60sSpanMs >= newerSpan, `stale result mirrors current newer state span=${stale.cpuAvg60sSpanMs}`);
    assert.ok(stale.sampledAt >= newer.sampledAt, "stale result never publishes an older sampledAt than the applied newer sample");
    const after = await service.getSnapshot();
    assert.ok(after.cpuAvg60sSpanMs >= newerSpan, "window was not cleared by stale completion");
  } finally {
    service.dispose();
  }
});

test("R188-R2-02 R-02 fake Linux cgroup wall-clock rollback clears the warmed window and rebuilds its baseline just like host counters", async () => {
  const server = await loadServer();
  let now = 1_000;
  let usageUsec = 1_000_000;
  const files = {
    "/sys/fs/cgroup/cpu.max": "200000 100000\n",
  };
  const readFileText = async (path) => {
    if (path === "/sys/fs/cgroup/cpu.stat") return `usage_usec ${usageUsec}\n`;
    if (Object.prototype.hasOwnProperty.call(files, path)) return files[path];
    const error = new Error("ENOENT");
    error.code = "ENOENT";
    throw error;
  };
  const service = server.createHostResourcesService({
    serverId: "srv-r2-cage",
    hostname: "cage",
    platform: "linux",
    autoSample: false,
    cpuCount: 8,
    cpuTimes: () => [{ times: { user: 0, nice: 0, sys: 0, idle: 1_000 + now } }],
    now: () => now,
    totalmemBytes: () => 32 * 1024 ** 3,
    freememBytes: () => 12 * 1024 ** 3,
    readFileText,
    getScheduling: () => ({ paused: false, role: "interactive", controller: false }),
  });
  try {
    const baseline = await service.getSnapshot();
    assert.equal(baseline.cpuReady, false, "first cgroup reading is only a baseline");
    now = 2_000;
    usageUsec = 1_500_000; // 0.5 core-second / 2-core quota over 1s = 25%
    const first = await service.getSnapshot();
    assert.equal(first.cpuReady, true);
    assert.ok(Math.abs(first.cpuUsageRatio - 0.25) < 0.003);
    assert.ok(Math.abs(first.cpuAvg60s - 0.25) < 0.003);
    now = 3_000;
    usageUsec = 2_000_000;
    const warmed = await service.getSnapshot();
    assert.ok(Math.abs(warmed.cpuAvg60s - 0.25) < 0.003);
    assert.ok(warmed.cpuAvg60sSpanMs >= 1_900 && warmed.cpuAvg60sSpanMs <= 2_100, `warm span=${warmed.cpuAvg60sSpanMs}`);

    // Real wall clock jumps backwards ~1.5s while the monotonic usage counter keeps rising.
    now = 1_500;
    usageUsec = 2_020_000;
    const rolledBack = await service.getSnapshot();
    assert.equal(rolledBack.cpuReady, false, "negative elapsed on cgroup is a discontinuity, never the stale cached 25%");
    assert.equal(rolledBack.cpuUsageRatio, null);
    assert.equal(rolledBack.cpuAvg60s, null);
    assert.equal(rolledBack.cpuAvg60sSpanMs, null);
    assert.equal(rolledBack.cpuPercent, null);

    // Next normal cgroup interval re-baselined at rollback time: fresh 1s @90%, old 25% samples gone.
    now = 2_500;
    usageUsec = 3_820_000; // Δ=1.8 core-seconds / (2 cores × 1s) = 90%
    const recovered = await service.getSnapshot();
    assert.equal(recovered.cpuReady, true);
    assert.ok(Math.abs(recovered.cpuUsageRatio - 0.9) < 0.01, `recovered ratio=${recovered.cpuUsageRatio}`);
    assert.ok(Math.abs(recovered.cpuAvg60s - 0.9) < 0.01, `recovered avg=${recovered.cpuAvg60s}`);
    assert.ok(recovered.cpuAvg60sSpanMs >= 900 && recovered.cpuAvg60sSpanMs <= 1_100, `old window cleared, fresh span=${recovered.cpuAvg60sSpanMs}`);

    // Same >15s gap rule on the cgroup path.
    now = 20_000;
    usageUsec = 4_000_000;
    const gapped = await service.getSnapshot();
    assert.equal(gapped.cpuReady, false, "cgroup gap longer than max is discarded and re-baselined");
    assert.equal(gapped.cpuAvg60s, null);
    now = 21_000;
    usageUsec = 4_300_000;
    const afterGap = await service.getSnapshot();
    assert.equal(afterGap.cpuReady, true);
    assert.ok(Math.abs(afterGap.cpuUsageRatio - 0.15) < 0.01);
    assert.ok(afterGap.cpuAvg60sSpanMs >= 900 && afterGap.cpuAvg60sSpanMs <= 1_100);

    // Same counter rollback rule on the cgroup path.
    now = 22_000;
    usageUsec = 100;
    const counterRollback = await service.getSnapshot();
    assert.equal(counterRollback.cpuReady, false);
    assert.equal(counterRollback.cpuAvg60s, null);
  } finally {
    service.dispose();
  }
});

async function evaluateCpuCase(avg, short) {
  const engine = await loadEngine();
  const now = 1_815_000_000_000;
  const signal = engine.buildHostTelemetrySignal({
    serverId: "srv-r2-cpu",
    state: "open",
    role: "interactive",
    cpuCores: 16,
    cpuAvg60s: avg,
    cpuShortRatio: short,
    availMemMB: 24_576,
    sampledAt: now,
    ttlMs: 90_000,
  });
  const host = {
    serverId: "srv-r2-cpu", label: "r2-cpu", online: true, reachable: true, status: "ok",
    runningCount: 0, running: [], sessions: [], dshRunningCount: 0,
    requireAuthoritativeTelemetry: true, telemetry: signal,
  };
  const evaluations = {};
  for (const weight of ["heavy", "normal", "light"]) {
    evaluations[weight] = engine.evaluateElasticSchedule({ hosts: [host], now, taskWeight: weight }).hosts[0];
  }
  const verdict = await loadVerdict();
  return { evaluations, heavy: evaluations.heavy, selected: verdict.selectCapacityVerdict({ evaluations }) };
}

test("R188-R2-05 R-05 sustained alert load avg=.60 short=.61 is projected CPU60s=.6625 >= 55%: sustained, no burst arrow", async () => {
  const { heavy, selected } = await evaluateCpuCase(0.60, 0.61);
  assert.ok(Math.abs(heavy.projectedCpu60s - 0.6625) < 1e-9, `projectedCpu60s=${heavy.projectedCpu60s}`);
  assert.equal(heavy.elasticState, "warming");
  assert.equal(heavy.capacityLimit.cpu, true);
  assert.equal(heavy.capacityLimit.cpuSustained, true, "60s projection already exceeds alert line");
  assert.equal(heavy.capacityLimit.cpuBurst, false, "a small short-window difference is not a burst when the average itself is in alert");
  assert.equal(selected.code, "wait");
  assert.equal(selected.burst, false);
  assert.equal(selected.reasonText, "CPU 剩余持续偏低");
  assert.equal(selected.reasonText.includes("突然升高"), false);
  assert.equal(selected.reasonText.includes("持续偏高"), false);
});

test("R188-R2-05b R-05 control avg=.31 short=.65: sustained projection .3725 < 55%, short spike drives peak .7125 into alert: genuine burst ↓", async () => {
  const { heavy, selected } = await evaluateCpuCase(0.31, 0.65);
  assert.ok(Math.abs(heavy.projectedCpu60s - 0.3725) < 1e-9, `projectedCpu60s=${heavy.projectedCpu60s}`);
  assert.ok(Math.abs(heavy.projectedCpuPeak - 0.7125) < 1e-9, `projectedCpuPeak=${heavy.projectedCpuPeak}`);
  assert.ok(heavy.projectedCpu60s < 0.55 && heavy.projectedCpuPeak >= 0.55);
  assert.equal(heavy.capacityLimit.cpu, true);
  assert.equal(heavy.capacityLimit.cpuSustained, false);
  assert.equal(heavy.capacityLimit.cpuBurst, true);
  assert.equal(selected.code, "wait");
  assert.equal(selected.burst, true);
  assert.equal(selected.reasonText, "CPU 剩余骤降，当前剩 35%");
  assert.equal(selected.reasonText.includes("突然升高"), false);
});
