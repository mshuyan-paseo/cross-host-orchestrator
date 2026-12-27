import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * R188 — capacity display aligned with the elastic scheduler.
 *
 * Red-first contract for:
 *  - fixed 5s CPU sampling decoupled from UI refresh (true last-60s time-weighted mean),
 *    sleep/rollback/long-gap re-baseline, timer lifecycle, honest measured span;
 *  - one pure verdict selector over the three real evaluateHost results (heavy/normal/light)
 *    implementing the frozen first-match priority, with structured reason triggers;
 *  - burst never turns red by itself; boundaries agree with evaluateHost.
 */

const loadServer = () => import("../server/host-resources.ts");
const loadEngine = () => import("../server/elastic-scheduler.ts");
const loadVerdict = () => import("../shared/capacity-verdict.ts");

/* --------------------------------------------------------------------------------------------- */
/* Deterministic manual interval harness + synthetic CPU counters                                */
/* --------------------------------------------------------------------------------------------- */

function createManualTimers() {
  let now = 0;
  const entries = new Map();
  let nextId = 1;
  let unrefCalls = 0;
  let clearCalls = 0;
  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };
  return {
    get now() { return now; },
    get activeCount() { return entries.size; },
    get active() { return [...entries.values()].map((entry) => ({ ms: entry.ms })); },
    get unrefCalls() { return unrefCalls; },
    get clearCalls() { return clearCalls; },
    nowFn: () => now,
    setIntervalFn(handler, ms) {
      const id = nextId++;
      const handle = {
        id,
        ms,
        unref() { unrefCalls += 1; },
      };
      entries.set(id, { id, ms, handler, handle, nextDue: now + ms });
      return handle;
    },
    clearIntervalFn(handle) {
      clearCalls += 1;
      if (handle && typeof handle === "object") entries.delete(handle.id);
    },
    nextDue() {
      let due = Number.POSITIVE_INFINITY;
      for (const entry of entries.values()) due = Math.min(due, entry.nextDue);
      return due;
    },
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
    /** Simulate the machine sleeping: no timer callbacks until resume, then one overdue callback. */
    async sleepUntil(at) {
      assert.ok(at > now);
      now = at;
      for (const entry of entries.values()) {
        if (entry.nextDue < at) entry.nextDue = at;
      }
      const due = [...entries.values()].filter((entry) => entry.nextDue === at);
      for (const entry of due) {
        entry.nextDue += entry.ms;
        entry.handler();
        await flush();
      }
    },
    async fireOverdueAt(at) {
      assert.ok(at > now);
      now = at;
      for (const entry of entries.values()) {
        if (entry.nextDue <= at) {
          entry.nextDue = at + entry.ms;
          entry.handler();
          await flush();
        }
      }
    },
  };
}

/** Single logical CPU: total ticks advance 1 per ms; busy ticks accumulate the load integral. */
function makeCpuSource(initialLoad) {
  let loadFn = initialLoad;
  let override = null;
  const baseIdle = 100_000;
  let lastAt = 0;
  let busyTicks = 0;
  let idleTicks = 0;
  return {
    setLoad(fn) { loadFn = fn; override = null; },
    setRaw(fn) { override = fn; },
    read(now) {
      if (override) return override(now);
      if (now > lastAt) {
        const span = now - lastAt;
        const step = 250;
        let cursor = lastAt;
        while (cursor < now) {
          const next = Math.min(now, cursor + step);
          const mid = (cursor + next) / 2;
          const load = Math.max(0, Math.min(1, Number(loadFn(mid)) || 0));
          busyTicks += load * (next - cursor);
          idleTicks += (1 - load) * (next - cursor);
          cursor = next;
        }
        lastAt = now;
      }
      return [{ times: { user: busyTicks, nice: 0, sys: 0, irq: 0, idle: baseIdle + idleTicks } }];
    },
  };
}

async function makeSampledService(overrides = {}) {
  const server = await loadServer();
  const timers = overrides.timers ?? createManualTimers();
  const cpu = overrides.cpu ?? makeCpuSource(() => 0);
  const options = {
    serverId: "srv-r188",
    hostname: "r188-node",
    platform: "test",
    cpuCount: 8,
    cpuTimes: () => cpu.read(timers.now),
    now: overrides.now ?? timers.nowFn,
    totalmemBytes: () => 32 * 1024 ** 3,
    freememBytes: () => 12 * 1024 ** 3,
    getScheduling: () => ({ paused: false, role: "interactive", controller: false }),
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    ...(overrides.options ?? {}),
  };
  const service = server.createHostResourcesService(options);
  return { server, timers, cpu, service };
}

/* --------------------------------------------------------------------------------------------- */
/* R188-01..07 sampling decoupling / sliding window / resilience / lifecycle                    */
/* --------------------------------------------------------------------------------------------- */

