import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_TELEMETRY_TTL_MS,
  HOST_ROLE_PROFILES,
  TELEMETRY_CPU_SAMPLE_INTERVAL_MS,
  TELEMETRY_CPU_WINDOW_SIZE,
  TELEMETRY_KEEPALIVE_INTERVAL_MS,
  TELEMETRY_MIN_PUBLISH_INTERVAL_MS,
  TELEMETRY_CPU_PUBLISH_DELTA,
  hostTelemetrySignalSchema,
  getHostRoleProfile,
  computeCpuBusyRatio,
  createCpuRollingAverager,
  parseLinuxMeminfoAvailableMB,
  parseWindowsAvailableMemMB,
  computeWindowsAvailableMB,
  sampleAvailableMemMB,
  nextHostCapacityState,
  computeNetFreeCores,
  computeNetFreeMemBucketGB,
  buildHostTelemetrySignal,
  evaluateTelemetryDeadband,
  createHostTelemetryPublisher,
} from "../server/host-telemetry.ts";
import {
  HOST_TELEMETRY_METADATA_KEY,
  createWorkspaceMetadataTelemetryTransport,
  selectTelemetryWorkspace,
} from "../server/telemetry-transport.ts";

/** R123 layer 1: target-side autonomous sampling, capacity state machine, dead-band publisher. */

const T0 = 1_700_000_000_000;

function cpuSnapshot(busy, idle) {
  return [{ model: "test-cpu", speed: 1000, times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }];
}

function makeAveragerFeeder() {
  const counters = { busy: 100, idle: 900 };
  return {
    counters,
    now: () => cpuSnapshot(counters.busy, counters.idle),
    add(busyDelta, idleDelta) {
      counters.busy += busyDelta;
      counters.idle += idleDelta;
    },
  };
}

test("R123 telemetry: cpuCores is static, >=1 and the 15s/4-window/60s constants match the contract", () => {
  assert.equal(TELEMETRY_CPU_SAMPLE_INTERVAL_MS, 15_000);
  assert.equal(TELEMETRY_CPU_WINDOW_SIZE, 4);
  assert.equal(DEFAULT_TELEMETRY_TTL_MS, 90_000);
  assert.equal(TELEMETRY_MIN_PUBLISH_INTERVAL_MS, 30_000);
  assert.equal(TELEMETRY_KEEPALIVE_INTERVAL_MS, 60_000);
  assert.equal(TELEMETRY_CPU_PUBLISH_DELTA, 0.1);
  assert.equal(HOST_ROLE_PROFILES.interactive.admitThreshold, 0.45);
  assert.equal(HOST_ROLE_PROFILES.interactive.stopThreshold, 0.6);
  assert.equal(HOST_ROLE_PROFILES.interactive.baseReserveMB, 6144);
  assert.equal(HOST_ROLE_PROFILES.worker.admitThreshold, 0.65);
  assert.equal(HOST_ROLE_PROFILES.worker.stopThreshold, 0.8);
  assert.equal(HOST_ROLE_PROFILES.worker.baseReserveMB, 4096);
  assert.equal(getHostRoleProfile(undefined).role, "interactive", "default role is the conservative interactive profile");
  assert.equal(getHostRoleProfile("unknown").role, "interactive");
  assert.equal(getHostRoleProfile("worker").baseReserveMB, 4096);
});

test("R123 telemetry: CPU delta ratio is derived from os.cpus cumulative times, clamps and survives resets", () => {
  const prev = cpuSnapshot(100, 900);
  assert.equal(computeCpuBusyRatio(prev, cpuSnapshot(150, 950)), 0.5);
  assert.equal(computeCpuBusyRatio(prev, cpuSnapshot(200, 1100)), 1 - 200 / 300);
  assert.equal(computeCpuBusyRatio(prev, cpuSnapshot(100, 900)), 0, "zero delta is a safe 0, never NaN");
  assert.equal(computeCpuBusyRatio(prev, cpuSnapshot(10, 10)), 0, "counter reset is a safe 0");
  assert.equal(computeCpuBusyRatio(cpuSnapshot(0, 0), cpuSnapshot(100, 0)), 1, "zero idle delta means fully busy, clamped to 1");
  assert.equal(computeCpuBusyRatio(prev, cpuSnapshot(-500, 1500)), 0, "negative deltas are treated as a reset, never NaN");
  const multi = [
    { times: { user: 100, nice: 0, sys: 0, idle: 900, irq: 0 } },
    { times: { user: 100, nice: 0, sys: 0, idle: 900, irq: 0 } },
  ];
  const multiNext = [
    { times: { user: 150, nice: 0, sys: 0, idle: 950, irq: 0 } },
    { times: { user: 100, nice: 0, sys: 0, idle: 1000, irq: 0 } },
  ];
  assert.equal(computeCpuBusyRatio(multi, multiNext), 0.25, "all cores are aggregated before the ratio");
});

