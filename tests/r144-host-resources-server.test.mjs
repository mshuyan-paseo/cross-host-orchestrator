import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * R144: pure in-memory host resource sampling + public read-only RPC contract.
 * The production modules are loaded lazily so the pre-implementation red baseline
 * reports an explicit missing-module failure for every scenario instead of aborting
 * the whole test file at collection time.
 */
const loadShared = () => import("../shared/host-resources.ts");
const loadServer = () => import("../server/host-resources.ts");

function cpu(busy, idle) {
  return [{ times: { user: busy, nice: 0, sys: 0, irq: 0, idle } }];
}

function linuxFiles(overrides = {}) {
  const files = {
    "/proc/meminfo": "MemTotal:       67108864 kB\nMemFree:        10000000 kB\nMemAvailable:   40960000 kB\n",
    ...overrides,
  };
  return async (path) => {
    if (Object.prototype.hasOwnProperty.call(files, path)) {
      const value = files[path];
      if (value instanceof Error) throw value;
      return value;
    }
    const error = new Error("ENOENT");
    error.code = "ENOENT";
    throw error;
  };
}

function baseServiceOptions(server, overrides = {}) {
  let now = 1_100;
  let sample = cpu(0, 1_000);
  const service = server.createHostResourcesService({
    serverId: "srv-cage",
    hostname: "cage-node",
    platform: "linux",
    cpuCount: 8,
    cpuTimes: () => sample,
    now: () => now,
    readFileText: linuxFiles(),
    totalmemBytes: () => 32 * 1024 ** 3,
    freememBytes: () => 12 * 1024 ** 3,
    getScheduling: () => ({ paused: false, role: "interactive", controller: false }),
    ...overrides,
  });
  return {
    service,
    setNow(value) { now = value; },
    setSample(value) { sample = value; },
  };
}

test("R144 schema: strict snapshot contract accepts a complete sample and rejects unsafe values", async () => {
  const shared = await loadShared();
  assert.equal(typeof shared.hostResourcesSnapshotSchema?.safeParse, "function");
  assert.equal(typeof shared.getHostResourcesRpc, "object");
  assert.equal(typeof shared.getHostResourcesRpc.name, "string");
  assert.match(shared.getHostResourcesRpc.name, /^[a-z][a-z0-9._-]*$/);
  assert.ok(shared.getHostResourcesRpc.output === shared.hostResourcesSnapshotSchema);
  const valid = {
    serverId: "srv-cage",
    hostname: "cage-node",
    platform: "linux",
    cpuCores: 2.5,
    cpuUsageRatio: 0.32,
    cpuUsedCores: 0.8,
    cpuPercent: 32,
    cpuReady: true,
    totalMemMB: 4096,
    availMemMB: 1925,
    usedMemMB: 2171,
    memUsageRatio: 0.53,
    memPercent: 53,
    containerCapped: true,
    capacityState: "cruise",
    sampledAt: 1_100,
  };
  assert.equal(shared.hostResourcesSnapshotSchema.parse(valid).serverId, "srv-cage");
  for (const [field, value] of [
    ["cpuUsageRatio", 1.2],
    ["cpuPercent", 101],
    ["cpuCores", 0],
    ["memUsageRatio", -0.1],
    ["memPercent", 140],
    ["capacityState", "offline"],
    ["sampledAt", -1],
    ["totalMemMB", Number.NaN],
  ]) {
    assert.equal(shared.hostResourcesSnapshotSchema.safeParse({ ...valid, [field]: value }).success, false, `${field} must reject ${value}`);
  }
  assert.equal(shared.hostResourcesSnapshotSchema.safeParse({ ...valid, extra: "path" }).success, false, "strict schema rejects unknown fields");
  assert.equal(shared.hostResourcesSnapshotSchema.safeParse({ ...valid, platform: "" }).success, false);
});