test("R188-01 CPU sampling is decoupled from refresh: fixed 5s unref timer is created once and reads only CPU counters", async () => {
  const server = await loadServer();
  assert.equal(server.HOST_RESOURCES_CPU_SAMPLE_INTERVAL_MS, 5_000, "fixed 5s sampling cadence");
  assert.ok(server.HOST_RESOURCES_CPU_MAX_SAMPLE_GAP_MS >= 15_000, "explicit discontinuity gap");
  const timers = createManualTimers();
  let readCalls = 0;
  let listCalls = 0;
  const cpu = makeCpuSource(() => 0.25);
  const service = server.createHostResourcesService({
    serverId: "srv-r188",
    hostname: "r188-node",
    platform: "test",
    cpuCount: 8,
    cpuTimes: () => { readCalls += 1; return cpu.read(timers.now); },
    now: timers.nowFn,
    totalmemBytes: () => 32 * 1024 ** 3,
    freememBytes: () => 12 * 1024 ** 3,
    readFileText: () => { throw new Error("timer must not read files on generic platform"); },
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  assert.equal(timers.activeCount, 1, "exactly one fixed sampler per host service");
  assert.deepEqual(timers.active, [{ ms: 5_000 }]);
  assert.equal(timers.unrefCalls, 1, "sampler timer is unref'ed");
  // getSnapshot may sample on demand too, but must never create another timer.
  await timers.advance(10_000);
  const readsBefore = readCalls;
  for (let i = 0; i < 5; i += 1) await service.getSnapshot({ agents: { list: async () => { listCalls += 1; return { entries: [], pageInfo: { hasMore: false } }; } } });
  assert.equal(timers.activeCount, 1, "getSnapshot never creates a second sampler");
  assert.equal(timers.unrefCalls, 1);
  assert.ok(readCalls >= 3, "CPU counters read at startup + each 5s tick");
  assert.deepEqual(timers.active, [{ ms: 5_000 }]);
  service.dispose();
  // Background ticks never call agents.list or any subprocess/metadata API.
  assert.ok(readsBefore >= 2);
  void listCalls;
});

test("R188-02 refresh interval 5/10/15/30s all read the same true last-60s time-weighted average", async () => {
  const load = (t) => (t < 20_000 ? 0.2 : t < 50_000 ? 0.8 : t < 70_000 ? 0.1 : 0.2);
  // Expected mean over [35,95]: 15s@0.8 + 20s@0.1 + 25s@0.2 = 19/60.
  const expected = (15 * 0.8 + 20 * 0.1 + 25 * 0.2) / 60;
  const results = [];
  for (const refreshSec of [5, 10, 15, 30]) {
    const timers = createManualTimers();
    const cpu = makeCpuSource(load);
    const { service } = await makeSampledService({ timers, cpu });
    let last = null;
    for (let second = 1; second <= 95; second += 1) {
      await timers.advance(1_000);
      if (second % refreshSec === 0) last = await service.getSnapshot();
    }
    // Read the cached sampler result at the common t=95s checkpoint for every refresh cadence.
    last = await service.getSnapshot();
    assert.equal(last.cpuReady, true);
    assert.ok(Math.abs(last.cpuAvg60s - expected) < 0.02, `refresh ${refreshSec}s avg=${last.cpuAvg60s} expected~${expected}`);
    assert.ok(Math.abs(last.cpuAvg60sSpanMs - 60_000) <= 5_000, `refresh ${refreshSec}s measured span=${last.cpuAvg60sSpanMs}`);
    results.push({ refreshSec, avg: last.cpuAvg60s, short: last.cpuUsageRatio });
    service.dispose();
  }
  for (const entry of results) {
    assert.ok(Math.abs(entry.avg - results[0].avg) < 0.004, `refresh ${entry.refreshSec}s differs from 5s: ${entry.avg} vs ${results[0].avg}`);
  }
  // The short window stays a recent sample, not a refresh-cadence average.
  assert.ok(results.every((entry) => Math.abs(entry.short - 0.2) < 0.03), JSON.stringify(results));
});

test("R188-03 ten idle minutes without any UI refresh, then sudden full load: true 60s window replaces old samples", async () => {
  const timers = createManualTimers();
  let full = false;
  const cpu = makeCpuSource((t) => (full ? 1 : 0));
  const { service } = await makeSampledService({ timers, cpu });
  await timers.advance(600_000); // no getSnapshot at all for 10 minutes
  const idle = await service.getSnapshot();
  assert.equal(idle.cpuReady, true);
  assert.ok(idle.cpuAvg60s <= 0.001, `idle avg=${idle.cpuAvg60s}`);
  full = true;
  await timers.advance(50_000);
  const at50 = await service.getSnapshot();
  // Last 60s = 10s idle + 50s full => 50/60 = 83.3%, never the old ~8-12%.
  assert.ok(at50.cpuAvg60s > 0.8 && at50.cpuAvg60s < 0.86, `50s after burst avg=${at50.cpuAvg60s}`);
  assert.ok(at50.cpuUsageRatio >= 0.97, `short window is immediate: ${at50.cpuUsageRatio}`);
  await timers.advance(10_000);
  const at60 = await service.getSnapshot();
  assert.ok(at60.cpuAvg60s > 0.97, `60s full load avg=${at60.cpuAvg60s}`);
  service.dispose();
});

test("R188-04 sleep resume rebuilds the CPU baseline: no super-long sample, under-60s span is measured honestly", async () => {
  const timers = createManualTimers();
  let load = 0.2;
  const cpu = makeCpuSource(() => load);
  const { service } = await makeSampledService({ timers, cpu });
  await timers.advance(100_000);
  const before = await service.getSnapshot();
  assert.ok(Math.abs(before.cpuAvg60s - 0.2) < 0.02);
  assert.ok(before.cpuAvg60sSpanMs <= 60_000 && before.cpuAvg60sSpanMs > 55_000, `span=${before.cpuAvg60sSpanMs}`);

  // Suspend for 300s; resume at t=400s. The counters advanced but the elapsed interval is abnormal.
  load = 0.9;
  await timers.sleepUntil(400_000);
  const resumed = await service.getSnapshot();
  assert.equal(resumed.cpuReady, false, "resume tick rebuilds baseline instead of recording a 300s sample");
  assert.equal(resumed.cpuAvg60s, null);
  assert.equal(resumed.cpuPercent, null);

  await timers.advance(5_000);
  const next = await service.getSnapshot();
  assert.equal(next.cpuReady, true);
  assert.ok(Math.abs(next.cpuAvg60s - 0.9) < 0.02, `first post-resume sample avg=${next.cpuAvg60s}`);
  assert.ok(next.cpuAvg60sSpanMs <= 6_000 && next.cpuAvg60sSpanMs >= 4_000, `measured span resets: ${next.cpuAvg60sSpanMs}`);
  assert.ok(next.cpuAvg60sSpanMs < 60_000, "honest under-60s span");
  service.dispose();
});

test("R188-04b counter rollback rebuilds baseline and old samples cannot dominate the new window", async () => {
  const timers = createManualTimers();
  const cpu = makeCpuSource(() => 0.1);
  const { service } = await makeSampledService({ timers, cpu });
  await timers.advance(50_000);
  const before = await service.getSnapshot();
  assert.ok(Math.abs(before.cpuAvg60s - 0.1) < 0.02);
  // Counter rollback: new cumulative values far below the previous baseline.
  let rolledAt = null;
  cpu.setRaw((now) => {
    if (rolledAt === null) {
      rolledAt = now;
      return [{ times: { user: 10, nice: 0, sys: 0, irq: 0, idle: 1_000 } }];
    }
    const dt = now - rolledAt;
    return [{ times: { user: 10 + 0.6 * dt, nice: 0, sys: 0, irq: 0, idle: 1_000 + 0.4 * dt } }];
  });
  await timers.advance(5_000);
  const rolled = await service.getSnapshot();
  assert.equal(rolled.cpuReady, false, "rollback tick is a re-baseline, never a negative/legacy sample");
  assert.equal(rolled.cpuAvg60s, null);
  await timers.advance(5_000);
  const recovered = await service.getSnapshot();
  assert.equal(recovered.cpuReady, true);
  assert.ok(Math.abs(recovered.cpuAvg60s - 0.6) < 0.02, `post-rollback avg=${recovered.cpuAvg60s}`);
  assert.ok(recovered.cpuAvg60sSpanMs <= 6_000, `old .1 samples cleared: span=${recovered.cpuAvg60sSpanMs}`);
  service.dispose();
});

test("R188-04c abnormally long timer gap (above max gap, below sleep) is discarded and re-baselined", async () => {
  const timers = createManualTimers();
  const cpu = makeCpuSource(() => 0.3);
  const server = await loadServer();
  const { service } = await makeSampledService({ timers, cpu });
  await timers.advance(20_000);
  const before = await service.getSnapshot();
  assert.equal(before.cpuReady, true);
  assert.ok(server.HOST_RESOURCES_CPU_MAX_SAMPLE_GAP_MS < 60_000);
  // Simulate the process being stalled for 20s: the next timer callback lands at t=40s.
  await timers.fireOverdueAt(40_000);
  const stalled = await service.getSnapshot();
  assert.equal(stalled.cpuReady, false, "gap longer than max is not recorded as one giant sample");
  assert.equal(stalled.cpuAvg60s, null);
  await timers.advance(5_000);
  const fresh = await service.getSnapshot();
  assert.ok(fresh.cpuReady && Math.abs(fresh.cpuAvg60s - 0.3) < 0.02);
  assert.ok(fresh.cpuAvg60sSpanMs <= 6_000, `span after gap=${fresh.cpuAvg60sSpanMs}`);
  service.dispose();
});

test("R188-05 timer start/stop/reload: dispose clears exactly once, dead handlers do nothing, hot reloads never leak", async () => {
  const timers = createManualTimers();
  const cpu = makeCpuSource(() => 0.4);
  const { service } = await makeSampledService({ timers, cpu });
  assert.equal(timers.activeCount, 1);
  await timers.advance(10_000);
  const live = await service.getSnapshot();
  assert.ok(Math.abs(live.cpuAvg60s - 0.4) < 0.02);
  service.dispose();
  assert.equal(timers.activeCount, 0, "dispose clears fixed sampler");
  assert.equal(timers.clearCalls, 1);
  service.dispose();
  assert.equal(timers.clearCalls, 1, "double dispose does not touch foreign handles");
  // A queued/stale callback after dispose must not sample or mutate the ring.
  const afterDispose = await service.getSnapshot();
  assert.equal(afterDispose.cpuReady, true, "snapshot still readable from last cached ratio or null; no crash");
  // Simulate plugin reload cycles: each new service owns exactly one timer and old ones are cleared.
  const services = [];
  for (let i = 0; i < 5; i += 1) {
    const t = createManualTimers();
    const c = makeCpuSource(() => 0.25);
    const loaded = await makeSampledService({ timers: t, cpu: c });
    services.push({ t, service: loaded.service });
    assert.equal(t.activeCount, 1, `reload cycle ${i} one timer`);
    await t.advance(5_000);
    loaded.service.dispose();
    assert.equal(t.activeCount, 0, `reload cycle ${i} cleaned`);
  }
  assert.equal(timers.activeCount, 0);
});

test("R188-06 under 60s: average uses only existing samples and reports measured span; full ring reports 60s", async () => {
  const timers = createManualTimers();
  const cpu = makeCpuSource(() => 0.2);
  const { service } = await makeSampledService({ timers, cpu });
  await timers.advance(5_000);
  const at5 = await service.getSnapshot();
  assert.equal(at5.cpuReady, true);
  assert.ok(Math.abs(at5.cpuAvg60s - 0.2) < 0.01);
  assert.ok(Math.abs(at5.cpuAvg60sSpanMs - 5_000) <= 1_000, `5s span=${at5.cpuAvg60sSpanMs}`);
  await timers.advance(20_000);
  const at25 = await service.getSnapshot();
  assert.ok(Math.abs(at25.cpuAvg60s - 0.2) < 0.01);
  assert.ok(Math.abs(at25.cpuAvg60sSpanMs - 25_000) <= 1_000, `25s span=${at25.cpuAvg60sSpanMs}`);
  assert.ok(at25.cpuAvg60sSpanMs < 60_000);
  await timers.advance(35_000);
  const at60 = await service.getSnapshot();
  assert.ok(at60.cpuAvg60sSpanMs >= 59_000 && at60.cpuAvg60sSpanMs <= 60_000, `60s span=${at60.cpuAvg60sSpanMs}`);
  service.dispose();
});

/* --------------------------------------------------------------------------------------------- */
/* R188-07.. verdict selection over real evaluateHost                                           */
/* --------------------------------------------------------------------------------------------- */

const NOW = 1_000_000;
const T0 = NOW - 45_000;

function rawHost(doc, overrides = {}) {
  const { cores = 16, role = "interactive", avg = 0.1, short = avg, availMB = 16_384, state = "open", sampledAt = NOW, reservations = null, sessionList = null, runningCount = 0 } = overrides;
  const signal = doc.buildHostTelemetrySignal({
    serverId: "srv-r188-eval",
    state,
    role,
    cpuCores: cores,
    cpuAvg60s: avg,
    ...(short !== null && short !== undefined ? { cpuShortRatio: short } : {}),
    availMemMB: availMB,
    sampledAt,
    ttlMs: 90_000,
  });
  return {
    host: {
      serverId: "srv-r188-eval",
      label: "r188-host",
      online: true,
      reachable: true,
      status: "ok",
      runningCount,
      running: [],
      sessions: sessionList ?? [],
      dshRunningCount: 0,
      requireAuthoritativeTelemetry: true,
      telemetry: signal,
    },
    reservations,
  };
}

async function evaluateThree(overrides = {}, now = NOW) {
  const doc = await loadEngine();
  const { host, reservations } = rawHost(doc, overrides);
  const out = {};
  for (const weight of ["heavy", "normal", "light"]) {
    out[weight] = doc.evaluateElasticSchedule({ hosts: [host], now, taskWeight: weight, reservations: reservations ?? null }).hosts[0];
  }
  return out;
}

async function verdictFor(overrides = {}, extra = {}) {
  const shared = await loadVerdict();
  const evaluations = await evaluateThree(overrides);
  return { evaluations, verdict: shared.selectCapacityVerdict({ evaluations, ...extra }) };
}

test("R188-07 frozen labels and tone/color semantics for the four capacity conclusions", async () => {
  const shared = await loadVerdict();
  assert.equal(shared.CAPACITY_VERDICT_LABELS.ok, "可承接");
  assert.equal(shared.CAPACITY_VERDICT_LABELS.small_only, "仅小任务");
  assert.equal(shared.CAPACITY_VERDICT_LABELS.wait, "稍后再派");
  assert.equal(shared.CAPACITY_VERDICT_LABELS.red, "不可承接");
  assert.equal(shared.CAPACITY_VERDICT_LABELS.probing, "试探中");
  assert.equal(typeof shared.selectCapacityVerdict, "function");
  assert.equal(typeof shared.buildCapacityMetrics, "function");
});

test("R188-08 five reported scenarios follow the ruling: 仅小任务, 仅小任务, 仅小任务, 稍后再派, 稍后再派", async () => {
  const cases = [
    { name: "A 16c avg/short 50%", overrides: { cores: 16, avg: 0.50, short: 0.50, availMB: 16_384 }, code: "small_only", label: "仅小任务", primary: "heavy", reason: "CPU 剩余持续偏低", cpu: true, memory: false, burst: false },
    { name: "G 16c avg 10% avail 6GB", overrides: { cores: 16, avg: 0.10, short: 0.10, availMB: 6_144 }, code: "small_only", label: "仅小任务", primary: "heavy", reason: "可用内存接近保留线", cpu: false, memory: true, burst: false },
    { name: "D 16c avg 10% burst 50%", overrides: { cores: 16, avg: 0.10, short: 0.50, availMB: 16_384 }, code: "small_only", label: "仅小任务", primary: "heavy", reason: "CPU 剩余骤降，当前剩 50%", cpu: true, memory: false, burst: true },
    { name: "B 8c avg/short 65%", overrides: { cores: 8, avg: 0.65, short: 0.65, availMB: 16_384 }, code: "wait", label: "稍后再派", primary: "light", reason: "CPU 剩余持续偏低", cpu: true, memory: false, burst: false },
    { name: "H 16c avg 10% avail 4GB", overrides: { cores: 16, avg: 0.10, short: 0.10, availMB: 4_096 }, code: "wait", label: "稍后再派", primary: "light", reason: "可用内存接近保留线", cpu: false, memory: true, burst: false },
  ];
  for (const item of cases) {
    const { evaluations, verdict } = await verdictFor(item.overrides);
    assert.equal(verdict.code, item.code, `${item.name}: ${JSON.stringify(verdict)} raw=${JSON.stringify(Object.fromEntries(Object.entries(evaluations).map(([k, e]) => [k, [e.admitted, e.elasticState, e.reason]])))}`);
    assert.equal(verdict.label, item.label, item.name);
    assert.equal(verdict.primaryWeight, item.primary, item.name);
    assert.equal(verdict.reasonText, item.reason, item.name);
    assert.equal(verdict.cpuTriggered, item.cpu, `${item.name} cpu trigger`);
    assert.equal(verdict.memoryTriggered, item.memory, `${item.name} memory trigger`);
    assert.equal(verdict.burst, item.burst, `${item.name} burst`);
    assert.equal(verdict.tone, "warning", item.name);
  }
});

test("R188-09 green only when heavy is admitted and not in alert; red only when light is denied for a hard reason", async () => {
  const ok = await verdictFor({ cores: 16, avg: 0.20, short: 0.20, availMB: 16_384 });
  assert.equal(ok.verdict.code, "ok");
  assert.equal(ok.verdict.label, "可承接");
  assert.equal(ok.verdict.tone, "ok");
  assert.equal(ok.verdict.primaryWeight, "heavy");
  assert.equal(ok.verdict.reasonText, null, "green carries no reason sentence");
  assert.equal(ok.verdict.cpuTriggered, false);
  assert.equal(ok.verdict.memoryTriggered, false);
  assert.equal(ok.verdict.burst, false);

  const redCpu = await verdictFor({ cores: 8, avg: 0.70, short: 0.70, availMB: 16_384 });
  assert.equal(redCpu.verdict.code, "red");
  assert.equal(redCpu.verdict.label, "不可承接");
  assert.equal(redCpu.verdict.tone, "danger");
  assert.equal(redCpu.verdict.primaryWeight, "light");
  assert.equal(redCpu.verdict.reasonText, "CPU 剩余持续偏低");
  assert.equal(redCpu.verdict.cpuTriggered, true);
  assert.equal(redCpu.verdict.memoryTriggered, false);
  assert.equal(redCpu.evaluations.light.admitted, false);

  // Worker role uses its own 80% admit line; heavy projected CPU can fall before avg reaches it.
  const workerOk = await verdictFor({ cores: 16, role: "worker", avg: 0.55, short: 0.55, availMB: 16_384 });
  assert.equal(workerOk.verdict.code, "ok", `worker avg55 heavy projected=${workerOk.evaluations.heavy.projectedCpu60s}`);
});

test("R188-10 hard memory bottom line for light is red with memory trigger only", async () => {
  // avail 3328MB; light virtual 256MB => projected 3072MB == base reserve => light full (memory bottom line).
  const { evaluations, verdict } = await verdictFor({ cores: 16, avg: 0.10, short: 0.10, availMB: 3_328 });
  assert.equal(evaluations.light.admitted, false);
  assert.equal(evaluations.light.elasticState, "full");
  assert.equal(verdict.code, "red");
  assert.equal(verdict.label, "不可承接");
  assert.equal(verdict.tone, "danger");
  assert.equal(verdict.primaryWeight, "light");
  assert.equal(verdict.cpuTriggered, false);
  assert.equal(verdict.memoryTriggered, true);
  assert.equal(verdict.reasonText, "可用内存不足");
});

test("R188-11 CPU burst turns yellow immediately, never red by burst alone, and only burst-limited CPU gets the R190 ↓ marker", async () => {
  const small = await verdictFor({ cores: 16, avg: 0.10, short: 0.50, availMB: 16_384 });
  assert.equal(small.verdict.code, "small_only");
  assert.equal(small.verdict.tone, "warning");
  assert.equal(small.verdict.burst, true);
  assert.equal(small.verdict.reasonText, "CPU 剩余骤降，当前剩 50%");

  const allCooling = await verdictFor({ cores: 16, avg: 0.20, short: 0.90, availMB: 16_384 });
  assert.equal(allCooling.evaluations.light.elasticState, "warming");
  assert.equal(allCooling.verdict.code, "wait");
  assert.equal(allCooling.verdict.tone, "warning", "burst alone never makes the verdict red");
  assert.equal(allCooling.verdict.burst, true);
  assert.equal(allCooling.verdict.reasonText, "CPU 剩余骤降，当前剩 10%");

  // Sustained load (short == avg) is yellow/red for sustained reasons, never marked as burst.
  const sustained = await verdictFor({ cores: 16, avg: 0.50, short: 0.50, availMB: 16_384 });
  assert.equal(sustained.verdict.burst, false);
  assert.equal(sustained.verdict.reasonText, "CPU 剩余持续偏低");

  // Short-window spike while the projected sustained CPU is already over the admit line:
  // the real trigger is sustained projected CPU, so no burst arrow.
  const hardCpu = await verdictFor({ cores: 8, avg: 0.68, short: 0.95, availMB: 16_384 });
  assert.equal(hardCpu.evaluations.light.elasticState, "cruise");
  assert.equal(hardCpu.verdict.code, "red");
  assert.equal(hardCpu.verdict.burst, false, `state=${hardCpu.evaluations.light.elasticState}`);
  assert.equal(hardCpu.verdict.reasonText, "CPU 剩余持续偏低");
});

test("R188-12 both CPU and memory triggers colour both metrics; a single trigger colours only that metric", async () => {
  // CPU alert and memory alert simultaneously for heavy: avg 50% on 16c leaves CPU near alert;
  // avail 6GB puts heavy projected memory at 5120MB alert line too.
  const both = await verdictFor({ cores: 16, avg: 0.50, short: 0.50, availMB: 6_144 });
  assert.equal(both.verdict.code, "small_only");
  assert.equal(both.verdict.cpuTriggered, true);
  assert.equal(both.verdict.memoryTriggered, true);
  assert.equal(both.verdict.reasonText, "CPU 剩余持续偏低；可用内存接近保留线");

  const cpuOnly = await verdictFor({ cores: 16, avg: 0.50, short: 0.50, availMB: 16_384 });
  assert.equal(cpuOnly.verdict.cpuTriggered, true);
  assert.equal(cpuOnly.verdict.memoryTriggered, false);
  const memOnly = await verdictFor({ cores: 16, avg: 0.10, short: 0.10, availMB: 6_144 });
  assert.equal(memOnly.verdict.cpuTriggered, false);
  assert.equal(memOnly.verdict.memoryTriggered, true);
});

test("R188-13 special states pre-empt task-size verdicts: probing yellow even if admitted, paused, controller, offline, unknown", async () => {
  const shared = await loadVerdict();
  const doc = await loadEngine();
  // Half-open probe admitted: raw admitted=true but must display 试探中 yellow, never green.
  const failed = { id: "bad", status: "error", weight: "heavy", createdAt: T0, updatedAt: T0, lastError: "429 rate limited" };
  const { host } = rawHost(doc, { cores: 16, avg: 0.10, short: 0.10, availMB: 32_768, sessionList: [failed] });
  const half = {};
  for (const weight of ["heavy", "normal", "light"]) {
    half[weight] = doc.evaluateElasticSchedule({ hosts: [host], now: T0 + 45_000, taskWeight: weight }).hosts[0];
  }
  assert.equal(half.heavy.elasticState, "half_open");
  assert.equal(half.heavy.admitted, true, "precondition: probe admitted");
  const probing = shared.selectCapacityVerdict({ evaluations: half });
  assert.equal(probing.code, "probing");
  assert.equal(probing.label, "试探中");
  assert.equal(probing.tone, "warning");
  assert.equal(probing.cpuTriggered, false);
  assert.equal(probing.memoryTriggered, false);

  // Probe slot occupied -> admitted=false half_open still shows 试探中 yellow.
  const probeReservation = { id: "probe-1", serverId: "srv-r188-eval", taskWeight: "heavy", claimedAt: T0 + 45_000, expiresAt: T0 + 65_000, probe: true, knownSessionIds: ["bad"] };
  const blocked = {};
  for (const weight of ["heavy", "normal", "light"]) {
    blocked[weight] = doc.evaluateElasticSchedule({ hosts: [host], now: T0 + 45_000, taskWeight: weight, reservations: [probeReservation] }).hosts[0];
  }
  assert.equal(blocked.heavy.admitted, false);
  const probingBlocked = shared.selectCapacityVerdict({ evaluations: blocked });
  assert.equal(probingBlocked.code, "probing");
  assert.equal(probingBlocked.label, "试探中");
  assert.equal(probingBlocked.tone, "warning");

  // Paused real evaluation.
  const paused = await verdictFor({ cores: 16, avg: 0.10, short: 0.10, state: "paused" });
  assert.equal(paused.evaluations.heavy.elasticState, "paused");
  assert.equal(paused.verdict.code, "paused");
  assert.equal(paused.verdict.label, "已暂停接单");
  assert.equal(paused.verdict.tone, "warning");

  // Controller local overrides even a fully green host.
  const green = await evaluateThree({ cores: 16, avg: 0.10, short: 0.10 });
  const controller = shared.selectCapacityVerdict({ evaluations: green, isController: true });
  assert.equal(controller.code, "controller");
  assert.equal(controller.label, "主控机");
  assert.equal(controller.tone, "muted");
  assert.equal(controller.reasonText, "本机为主控，不参与派单");

  // Offline explicit.
  const offline = shared.selectCapacityVerdict({ evaluations: green, offline: true });
  assert.equal(offline.code, "offline");
  assert.equal(offline.label, "离线");
  assert.equal(offline.tone, "muted");

  // Unknown / expired signal: evaluateHost's authoritative degraded path.
  const staleDoc = await loadEngine();
  const staleSignal = doc.buildHostTelemetrySignal({ serverId: "srv-r188-eval", state: "open", role: "interactive", cpuCores: 16, cpuAvg60s: 0.1, cpuShortRatio: 0.1, availMemMB: 16_384, sampledAt: NOW - 120_000, ttlMs: 90_000 });
  const staleEval = {};
  for (const weight of ["heavy", "normal", "light"]) {
    staleEval[weight] = doc.evaluateElasticSchedule({
      hosts: [{ serverId: "srv-r188-eval", label: "h", online: true, reachable: true, status: "ok", runningCount: 0, running: [], sessions: [], dshRunningCount: 0, requireAuthoritativeTelemetry: true, telemetry: staleSignal }],
      now: NOW, taskWeight: weight,
    }).hosts[0];
  }
  assert.equal(staleEval.heavy.elasticState, "degraded");
  const stale = shared.selectCapacityVerdict({ evaluations: staleEval });
  assert.equal(stale.code, "unknown");
  assert.equal(stale.label, "未知");
  assert.equal(stale.tone, "muted");
  const missing = shared.selectCapacityVerdict({ evaluations: null });
  assert.equal(missing.code, "unknown");
  void staleDoc;
});

test("R188-14 display verdict agrees with evaluateHost at every alert/admit/stop and memory threshold boundary", async () => {
  const shared = await loadVerdict();
  const engine = await loadEngine();
  for (const role of ["interactive", "worker"]) {
    const profile = engine.HOST_ROLE_PROFILES[role];
    for (const cores of [8, 16]) {
      const avgCases = [
        profile.alertCpuThreshold - 0.02,
        profile.alertCpuThreshold,
        profile.alertCpuThreshold + 0.001,
        profile.admitThreshold - 0.02,
        profile.admitThreshold,
        profile.admitThreshold + 0.001,
        profile.stopThreshold - 0.001,
        profile.stopThreshold,
        profile.stopThreshold + 0.001,
      ].filter((value) => value > 0 && value <= 1);
      for (const avg of avgCases) {
        const { evaluations, verdict } = await verdictFor({ cores, role, avg: Math.round(avg * 1000) / 1000, short: Math.round(avg * 1000) / 1000, availMB: 32_768 });
        // Reference: first-match priority evaluated over the REAL raw outputs.
        const h = evaluations.heavy;
        const n = evaluations.normal;
        const l = evaluations.light;
        let expected;
        if (h.elasticState === "degraded") expected = "unknown";
        else if ([h, n, l].some((e) => e.elasticState === "half_open")) expected = "probing";
        else if (h.elasticState === "paused") expected = "paused";
        else if (h.admitted) expected = "ok";
        else if (n.admitted || l.admitted) expected = "small_only";
        else if (l.elasticState === "warming") expected = "wait";
        else expected = "red";
        assert.equal(verdict.code, expected, `${role} ${cores}c avg=${avg}: heavy=${h.elasticState}/${h.admitted} normal=${n.elasticState}/${n.admitted} light=${l.elasticState}/${l.admitted}`);
        if (h.admitted) assert.equal(h.inAlertZone, false, "admitted heavy can never be in alert zone");
        if (avg >= profile.admitThreshold + 1e-9) {
          assert.equal(verdict.code, "red", `${role} ${cores}c avg ${avg} at/above admit line must be 不可承接`);
          const metrics = shared.buildCapacityMetrics({ role, totalMemMB: 65_536, availMemMB: 32_768, baseReserveMB: profile.baseReserveMB, cpuCores: cores, cpuAvg60s: avg, cpuShortRatio: avg, cpuAvg60sSpanMs: 60_000 }, verdict);
          assert.equal(metrics.cpuBarFraction, 1, "CPU bar is full at/above admit line");
          assert.equal(metrics.cpuRemainingFraction, 0, "R190 CPU remaining battery is empty at/above admit line");
          assert.equal(metrics.netCpuRemaining, 0);
          assert.equal(metrics.reservedCpuSegment, 0);
        }
      }
      const profile2 = profile;
      const memCases = [
        profile2.baseReserveMB - 100,
        profile2.baseReserveMB,
        profile2.baseReserveMB + 1,
        profile2.baseReserveMB + 512,
        profile2.baseReserveMB + 1024,
        profile2.baseReserveMB + profile2.alertMemBufferMB - 1,
        profile2.baseReserveMB + profile2.alertMemBufferMB,
        profile2.baseReserveMB + profile2.alertMemBufferMB + 1,
        profile2.baseReserveMB + 4096,
        profile2.baseReserveMB + 8192,
      ];
      for (const availMB of memCases) {
        const { evaluations, verdict } = await verdictFor({ cores, role, avg: 0.1, short: 0.1, availMB });
        const h = evaluations.heavy;
        const n = evaluations.normal;
        const l = evaluations.light;
        let expected;
        if (h.admitted) expected = "ok";
        else if (n.admitted || l.admitted) expected = "small_only";
        else if (l.elasticState === "warming") expected = "wait";
        else expected = "red";
        assert.equal(verdict.code, expected, `${role} ${cores}c avail=${availMB}: heavy=${h.elasticState}/${h.admitted} normal=${n.elasticState}/${n.admitted} light=${l.elasticState}/${l.admitted}`);
        const metrics = shared.buildCapacityMetrics({ role, totalMemMB: 16_384, availMemMB: availMB, baseReserveMB: profile2.baseReserveMB, cpuCores: cores, cpuAvg60s: 0.1, cpuShortRatio: 0.1, cpuAvg60sSpanMs: 60_000 }, verdict);
        const availableAfter = Math.max(0, availMB - profile2.baseReserveMB);
        assert.ok(Math.abs(metrics.availableAfterReserveMB - availableAfter) < 1e-6, "non-negative headroom after reserve");
        if (availableAfter === 0) {
          assert.equal(verdict.code, "red", "zero available memory after reserve must be 不可承接");
          assert.equal(metrics.memoryBarFraction, 1, "memory bar full when available memory after reserve reaches zero");
          assert.equal(metrics.memRemainingFraction, 0, "R190 memory remaining battery is empty when net available reaches zero");
          assert.equal(metrics.netMemRemaining, 0);
        }
        if (verdict.code === "ok") {
          assert.ok(metrics.cpuBarFraction < 1 && metrics.memoryBarFraction < 1);
          assert.ok(metrics.cpuRemainingFraction > 0 && metrics.memRemainingFraction > 0, "an admitted host has remaining battery on both resources");
        }
      }
    }
  }
});

test("R188-15 exhaustive tri-state combination table: first-match priority is total, unique and complete", async () => {
  const shared = await loadVerdict();
  const limit = (flags = {}) => ({ cpu: false, memory: false, cpuSustained: false, cpuBurst: false, memoryBottomLine: false, memoryAlert: false, ...flags });
  const templates = [
    { key: "open", admitted: true, elasticState: "open", reason: "可承接", capacityLimit: limit() },
    { key: "probe", admitted: true, elasticState: "half_open", reason: "半开试探", capacityLimit: limit() },
    { key: "warming-cpu", admitted: false, elasticState: "warming", reason: "警惕区冷却中(剩20s)", capacityLimit: limit({ cpu: true, cpuSustained: true }) },
    { key: "warming-burst", admitted: false, elasticState: "warming", reason: "警惕区冷却中(剩20s)", capacityLimit: limit({ cpu: true, cpuBurst: true }) },
    { key: "warming-mem", admitted: false, elasticState: "warming", reason: "警惕区冷却中(剩20s)", capacityLimit: limit({ memory: true, memoryAlert: true }) },
    { key: "cruise-cpu", admitted: false, elasticState: "cruise", reason: "巡航中(CPU 60%)", capacityLimit: limit({ cpu: true, cpuSustained: true }) },
    { key: "full-cpu", admitted: false, elasticState: "full", reason: "饱和中(CPU 90%)", capacityLimit: limit({ cpu: true, cpuSustained: true }) },
    { key: "full-mem", admitted: false, elasticState: "full", reason: "内存留底线", capacityLimit: limit({ memory: true, memoryBottomLine: true }) },
    { key: "cruise-both", admitted: false, elasticState: "cruise", reason: "巡航中", capacityLimit: limit({ cpu: true, cpuSustained: true, memory: true, memoryBottomLine: true }) },
    { key: "backoff", admitted: false, elasticState: "backing_off", reason: "退避中(429,剩30s)", capacityLimit: limit() },
    { key: "degraded", admitted: false, elasticState: "degraded", reason: "指标未就绪(不可承接)", capacityLimit: limit() },
    { key: "paused", admitted: false, elasticState: "paused", reason: "勿扰中", capacityLimit: limit() },
  ];
  let total = 0;
  const counts = new Map();
  for (const h of templates) for (const n of templates) for (const l of templates) {
    total += 1;
    const evaluations = { heavy: { ...h, cpuAvg60s: 0.5, cpuShortRatio: h.key === "warming-burst" ? 0.8 : 0.5, pendingBufferMB: 0, pendingReservationCores: 0 }, normal: { ...n }, light: { ...l } };
    const verdict = shared.selectCapacityVerdict({ evaluations });
    const anyHalfOpen = [h, n, l].some((e) => e.elasticState === "half_open");
    const reference = h.elasticState === "degraded"
      ? "unknown"
      : h.elasticState === "paused"
        ? "paused"
        : anyHalfOpen
          ? "probing"
          : h.admitted
            ? "ok"
            : n.admitted || l.admitted
              ? "small_only"
              : l.elasticState === "warming"
                ? "wait"
                : "red";
    assert.equal(verdict.code, reference, `combo h=${h.key} n=${n.key} l=${l.key}`);
    // Exactly one label/tone and the label matches the selected code.
    assert.equal(verdict.label, shared.CAPACITY_VERDICT_LABELS[verdict.code]);
    const expectedTone = verdict.code === "ok" ? "ok" : verdict.code === "red" ? "danger" : verdict.code === "small_only" || verdict.code === "wait" || verdict.code === "probing" || verdict.code === "paused" ? "warning" : "muted";
    assert.equal(verdict.tone, expectedTone);
    // Capacity limitations only color metrics on non-green capacity verdicts.
    if (verdict.code === "ok" || verdict.code === "probing" || verdict.code === "paused" || verdict.code === "unknown") {
      assert.equal(verdict.cpuTriggered, false);
      assert.equal(verdict.memoryTriggered, false);
    }
    counts.set(verdict.code, (counts.get(verdict.code) ?? 0) + 1);
  }
  assert.equal(total, templates.length ** 3);
  for (const code of ["ok", "small_only", "wait", "red", "probing", "paused", "unknown"]) assert.ok((counts.get(code) ?? 0) > 0, `reachable ${code}`);
  assert.equal(counts.get("controller") ?? 0, 0);
  void limit;
});