test("R123 telemetry: 60s average keeps only the latest four 15s windows and spreads a single spike", () => {
  const feed = makeAveragerFeeder();
  const avg = createCpuRollingAverager();
  assert.equal(avg.record(feed.now()), 0, "the first sample only establishes the baseline");
  assert.deepEqual([...avg.windows], []);

  feed.add(50, 50); // 50% busy
  assert.equal(avg.record(feed.now()), 0.5);
  feed.add(100, 0); // 100% busy spike
  assert.equal(avg.record(feed.now()), 0.75, "one spike is only one of the windows");
  feed.add(0, 100); // 0% busy
  assert.equal(avg.record(feed.now()), 0.5);
  feed.add(50, 50); // 50% busy -> four windows [0.5, 1, 0, 0.5]
  assert.equal(avg.record(feed.now()), 0.5);
  assert.equal(avg.windows.length, 4);

  feed.add(25, 75); // 25% busy -> oldest window (0.5) is evicted
  assert.equal(avg.record(feed.now()), 0.4375, "average of [1.0, 0.0, 0.5, 0.25]");
  assert.deepEqual([...avg.windows], [1, 0, 0.5, 0.25]);
  assert.equal(avg.record(feed.now()), 0.1875, "zero delta records an idle 0 window without NaN");
  assert.equal(avg.windows.length, 4);
  assert.deepEqual([...avg.windows], [0, 0.5, 0.25, 0]);
});

test("R123 telemetry: Linux reads MemAvailable (never os.freemem) and only falls back when the file is unusable", async () => {
  const meminfo = ["MemTotal:       32768000 kB", "MemFree:          200000 kB", "MemAvailable:    8388608 kB", "Buffers:           10000 kB"].join("\n");
  assert.equal(parseLinuxMeminfoAvailableMB(meminfo), 8192);
  assert.equal(parseLinuxMeminfoAvailableMB("MemFree: 1024 kB\n"), null, "MemFree alone is not accepted on Linux");
  assert.equal(parseLinuxMeminfoAvailableMB("MemAvailable: 1572864 kB"), 1536);

  let freememCalls = 0;
  const freememBytes = () => {
    freememCalls += 1;
    return 512 * 1024 * 1024;
  };
  const linux = await sampleAvailableMemMB({
    platform: "linux",
    readFileText: async () => meminfo,
    freememBytes,
  });
  assert.equal(linux.availMemMB, 8192);
  assert.equal(linux.basis, "linux-memavailable");
  assert.equal(linux.fallback, false);
  assert.equal(freememCalls, 0, "Linux normal path never calls os.freemem()");

  const unreadable = await sampleAvailableMemMB({
    platform: "linux",
    readFileText: async () => {
      throw new Error("EACCES /proc/meminfo secret /home/alice/.token");
    },
    freememBytes,
  });
  assert.equal(unreadable.availMemMB, 512);
  assert.equal(unreadable.fallback, true);
  assert.equal(unreadable.basis, "fallback-os-freemem");
  assert.equal(freememCalls, 1);
  assert.doesNotMatch(JSON.stringify(unreadable), /alice|token|EACCES|\/home/);

  const missingLine = await sampleAvailableMemMB({
    platform: "linux",
    readFileText: async () => "MemFree: 1024 kB\n",
    freememBytes,
  });
  assert.equal(missingLine.fallback, true, "no MemAvailable line falls back safely");
});