test("R144 CPU: startup baseline yields a real short-window delta, debounces high-frequency calls, and rounds derived values", async () => {
  const server = await loadServer();
  const { service, setNow, setSample } = baseServiceOptions(server);
  setSample(cpu(25, 1_075)); // delta busy 25 / total 100 = 25%
  const first = await service.getSnapshot();
  assert.equal(first.cpuReady, true);
  assert.equal(first.cpuCores, 8);
  assert.ok(Math.abs(first.cpuUsageRatio - 0.25) < 1e-9);
  assert.equal(first.cpuUsedCores, 2);
  assert.equal(first.cpuPercent, 25);
  assert.equal(first.totalMemMB, 65536);
  assert.equal(first.availMemMB, 40000);
  assert.equal(first.usedMemMB, 25536);
  assert.ok(Math.abs(first.memUsageRatio - 25536 / 65536) < 1e-4);
  assert.equal(first.memPercent, 39);
  assert.equal(first.containerCapped, false);
  assert.equal(first.capacityState, "open");

  // A second call 100ms later is inside the debounce window: it must reuse the cached
  // 25% sample and must not report the 100% busy spike as fresh jitter.
  setNow(1_200);
  setSample(cpu(125, 1_075));
  const cached = await service.getSnapshot();
  assert.equal(cached.cpuPercent, 25);
  assert.ok(Math.abs(cached.cpuUsageRatio - 0.25) < 1e-9);

  // After the debounce window the delta since the last measured baseline
  // (160 busy / 40 idle over the whole debounce window) is measured.
  setNow(2_500);
  setSample(cpu(185, 1_115));
  const fresh = await service.getSnapshot();
  assert.equal(fresh.cpuReady, true);
  assert.equal(fresh.cpuPercent, 80);
  assert.equal(fresh.cpuUsedCores, 6.4);
  assert.equal(fresh.capacityState, "cruise", "80% is above the interactive 70% admit threshold and below the 82% stop threshold");
  service.dispose();
});

test("R144 CPU: first call without a previous delta is explicitly cpuReady:false and never fakes 0% as ready", async () => {
  const server = await loadServer();
  const { service } = baseServiceOptions(server);
  // No cpuTimes change since the startup baseline: totalDelta === 0.
  const snapshot = await service.getSnapshot();
  assert.equal(snapshot.cpuReady, false);
  // r2 M-03: unavailable CPU metrics are null (never a fabricated ready 0% / 0.0 cores).
  assert.equal(snapshot.cpuUsageRatio, null);
  assert.equal(snapshot.cpuUsedCores, null);
  assert.equal(snapshot.cpuPercent, null);
  assert.equal(snapshot.capacityState, "unknown");
  service.dispose();
});

test("R144 Linux/cgroup v2: finite memory.max/current and cpu.max cap the container below host totals", async () => {
  const server = await loadServer();
  const files = linuxFiles({
    "/sys/fs/cgroup/memory.max": "4294967296\n",
    "/sys/fs/cgroup/memory.current": "1073741824\n",
    "/sys/fs/cgroup/cpu.max": "200000 100000\n",
  });
  const { service, setSample } = baseServiceOptions(server, { readFileText: files });
  // 12.5% of 8 host cores = 1.0 used core; with a 2-core quota that is 50% of the container.
  setSample(cpu(12.5, 1_087.5));
  const snapshot = await service.getSnapshot();
  assert.equal(snapshot.containerCapped, true);
  assert.equal(snapshot.cpuCores, 2);
  assert.equal(snapshot.cpuPercent, 50);
  assert.equal(snapshot.cpuUsedCores, 1);
  assert.equal(snapshot.totalMemMB, 4096);
  assert.equal(snapshot.usedMemMB, 1024);
  assert.equal(snapshot.availMemMB, 3072);
  assert.equal(snapshot.memPercent, 25);
  assert.equal(snapshot.memUsageRatio, 0.25);
  service.dispose();
});

test("R144 Linux/cgroup: max/unlimited/huge sentinels keep host totals and containerCapped stays false", async () => {
  const server = await loadServer();
  const files = linuxFiles({
    "/sys/fs/cgroup/memory.max": "max\n",
    "/sys/fs/cgroup/cpu.max": "max 100000\n",
    "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n",
    "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1\n",
    "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n",
  });
  const { service, setSample } = baseServiceOptions(server, { readFileText: files });
  setSample(cpu(20, 1_080));
  const snapshot = await service.getSnapshot();
  assert.equal(snapshot.containerCapped, false);
  assert.equal(snapshot.cpuCores, 8);
  assert.equal(snapshot.totalMemMB, 65536);
  assert.equal(snapshot.availMemMB, 40000);
  assert.equal(snapshot.cpuPercent, 20);
  service.dispose();
});