test("R123 telemetry: Windows uses min(available physical, remaining commit) and falls back silently on query failure", async () => {
  // 4 GiB physical available vs 6 GiB commit available -> physical is smaller.
  assert.equal(computeWindowsAvailableMB(4194304, 6291456), 4096);
  // 8 GiB physical available vs 3 GiB commit available -> commit is smaller.
  assert.equal(computeWindowsAvailableMB(8388608, 3145728), 3072);
  assert.equal(parseWindowsAvailableMemMB("4194304 6291456"), 4096);
  assert.equal(parseWindowsAvailableMemMB("8388608 3145728"), 3072);
  assert.equal(parseWindowsAvailableMemMB("not-a-number"), null);
  assert.equal(parseWindowsAvailableMemMB(""), null);

  let freememCalls = 0;
  const freememBytes = () => {
    freememCalls += 1;
    return 1024 * 1024 * 1024;
  };
  const win = await sampleAvailableMemMB({
    platform: "win32",
    runWindowsQuery: async () => "8388608 3145728",
    freememBytes,
  });
  assert.equal(win.availMemMB, 3072);
  assert.equal(win.basis, "windows-min-avail-commit");
  assert.equal(win.fallback, false);
  assert.equal(freememCalls, 0);

  const failed = await sampleAvailableMemMB({
    platform: "win32",
    runWindowsQuery: async () => {
      throw new Error("powershell failed at C:\\Users\\alice\\secret.ps1 token=abc123456");
    },
    freememBytes,
  });
  assert.equal(failed.availMemMB, 1024);
  assert.equal(failed.fallback, true);
  assert.equal(failed.basis, "fallback-os-freemem");
  assert.doesNotMatch(JSON.stringify(failed), /alice|secret|abc123456|powershell/i);

  const garbage = await sampleAvailableMemMB({
    platform: "win32",
    runWindowsQuery: async () => "NaN NaN",
    freememBytes,
  });
  assert.equal(garbage.fallback, true);

  const mac = await sampleAvailableMemMB({ platform: "darwin", freememBytes });
  assert.equal(mac.availMemMB, 1024);
  assert.equal(mac.fallback, true);
  assert.equal(mac.basis, "fallback-os-freemem");
});

test("R123 telemetry: dual-threshold hysteresis for interactive/worker roles and paused is absorbing", () => {
  const interactive = getHostRoleProfile("interactive");
  const at = (currentState, cpuAvg60s, availMemMB, extra = {}) =>
    nextHostCapacityState({ currentState, cpuAvg60s, availMemMB, role: "interactive", ...extra });

  assert.equal(at("open", 0.449, 20_000), "open");
  assert.equal(at("open", 0.45, 20_000), "cruise", "admit threshold is inclusive for leaving open");
  assert.equal(at("open", 0.599, 20_000), "cruise");
  assert.equal(at("open", 0.6, 20_000), "full", "stop threshold is inclusive");
  assert.equal(at("open", 0.1, 6144), "full", "memory at or below reserve is full even with idle CPU");
  assert.equal(at("open", 0.1, 6145), "open");
  assert.equal(at("open", 0.65, 6144), "full", "full wins over cruise when both trigger");

  assert.equal(at("cruise", 0.44, 20_000), "open", "reopen needs cpu < admit AND mem > reserve");
  assert.equal(at("cruise", 0.45, 20_000), "cruise");
  assert.equal(at("cruise", 0.1, 6144), "full", "memory pressure escalates a cruising host to full");
  assert.equal(at("cruise", 0.7, 20_000), "full", "stop threshold escalates a cruising host to full");
  assert.equal(at("full", 0.44, 20_000), "open");
  assert.equal(at("full", 0.44, 6144), "full");
  assert.equal(at("full", 0.1, 6145), "open");
  assert.equal(at("full", 0.5, 20_000), "full", "full does not downgrade to cruise without reopening");

  assert.equal(at("open", 0.1, 20_000, { paused: true }), "paused");
  assert.equal(at("paused", 0.0, 100_000, { paused: false }), "paused", "paused is absorbing while reported");
  assert.equal(interactive.stopThreshold, 0.6);

  const worker = (currentState, cpuAvg60s, availMemMB) => nextHostCapacityState({ currentState, cpuAvg60s, availMemMB, role: "worker" });
  assert.equal(worker("open", 0.64, 20_000), "open");
  assert.equal(worker("open", 0.65, 20_000), "cruise");
  assert.equal(worker("open", 0.79, 20_000), "cruise");
  assert.equal(worker("open", 0.8, 20_000), "full");
  assert.equal(worker("open", 0.1, 4096), "full");
  assert.equal(worker("open", 0.1, 4097), "open");
  assert.equal(worker("cruise", 0.64, 20_000), "open");
  assert.equal(worker("cruise", 0.65, 20_000), "cruise");
});

test("R123 telemetry: signal formulas, 2GB buckets, two-decimal display and strict Zod schema", () => {
  assert.equal(computeNetFreeCores(16, 0.476), 8.32);
  assert.equal(computeNetFreeCores(8, 0.991), 0.08);
  assert.equal(computeNetFreeCores(8, 0.999), 0, "two-decimal display rounds 0.999 to 1.00 before the formula");
  assert.equal(computeNetFreeMemBucketGB(6144 + 2047, 6144), 0);
  assert.equal(computeNetFreeMemBucketGB(6144 + 2048, 6144), 2);
  assert.equal(computeNetFreeMemBucketGB(6144 + 4095, 6144), 2);
  assert.equal(computeNetFreeMemBucketGB(6144 + 4096, 6144), 4);
  assert.equal(computeNetFreeMemBucketGB(100, 6144), 0, "below reserve is clamped to 0, never negative");

  const signal = buildHostTelemetrySignal({
    serverId: "srv-a",
    state: "open",
    role: "interactive",
    cpuCores: 16,
    cpuAvg60s: 0.476,
    availMemMB: 30_000,
    sampledAt: T0,
  });
  assert.equal(signal.version, 1);
  assert.equal(signal.cpuAvg60s, 0.48);
  assert.equal(signal.baseReserveMB, 6144);
  assert.equal(signal.netFreeCores, 8.32);
  assert.equal(signal.netFreeMemBucketGB, 22);
  assert.equal(signal.ttlMs, 90_000);
  assert.equal(hostTelemetrySignalSchema.parse(signal).serverId, "srv-a");
  assert.equal(hostTelemetrySignalSchema.parse({ ...signal, ttlMs: undefined }).ttlMs, 90_000, "ttl defaults to 90s when omitted");

  const worker = buildHostTelemetrySignal({ serverId: "srv-w", state: "cruise", role: "worker", cpuCores: 8, cpuAvg60s: 0.7, availMemMB: 8192, sampledAt: T0, ttlMs: 45_000 });
  assert.equal(worker.baseReserveMB, 4096);
  assert.equal(worker.netFreeCores, 2.4);
  assert.equal(worker.netFreeMemBucketGB, 4);
  assert.equal(worker.ttlMs, 45_000);

  for (const [label, bad] of [
    ["extra key", { ...signal, reason: "C:\\Users\\alice\\token=abc" }],
    ["bad state", { ...signal, state: "busy" }],
    ["bad role", { ...signal, role: "gpu" }],
    ["bad version", { ...signal, version: 2 }],
    ["cpu above 1", { ...signal, cpuAvg60s: 1.2 }],
    ["negative cores", { ...signal, cpuCores: 0 }],
    ["missing serverId", { ...signal, serverId: "" }],
    ["string number", { ...signal, availMemMB: "30000" }],
    ["negative bucket", { ...signal, netFreeMemBucketGB: -2 }],
    ["zero ttl", { ...signal, ttlMs: 0 }],
  ]) {
    assert.equal(hostTelemetrySignalSchema.safeParse(bad).success, false, `${label} must be rejected`);
  }
});

function baselineFrom(signal) {
  return { sampledAt: signal.sampledAt, state: signal.state, netFreeMemBucketGB: signal.netFreeMemBucketGB, cpuAvg60s: signal.cpuAvg60s };
}

function rawSignal(overrides = {}) {
  return buildHostTelemetrySignal({
    serverId: "srv-a",
    state: "open",
    role: "interactive",
    cpuCores: 8,
    cpuAvg60s: 0.2,
    availMemMB: 20_000,
    sampledAt: T0,
    ...overrides,
  });
}