test("R144 Linux/cgroup v1: finite memory.limit_in_bytes/usage_in_bytes and cfs quota/period are honored", async () => {
  const server = await loadServer();
  const files = linuxFiles({
    "/sys/fs/cgroup/memory/memory.limit_in_bytes": String(2 * 1024 ** 3),
    "/sys/fs/cgroup/memory/memory.usage_in_bytes": String(512 * 1024 ** 2),
    "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "150000",
    "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000",
  });
  const { service, setSample } = baseServiceOptions(server, { readFileText: files });
  setSample(cpu(18.75, 1_081.25)); // 18.75% of 8 host cores = 1.5 busy cores / 1.5 core quota = 100%
  const snapshot = await service.getSnapshot();
  assert.equal(snapshot.containerCapped, true);
  assert.equal(snapshot.cpuCores, 1.5);
  assert.equal(snapshot.cpuPercent, 100);
  assert.equal(snapshot.cpuUsedCores, 1.5);
  assert.equal(snapshot.totalMemMB, 2048);
  assert.equal(snapshot.usedMemMB, 512);
  assert.equal(snapshot.availMemMB, 1536);
  assert.equal(snapshot.memPercent, 25);
  service.dispose();
});

test("R144 Linux fallback: unreadable meminfo/cgroup files degrade silently to OS memory without leaking paths", async () => {
  const server = await loadServer();
  const failing = async () => {
    const error = new Error("EACCES: /proc/meminfo C:\\secret\\path stderr-openai-key");
    throw error;
  };
  const { service, setSample } = baseServiceOptions(server, { readFileText: failing });
  setSample(cpu(10, 1_090));
  const snapshot = await service.getSnapshot();
  assert.equal(snapshot.totalMemMB, 32768);
  assert.equal(snapshot.availMemMB, 12288);
  assert.equal(snapshot.usedMemMB, 20480);
  assert.equal(snapshot.memPercent, 63);
  assert.equal(snapshot.containerCapped, false);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes("/proc"), false);
  assert.equal(serialized.includes("secret"), false);
  assert.equal(serialized.includes("stderr"), false);
  service.dispose();
});

test("R144 Windows: GlobalMemoryStatusEx worker output carries total+available physical memory and falls back silently", async () => {
  const server = await loadServer();
  assert.match(server.WINDOWS_HOST_MEMORY_WORKER_SCRIPT, /GlobalMemoryStatusEx/);
  assert.match(server.WINDOWS_HOST_MEMORY_WORKER_SCRIPT, /ullTotalPhys/);
  assert.match(server.WINDOWS_HOST_MEMORY_WORKER_SCRIPT, /ullAvailPhys/);
  const parsed = server.parseWindowsMemoryStatusOutput("16777216 8388608 9000000\r\n");
  assert.deepEqual(parsed, { totalKB: 16777216, availKB: 8388608 });
  assert.equal(server.parseWindowsMemoryStatusOutput("0 0 0"), null);
  assert.equal(server.parseWindowsMemoryStatusOutput("ERR"), null);

  const { service, setSample } = baseServiceOptions(server, {
    platform: "win32",
    readFileText: undefined,
    runWindowsQuery: async () => "16777216 8388608 9000000",
  });
  setSample(cpu(40, 1_060));
  const snapshot = await service.getSnapshot();
  assert.equal(snapshot.platform, "win32");
  assert.equal(snapshot.totalMemMB, 16384);
  assert.equal(snapshot.availMemMB, 8192);
  assert.equal(snapshot.usedMemMB, 8192);
  assert.equal(snapshot.memPercent, 50);
  assert.equal(snapshot.containerCapped, false);
  assert.equal(snapshot.cpuPercent, 40);
  service.dispose();

  const failed = baseServiceOptions(server, {
    platform: "win32",
    readFileText: undefined,
    runWindowsQuery: async () => { throw new Error("powershell C:\\Users\\secret\\stderr"); },
    totalmemBytes: () => 16 * 1024 ** 3,
    freememBytes: () => 4 * 1024 ** 3,
  });
  failed.setSample(cpu(40, 1_060));
  const fallback = await failed.service.getSnapshot();
  assert.equal(fallback.totalMemMB, 16384);
  assert.equal(fallback.availMemMB, 4096);
  assert.equal(fallback.memPercent, 75);
  assert.equal(JSON.stringify(fallback).includes("secret"), false);
  failed.service.dispose();
});