test("R123 telemetry: dead-band publishes initial/state/bucket change immediately, throttles CPU drift to 30s, keepalive 60s only when working", () => {
  const base = rawSignal();
  assert.equal(evaluateTelemetryDeadband({ signal: base, lastPublished: null, working: false }).publish, true, "initial publish");
  const last = baselineFrom(base);

  assert.equal(evaluateTelemetryDeadband({ signal: { ...base, sampledAt: T0 + 1000 }, lastPublished: last, working: false }).publish, false);
  assert.equal(
    evaluateTelemetryDeadband({ signal: { ...base, state: "cruise", sampledAt: T0 + 1000 }, lastPublished: last, working: false }).publish,
    true,
    "state flip is immediate",
  );
  assert.equal(
    evaluateTelemetryDeadband({ signal: rawSignal({ availMemMB: 20_000 + 2048, sampledAt: T0 + 1000 }), lastPublished: last, working: false }).publish,
    true,
    "crossing a 2GB bucket is a discrete capacity change and publishes immediately",
  );
  assert.equal(
    evaluateTelemetryDeadband({ signal: { ...base, sampledAt: T0 + 1000, cpuAvg60s: 0.31 }, lastPublished: last, working: false }).publish,
    false,
    "CPU drift >= 0.10 before 30s is still inside the dead-band",
  );
  assert.equal(
    evaluateTelemetryDeadband({ signal: { ...base, sampledAt: T0 + 29_999, cpuAvg60s: 0.31 }, lastPublished: last, working: false }).publish,
    false,
  );
  assert.equal(
    evaluateTelemetryDeadband({ signal: { ...base, sampledAt: T0 + 30_000, cpuAvg60s: 0.31 }, lastPublished: last, working: false }).publish,
    true,
    "CPU drift >= 0.10 after 30s publishes",
  );
  assert.equal(
    evaluateTelemetryDeadband({ signal: { ...base, sampledAt: T0 + 60_000, cpuAvg60s: 0.29 }, lastPublished: last, working: false }).publish,
    false,
    "CPU change below 0.10 is noise",
  );
  assert.equal(
    evaluateTelemetryDeadband({ signal: { ...base, sampledAt: T0 + 59_999 }, lastPublished: last, working: true }).publish,
    false,
  );
  assert.equal(
    evaluateTelemetryDeadband({ signal: { ...base, sampledAt: T0 + 60_000 }, lastPublished: last, working: true }).publish,
    true,
    "working hosts keepalive at 60s",
  );
  assert.equal(
    evaluateTelemetryDeadband({ signal: { ...base, sampledAt: T0 + 60_000 }, lastPublished: last, working: false }).publish,
    false,
    "idle hosts never send the 60s keepalive",
  );
  assert.equal(evaluateTelemetryDeadband({ signal: { ...base, sampledAt: T0 + 600_000 }, lastPublished: last, working: false }).publish, false);
  assert.equal(
    evaluateTelemetryDeadband({ signal: base, lastPublished: last, runningCount: 0, activeFollowers: 1 }).publish,
    false,
    "followers count as working, but keepalive still needs 60s",
  );
  assert.equal(
    evaluateTelemetryDeadband({ signal: { ...base, sampledAt: T0 + 60_000 }, lastPublished: last, runningCount: 0, activeFollowers: 1 }).publish,
    true,
  );
});

test("R123 telemetry: publisher writes on discrete changes, sleeps with zero writes while idle and retries skipped writes", async () => {
  let now = T0;
  const feed = makeAveragerFeeder();
  feed.add(50, 50); // baseline then each following window samples a steady 30% busy delta
  const writes = [];
  let runningCount = 0;
  let activeFollowers = 0;
  let memory = { availMemMB: 20_000, basis: "linux-memavailable", fallback: false };
  let allowWrite = true;
  const transport = {
    async read() {
      return null;
    },
    async write(api, signal) {
      if (!allowWrite) return false;
      writes.push({ at: now, signal: structuredClone(signal) });
      return true;
    },
  };
  const publisher = createHostTelemetryPublisher({
    serverId: "srv-target",
    transport,
    now: () => now,
    sampleCpuTimes: () => feed.now(),
    sampleMemory: async () => memory,
    getActivity: () => ({ runningCount, activeFollowers }),
    getSettings: () => ({ hostRole: "interactive", paused: false }),
  });
  const step = async ({ deltaBusy = 30, deltaIdle = 70, advance = 15_000 } = {}) => {
    feed.add(deltaBusy, deltaIdle);
    now += advance;
    return publisher.sampleNow();
  };

  // First sample establishes the CPU baseline (avg 0) and publishes the initial signal.
  let result = await publisher.sampleNow();
  assert.equal(result.published, true);
  assert.equal(writes.length, 1);
  assert.equal(result.signal.state, "open");
  assert.equal(result.signal.cpuAvg60s, 0);
  assert.equal(writes[0].signal.serverId, "srv-target");
  assert.equal(JSON.stringify(writes[0].signal).includes("basis"), false, "internal memory basis never leaves the target");

  // t+15s: cpu avg jumps to 0.30 but the 30s throttle suppresses it and the host is idle.
  result = await step();
  assert.equal(result.decision.publish, false);
  assert.equal(writes.length, 1);

  // t+30s: avg is still 0.30, >= 0.10 above last published (0) and 30s elapsed -> publish once.
  result = await step();
  assert.equal(result.decision.publish, true);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].signal.cpuAvg60s, 0.3);

  // Idle, same state/bucket/CPU: no keepalive, zero writes while the clock advances minutes.
  const writesAtRest = writes.length;
  const restStart = now;
  for (let i = 0; i < 16; i++) await step(); // t+30s .. t+270s after last publish
  assert.equal(now - restStart, 240_000);
  assert.equal(writes.length, writesAtRest, "idle host with no discrete change writes 0 times over 4 minutes");
  assert.equal(writes.length, 2);

  // Working: keepalive every 60s since the previous publish.
  runningCount = 1;
  await step(); // +15
  await step(); // +30
  await step(); // +45
  await step(); // +60
  assert.equal(writes.length, 3, "working host keepalive fires at 60s");
  assert.equal(writes[2].at - writes[1].at >= 60_000, true);

  // Back to idle: no more keepalives.
  const afterKeepalive = writes.length;
  runningCount = 0;
  for (let i = 0; i < 8; i++) await step();
  assert.equal(writes.length, afterKeepalive);

  // A memory bucket change while idle is a discrete capacity change -> publish.
  memory = { availMemMB: 18_000, basis: "linux-memavailable", fallback: false };
  result = await step();
  assert.equal(result.published, true);
  assert.equal(writes.length, afterKeepalive + 1);
  assert.equal(writes.at(-1).signal.netFreeMemBucketGB < writes[1].signal.netFreeMemBucketGB, true);

  // State flip to full is published immediately even inside 30s.
  memory = { availMemMB: 4_000, basis: "linux-memavailable", fallback: false };
  result = await step({ advance: 5_000 });
  assert.equal(result.published, true);
  assert.equal(result.signal.state, "full");
  assert.equal(writes.at(-1).signal.state, "full");

  publisher.dispose();

  // A transport that skips (no workspace / no permission) is silent and does not update lastPublished.
  const retryWrites = [];
  let retryAllow = false;
  let retryNow = T0;
  const retrying = createHostTelemetryPublisher({
    serverId: "srv-retry",
    transport: {
      async read() {
        return null;
      },
      async write(api, signal) {
        if (!retryAllow) return false;
        retryWrites.push(signal);
        return true;
      },
    },
    now: () => retryNow,
    sampleCpuTimes: () => feed.now(),
    sampleMemory: async () => ({ availMemMB: 20_000, basis: "linux-memavailable", fallback: false }),
    getActivity: () => ({ runningCount: 1, activeFollowers: 0 }),
    getSettings: () => ({ hostRole: "interactive", paused: false }),
  });
  let skipped = await retrying.sampleNow();
  assert.equal(skipped.published, false);
  assert.equal(skipped.decision.publish, true, "the decision still wants to publish; only the transport skipped");
  retryNow += 15_000;
  feed.add(0, 100);
  await retrying.sampleNow();
  assert.equal(retryWrites.length, 0);
  assert.equal(skipped.signal.serverId, "srv-retry");
  retrying.dispose();
});