test("R144 scheduling label: paused/controller/hysteresis labels are read-only and desensitized", async () => {
  const server = await loadServer();
  let hint = { paused: true, role: "interactive", controller: false };
  const { service, setSample, setNow } = baseServiceOptions(server, { getScheduling: () => hint });
  setSample(cpu(20, 1_080));
  assert.equal((await service.getSnapshot()).capacityState, "paused");
  hint = { paused: false, role: "worker", controller: true };
  setNow(2_200);
  assert.equal((await service.getSnapshot()).capacityState, "controller");
  hint = { paused: false, role: "interactive", controller: false };
  assert.equal((await service.getSnapshot()).capacityState, "open");
  hint = { paused: false, role: "worker", controller: false };
  setNow(3_300);
  setSample(cpu(70, 1_130)); // next delta: 50 busy / 100 = 50%
  const workerBusy = await service.getSnapshot();
  assert.equal(workerBusy.capacityState, "open", "worker role admits below 80%");
  hint = { paused: false, role: "interactive", controller: false };
  assert.equal((await service.getSnapshot()).capacityState, "open", "interactive role admits below 70%");
  setNow(4_400);
  setSample(cpu(145, 1_155)); // next delta: 75 busy / 100 = 75%
  hint = { paused: false, role: "worker", controller: false };
  assert.equal((await service.getSnapshot()).capacityState, "open", "75% still below the worker 80% admit threshold");
  hint = { paused: false, role: "interactive", controller: false };
  assert.equal((await service.getSnapshot()).capacityState, "cruise", "75% is inside the interactive 70%..82% cruise band");
  setNow(5_500);
  setSample(cpu(230, 1_170)); // next delta: 85 busy / 100 = 85%
  hint = { paused: false, role: "worker", controller: false };
  assert.equal((await service.getSnapshot()).capacityState, "cruise", "85% is inside the worker 80%..90% cruise band");
  hint = { paused: false, role: "interactive", controller: false };
  assert.equal((await service.getSnapshot()).capacityState, "full", "85% reaches the interactive 82% stop threshold");
  hint = null;
  assert.equal((await service.getSnapshot()).capacityState, "unknown");
  service.dispose();
});

test("R144 server RPC: handler is registered regardless of settings enabled state and returns valid snapshot", async () => {
  let serverModule;
  try {
    serverModule = await import("../index.server.ts");
  } catch (error) {
    assert.fail(`index.server.ts import failed: ${error?.message ?? error}`);
  }
  const contribute = serverModule.default;
  const handled = [];
  const settingsListeners = [];
  const settingsState = { status: "ready", revision: "1", values: { enabled: false } };
  const settings = {
    read: async () => settingsState,
    subscribe: (listener) => { settingsListeners.push(listener); return () => {}; },
  };
  const server = {
    registerSettings: () => settings,
    addHook: () => () => {},
    handle: (contract, handler) => { handled.push({ contract, handler }); },
  };
  const cleanup = contribute(server);
  try {
    assert.equal(typeof cleanup, "function");
    const entry = handled.find((item) => item.contract.name === "cross-host-orchestrator.get-host-resources");
    assert.ok(entry, "getHostResources RPC must always be handled, even when enabled=false");
    const paseo = { hosts: { list: async () => ({ self: { serverId: "srv-self", label: "本机" }, hosts: [] }) } };
    const snapshot = await entry.handler({}, { paseo });
    const shared = await loadShared();
    assert.equal(shared.hostResourcesSnapshotSchema.safeParse(snapshot).success, true);
    assert.equal(snapshot.serverId, "srv-self");
    assert.equal(snapshot.hostname, (await import("node:os")).default.hostname());
    assert.equal(snapshot.platform, process.platform);
    assert.ok(snapshot.totalMemMB > 0);
    assert.equal(typeof snapshot.sampledAt, "number");
  } finally {
    await cleanup();
  }
});

test("R144 Windows smoke: real persistent GlobalMemoryStatusEx worker warms once and answers the second query in-process", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only native resource worker smoke");
    return;
  }
  const server = await loadServer();
  try {
    const first = await server.runWindowsHostMemoryQuery({ timeoutMs: 1_500 });
    const parsed = server.parseWindowsMemoryStatusOutput(first);
    assert.ok(parsed && parsed.totalKB > 0 && parsed.availKB > 0, `real worker must return positive total/available physical memory, got ${first}`);
    assert.ok(parsed.availKB <= parsed.totalKB, "available physical memory cannot exceed total physical memory");
    const warmStart = performance.now();
    const second = await server.runWindowsHostMemoryQuery({ timeoutMs: 1_500 });
    const warmMs = performance.now() - warmStart;
    const parsedSecond = server.parseWindowsMemoryStatusOutput(second);
    assert.ok(parsedSecond && parsedSecond.totalKB > 0);
    assert.ok(warmMs < 500, `warm worker query must be sub-second in-process, took ${warmMs.toFixed(1)}ms`);
  } finally {
    server.disposeWindowsHostResourcesWorker();
  }
});