test("R123 telemetry transport: metadata key is exclusive, preferred directory wins and temporary/internal workspaces are never used", async () => {
  assert.equal(HOST_TELEMETRY_METADATA_KEY, "cross-host-orchestrator.host-telemetry");
  const entries = [
    { id: "w-temp", workspaceDirectory: "C:\\Users\\alice\\AppData\\Local\\Temp\\scratch", internal: false, background: false },
    { id: "w-internal", workspaceDirectory: "E:\\ai-workspace\\internal", internal: true, background: false },
    { id: "w-bg", workspaceDirectory: "E:\\ai-workspace\\background", internal: false, background: true },
    { id: "w-main", workspaceDirectory: "E:\\ai-workspace\\杂项", internal: false, background: false },
    { id: "w-pref", workspaceDirectory: "E:\\ai-workspace\\preferred", internal: false, background: false },
  ];
  assert.equal(selectTelemetryWorkspace(entries).id, "w-main", "first non-temporary resident active workspace");
  assert.equal(selectTelemetryWorkspace(entries, "E:\\ai-workspace\\preferred").id, "w-pref");
  assert.equal(selectTelemetryWorkspace(entries, "E:\\ai-workspace\\preferred\\").id, "w-pref", "trailing slash normalized");
  assert.equal(selectTelemetryWorkspace([entries[0], entries[1], entries[2]]), null, "never fall back to temp/internal/background workspaces");
  assert.equal(selectTelemetryWorkspace([]), null);
  assert.equal(selectTelemetryWorkspace(entries, "E:\\not-there").id, "w-main", "unmatched preferred dir degrades to first resident workspace");

  const writes = [];
  let createCalls = 0;
  const api = {
    workspaces: {
      list: async () => ({ entries, pageInfo: { hasMore: false, nextCursor: null } }),
      ref: (id) => ({
        setMetadata: async (patch) => {
          writes.push({ id, patch });
        },
      }),
      create: async () => {
        createCalls += 1;
        throw new Error("must never create a fake workspace for telemetry");
      },
      open: async () => {
        createCalls += 1;
        throw new Error("must never open/create a workspace for telemetry");
      },
    },
  };
  const transport = createWorkspaceMetadataTelemetryTransport({ getPreferredDirectory: () => "E:\\ai-workspace\\preferred" });
  const signal = rawSignal({ serverId: "srv-target" });
  assert.equal(await transport.write(api, signal), true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id, "w-pref");
  assert.deepEqual(Object.keys(writes[0].patch), [HOST_TELEMETRY_METADATA_KEY], "only the exclusive metadata key is patched");
  assert.deepEqual(writes[0].patch[HOST_TELEMETRY_METADATA_KEY], signal);
  assert.equal(createCalls, 0, "no workspace create/open was attempted");

  // No active workspace at all -> silent skip, never throws, never creates one.
  const emptyApi = { workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }), create: api.workspaces.create, open: api.workspaces.open } };
  assert.equal(await transport.write(emptyApi, signal), false);
  // No permission / setMetadata throws with a secret-laden path -> still silent false.
  const deniedApi = {
    workspaces: {
      list: async () => ({ entries: [entries[3]], pageInfo: { hasMore: false } }),
      ref: () => ({
        setMetadata: async () => {
          throw new Error("EACCES /home/alice/.paseo/token=supersecret123");
        },
      }),
    },
  };
  assert.equal(await transport.write(deniedApi, signal), false);
  // Missing workspaces API on an old host -> silent skip.
  assert.equal(await transport.write({ agents: {} }, signal), false);
  assert.equal(await transport.write(null, signal), false);
});

test("R123 telemetry transport: reader picks the newest valid signal only, ignores forged extras and degrades gracefully", async () => {
  const older = buildHostTelemetrySignal({ serverId: "srv-a", state: "open", role: "interactive", cpuCores: 8, cpuAvg60s: 0.2, availMemMB: 20_000, sampledAt: T0 - 5000 });
  const newer = buildHostTelemetrySignal({ serverId: "srv-a", state: "cruise", role: "worker", cpuCores: 16, cpuAvg60s: 0.58, availMemMB: 30_000, sampledAt: T0 });
  const otherHost = buildHostTelemetrySignal({ serverId: "srv-b", state: "open", role: "interactive", cpuCores: 4, cpuAvg60s: 0.1, availMemMB: 12_000, sampledAt: T0 + 10 });
  const api = {
    workspaces: {
      list: async () => ({
        entries: [
          { id: "w1", workspaceDirectory: "/work/one", metadata: { "unrelated.plugin.key": "SECRET_SHOULD_NOT_LEAK", [HOST_TELEMETRY_METADATA_KEY]: { ...newer, sampledAt: T0 - 1 } } },
          { id: "w2", workspaceDirectory: "/work/two", metadata: { [HOST_TELEMETRY_METADATA_KEY]: { ...older } } },
          { id: "w3", workspaceDirectory: "/work/three", metadata: { [HOST_TELEMETRY_METADATA_KEY]: newer } },
          { id: "w4", workspaceDirectory: "/work/four", metadata: { [HOST_TELEMETRY_METADATA_KEY]: { ...newer, sampledAt: T0 + 99, forged: "/home/alice/.ssh token=abc123" } } },
          { id: "w5", workspaceDirectory: "/work/five", metadata: { [HOST_TELEMETRY_METADATA_KEY]: otherHost } },
        ],
        pageInfo: { hasMore: false },
      }),
    },
  };
  const transport = createWorkspaceMetadataTelemetryTransport();
  const read = await transport.read(api, { expectedServerId: "srv-a" });
  assert.equal(read.serverId, "srv-a");
  assert.equal(read.sampledAt, T0, "newest valid signal for the expected host wins; forged extra field is rejected");
  assert.equal(read.state, "cruise");
  assert.doesNotMatch(JSON.stringify(read), /alice|SECRET|forged|unrelated/);

  assert.equal(await transport.read(api, { expectedServerId: "srv-missing" }), null);
  assert.equal(await transport.read({ workspaces: { list: async () => ({ entries: [{ id: "w", metadata: { [HOST_TELEMETRY_METADATA_KEY]: { ...newer, forged: true } } }], pageInfo: { hasMore: false } }) } }), null);
  assert.equal(await transport.read({ workspaces: { list: async () => { throw new Error("EACCES C:\\Users\\alice\\secret token=abc"); } } }), null);
  assert.equal(await transport.read({ agents: {} }), null);
  assert.equal(await transport.read(null), null);

  // Pagination is followed within a bounded loop so a signal living on page 2 is still found.
  const pagedApi = {
    workspaces: {
      list: async (options) => {
        if (!options?.page?.cursor) {
          return { entries: [{ id: "p1", metadata: {} }], pageInfo: { hasMore: true, nextCursor: "page-2" } };
        }
        return { entries: [{ id: "p2", metadata: { [HOST_TELEMETRY_METADATA_KEY]: newer } }], pageInfo: { hasMore: false, nextCursor: null } };
      },
    },
  };
  const paged = await transport.read(pagedApi, { expectedServerId: "srv-a" });
  assert.equal(paged.sampledAt, T0);
});

test("R123 telemetry publisher: default transport with no active workspace degrades silently (no fake workspace, no publish)", async () => {
  let created = 0;
  const api = {
    hosts: { list: async () => ({ self: { serverId: "srv-target" }, hosts: [] }) },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      create: async () => {
        created += 1;
        return { id: "fake" };
      },
      open: async () => {
        created += 1;
        return { id: "fake" };
      },
    },
  };
  const transport = createWorkspaceMetadataTelemetryTransport();
  const publisher = createHostTelemetryPublisher({
    serverId: "srv-target",
    transport,
    getPaseo: () => api,
    now: () => T0,
    sampleCpuTimes: () => cpuSnapshot(100, 900),
    sampleMemory: async () => ({ availMemMB: 20_000, basis: "linux-memavailable", fallback: false }),
    getActivity: () => ({ runningCount: 1, activeFollowers: 0 }),
    getSettings: () => ({ hostRole: "worker", paused: false }),
  });
  const result = await publisher.sampleNow();
  assert.equal(result.published, false, "no resident active workspace -> telemetry is silently skipped");
  assert.equal(created, 0, "no fake workspace was created");
  assert.equal(result.signal.serverId, "srv-target");
  publisher.dispose();
});
