import assert from "node:assert/strict";
import { test } from "node:test";
import { hostResourcesSnapshotSchema } from "../shared/host-resources.ts";
import { createHostResourcesService } from "../server/host-resources.ts";
import {
  getHostResourcesPoolEntries,
  pollHostResources,
  registerHostResourcesExecutor,
} from "../client/host-resources-pool.ts";
import { HostResourcesController } from "../client/host-resources-store.ts";
import { createServerIdResolver } from "../client/server-id-resolver.ts";

/**
 * R144 r2 review fixes — red-first regression suite for M-02/M-03/M-05/M-06 and suggestion 1
 * (real Linux cgroup CPU accounting). Tests target the public modules directly under Node 24.
 */

const flush = async (rounds = 5) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 800, label = "condition") {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await delay(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function cpuTimes(busy, idle) {
  return [{ times: { user: busy, nice: 0, sys: 0, irq: 0, idle } }];
}

function snapshot(serverId, overrides = {}) {
  return {
    serverId,
    hostname: `${serverId}-host`,
    platform: "win32",
    cpuCores: 8,
    cpuUsageRatio: 0.32,
    cpuUsedCores: 2.6,
    cpuPercent: 32,
    cpuReady: true,
    totalMemMB: 32768,
    availMemMB: 15401,
    usedMemMB: 17367,
    memUsageRatio: 17367 / 32768,
    memPercent: 53,
    containerCapped: false,
    capacityState: "open",
    sampledAt: 1_000,
    ...overrides,
  };
}

function linuxFiles(overrides = {}) {
  const defaultMeminfo = "MemTotal:       67108864 kB\nMemAvailable:   40960000 kB\n";
  return async (path) => {
    if (Object.prototype.hasOwnProperty.call(overrides, path)) {
      const value = overrides[path];
      if (value instanceof Error) throw value;
      return value;
    }
    if (path === "/proc/meminfo") return defaultMeminfo;
    const error = new Error("ENOENT");
    error.code = "ENOENT";
    throw error;
  };
}

test("R144-r2 M-03: strict schema and Linux sampler represent unavailable CPU as null metrics (cpuReady:false), never a fabricated 0% ready sample", async () => {
  const unavailable = snapshot("srv-sampling", {
    cpuReady: false,
    cpuUsageRatio: null,
    cpuUsedCores: null,
    cpuPercent: null,
  });
  assert.equal(hostResourcesSnapshotSchema.safeParse(unavailable).success, true, "schema must accept null CPU metrics when cpuReady is false");

  const service = createHostResourcesService({
    serverId: "srv-sampling",
    hostname: "sampling-node",
    platform: "linux",
    cpuCount: 8,
    cpuTimes: () => cpuTimes(10, 1_000), // unchanged since startup baseline: no delta yet
    now: () => 1_100,
    readFileText: linuxFiles(),
    totalmemBytes: () => 16 * 1024 ** 3,
    freememBytes: () => 6 * 1024 ** 3,
    getScheduling: () => ({ paused: false, role: "interactive", controller: false }),
  });
  const sampled = await service.getSnapshot();
  assert.equal(sampled.cpuReady, false);
  assert.equal(sampled.cpuUsageRatio, null);
  assert.equal(sampled.cpuUsedCores, null);
  assert.equal(sampled.cpuPercent, null);
  assert.equal(sampled.capacityState, "unknown");
  assert.equal(hostResourcesSnapshotSchema.safeParse(sampled).success, true);
  assert.equal(sampled.totalMemMB, 65536);
  assert.equal(sampled.memPercent, 39, "memory metrics remain valid while CPU is still sampling");
  service.dispose();
});

test("R144-r2 suggest-1: Linux cgroup v2 cpu.stat usage_usec delta / (quotaCores * Δt) is the real container CPU ratio, even when the host is 100% busy; idle container reads 0%", async () => {
  let now = 1_000;
  let hostSample = cpuTimes(0, 1_000);
  const files = {
    "/sys/fs/cgroup/cpu.max": "200000 100000\n",
    "/sys/fs/cgroup/cpu.stat": "usage_usec 1000000\nuser_usec 800000\nsystem_usec 200000\n",
  };
  const service = createHostResourcesService({
    serverId: "srv-cgroup-v2",
    hostname: "cage-node",
    platform: "linux",
    cpuCount: 8,
    cpuTimes: () => hostSample,
    now: () => now,
    readFileText: linuxFiles(files),
    totalmemBytes: () => 32 * 1024 ** 3,
    freememBytes: () => 12 * 1024 ** 3,
    getScheduling: () => ({ paused: false, role: "interactive", controller: false }),
  });

  // First readable cgroup sample establishes the container baseline; it is NOT yet a real
  // ratio, so the honest answer is cpuReady:false/null (host ticks advanced 100% but must not be used).
  hostSample = cpuTimes(100, 1_000);
  now = 1_000;
  const baseline = await service.getSnapshot();
  assert.equal(baseline.cpuReady, false);
  assert.equal(baseline.cpuPercent, null);
  assert.equal(baseline.cpuUsedCores, null);
  assert.equal(baseline.containerCapped, true);
  assert.equal(baseline.cpuCores, 2);

  // t+1000ms: usage_usec grew by 500,000 usec = 0.5 core-second. Quota = 2 cores * 1s = 2 core-seconds -> 25%.
  // Host continues to report 100% busy (2 host samples later), yet container ratio must stay 25%.
  hostSample = cpuTimes(200, 1_000);
  now = 2_000;
  files["/sys/fs/cgroup/cpu.stat"] = "usage_usec 1500000\nuser_usec 1200000\nsystem_usec 300000\n";
  const busyContainer = await service.getSnapshot();
  assert.equal(busyContainer.cpuReady, true);
  assert.ok(Math.abs(busyContainer.cpuUsageRatio - 0.25) < 1e-9, `expected 25% container CPU, got ${busyContainer.cpuUsageRatio}`);
  assert.equal(busyContainer.cpuPercent, 25);
  assert.equal(busyContainer.cpuUsedCores, 0.5);

  // t+2000ms: host is still 100% busy, but the container consumed zero extra CPU -> true 0% (ready).
  hostSample = cpuTimes(300, 1_000);
  now = 3_000;
  const idleContainer = await service.getSnapshot();
  assert.equal(idleContainer.cpuReady, true);
  assert.equal(idleContainer.cpuUsageRatio, 0);
  assert.equal(idleContainer.cpuPercent, 0);
  assert.equal(idleContainer.cpuUsedCores, 0);
  service.dispose();
});

async function assertCgroupV1Cpu(usagePath) {
  let now = 1_000;
  let hostSample = cpuTimes(0, 1_000);
  const files = {
    "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "150000\n",
    "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n",
    [usagePath]: "1000000000\n",
  };
  const service = createHostResourcesService({
    serverId: "srv-cgroup-v1",
    hostname: "cage-v1",
    platform: "linux",
    cpuCount: 8,
    cpuTimes: () => hostSample,
    now: () => now,
    readFileText: linuxFiles(files),
    totalmemBytes: () => 32 * 1024 ** 3,
    freememBytes: () => 12 * 1024 ** 3,
    getScheduling: () => ({ paused: false, role: "interactive", controller: false }),
  });
  hostSample = cpuTimes(100, 1_000);
  now = 1_000;
  const baseline = await service.getSnapshot();
  assert.equal(baseline.cpuReady, false);
  assert.equal(baseline.cpuPercent, null);
  assert.equal(baseline.cpuCores, 1.5);
  assert.equal(baseline.containerCapped, true);

  // +750,000,000 ns = 0.75 core-second over 1s; quota 1.5 cores -> 50%.
  hostSample = cpuTimes(200, 1_000);
  now = 2_000;
  files[usagePath] = "1750000000\n";
  const sampled = await service.getSnapshot();
  assert.equal(sampled.cpuReady, true);
  assert.ok(Math.abs(sampled.cpuUsageRatio - 0.5) < 1e-9, `expected 50%, got ${sampled.cpuUsageRatio}`);
  assert.equal(sampled.cpuPercent, 50);
  assert.equal(sampled.cpuUsedCores, 0.8);
  service.dispose();
}

test("R144-r2 suggest-1: Linux cgroup v1 /sys/fs/cgroup/cpuacct/cpuacct.usage ns delta / (cfs quota cores * Δt) drives container CPU", async () => {
  await assertCgroupV1Cpu("/sys/fs/cgroup/cpuacct/cpuacct.usage");
});

test("R144-r2 suggest-1: Linux cgroup v1 /sys/fs/cgroup/cpu,cpuacct/cpuacct.usage ns delta / (cfs quota cores * Δt) drives container CPU", async () => {
  await assertCgroupV1Cpu("/sys/fs/cgroup/cpu,cpuacct/cpuacct.usage");
});

test("R144-r2 M-05: duplicate serverId registrations prefer the newest executor (LIFO), and unregistering the old instance never removes the new one", async () => {
  const root = {};
  const oldInvoke = async () => snapshot("srv-dup", { cpuPercent: 11, cpuUsageRatio: 0.11, cpuUsedCores: 0.9 });
  const newInvoke = async () => snapshot("srv-dup", { cpuPercent: 42, cpuUsageRatio: 0.42, cpuUsedCores: 3.4 });
  const oldRegistration = registerHostResourcesExecutor(oldInvoke, root);
  oldRegistration.setServerId("srv-dup");
  const newRegistration = registerHostResourcesExecutor(newInvoke, root);
  newRegistration.setServerId("srv-dup");

  let entries = getHostResourcesPoolEntries(root);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].invoke, newInvoke, "pool snapshot order is newest registration first (LIFO)");
  assert.equal(entries[1].invoke, oldInvoke);

  const hosts = [{ serverId: "srv-dup", label: "dup", status: "online" }];
  const viaPoll = await pollHostResources({ hosts, root, timeoutMs: 100 });
  assert.equal(viaPoll[0].status, "ready");
  assert.equal(viaPoll[0].snapshot.cpuPercent, 42, "new healthy executor must not be shadowed by the older stale entry");
  assert.equal(viaPoll[0].snapshot.cpuUsedCores, 3.4);

  // Old instance cleanup is by instance id: the newer healthy entry stays registered and serving.
  oldRegistration.unregister();
  entries = getHostResourcesPoolEntries(root);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].invoke, newInvoke);
  const afterOldCleanup = await pollHostResources({ hosts, root, timeoutMs: 100 });
  assert.equal(afterOldCleanup[0].status, "ready");
  assert.equal(afterOldCleanup[0].snapshot.cpuPercent, 42);

  // Newer unregister only removes the newer instance (the already-cleaned old instance is gone).
  newRegistration.unregister();
  entries = getHostResourcesPoolEntries(root);
  assert.equal(entries.length, 0);

  // Reverse cleanup order: unregistering the newest instance leaves the older instance intact.
  const root2 = {};
  const oldRegistration2 = registerHostResourcesExecutor(oldInvoke, root2);
  oldRegistration2.setServerId("srv-dup-2");
  const newRegistration2 = registerHostResourcesExecutor(newInvoke, root2);
  newRegistration2.setServerId("srv-dup-2");
  newRegistration2.unregister();
  const remaining = getHostResourcesPoolEntries(root2);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].invoke, oldInvoke);
  oldRegistration2.unregister();
  assert.equal(getHostResourcesPoolEntries(root2).length, 0);
});

test("R144-r2 M-06: serverId resolver keeps bounded capped retries past the initial short schedule and finally binds when the directory recovers", async () => {
  const delays = [];
  let attempts = 0;
  let resolved = null;
  const resolver = createServerIdResolver({
    retryDelaysMs: [10, 20, 30],
    maxRetryDelayMs: 40,
    fetchSelfServerId: async () => {
      attempts += 1;
      return attempts >= 7 ? "srv-recovered" : null;
    },
    onResolved: (id) => { resolved = id; },
    sleep: async (ms) => { delays.push(ms); },
  });
  resolver.start();
  await waitFor(() => resolved !== null, 500, "resolver recovery after initial retry schedule");
  assert.equal(resolved, "srv-recovered");
  assert.equal(attempts, 7, "resolver must continue past the initial four attempts instead of stopping permanently");
  assert.deepEqual(delays, [10, 20, 30, 40, 40, 40], "backoff stays bounded and capped at maxRetryDelayMs");
  resolver.cancel();
});

test("R144-r2 M-06: refresh() wakes a sleeping retry immediately on host-directory recovery (bounded, no storm)", async () => {
  let attempts = 0;
  let resolved = null;
  const resolver = createServerIdResolver({
    retryDelaysMs: [5_000],
    maxRetryDelayMs: 5_000,
    fetchSelfServerId: async () => {
      attempts += 1;
      return attempts >= 2 ? "srv-awake" : null;
    },
    onResolved: (id) => { resolved = id; },
    sleep: (ms, signal) => new Promise((resolve) => {
      if (signal?.aborted) { resolve(); return; }
      const onAbort = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
  });
  resolver.start();
  await flush();
  assert.equal(attempts, 1, "first attempt failed and is now sleeping on the 5s backoff");
  assert.equal(resolved, null);
  resolver.refresh();
  await waitFor(() => resolved !== null, 300, "refresh wakes sleeping retry");
  assert.equal(resolved, "srv-awake");
  assert.equal(attempts, 2);
  resolver.cancel();
});

test("R144-r2 M-06: once the resolver binds a previously unbound executor, an online host that was 未就绪 is sampled immediately and becomes ready without waiting for the polling interval", async () => {
  const root = {};
  let invocations = 0;
  const registration = registerHostResourcesExecutor(async () => {
    invocations += 1;
    return snapshot("srv-late-bound", { cpuPercent: 47, cpuUsageRatio: 0.47, cpuUsedCores: 3.8 });
  }, root);
  // Skip the initial sync poll's wait for the resolver by starting with no bound executor.
  const controller = new HostResourcesController({
    root,
    timeoutMs: 200,
    setIntervalFn: () => 1, // interval never fires in this test
    clearIntervalFn: () => {},
    directoryDebounceMs: 10,
    maxDirectoryDebounceMs: 30,
  });
  controller.setHosts([{ serverId: "srv-late-bound", label: "迟到绑定主机", status: "online" }]);
  const token = Symbol("consumer");
  controller.attachConsumer(token);
  controller.setConsumerForeground(token, true);
  await waitFor(() => controller.getState().hosts[0]?.status === "unavailable", 300, "unbound host polled as unavailable");
  assert.equal(invocations, 0, "unbound executor is not invoked yet");
  assert.equal(controller.getState().onlineCount, 0);

  registration.setServerId("srv-late-bound");
  await waitFor(() => controller.getState().hosts[0]?.status === "ready" && controller.getState().onlineCount === 1, 500, "binding recovery triggers immediate incremental sample");
  assert.equal(invocations, 1);
  assert.equal(controller.getState().hosts[0].snapshot.cpuPercent, 47);
  controller.detachConsumer(token);
  controller.dispose();
  assert.equal(getHostResourcesPoolEntries(root)[0].invoke instanceof Function, true);
});

test("R144-r2 M-02: a late response from a host that has since gone offline is discarded — it stays offline and is never counted online", async () => {
  const root = {};
  let release = null;
  let invoked = false;
  registerHostResourcesExecutor(async () => {
    invoked = true;
    return await new Promise((resolve) => { release = () => resolve(snapshot("srv-a", { cpuPercent: 33, cpuUsageRatio: 0.33, cpuUsedCores: 2.7 })); });
  }, root).setServerId("srv-a");
  const controller = new HostResourcesController({
    root,
    timeoutMs: 500,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  controller.setHosts([{ serverId: "srv-a", label: "A", status: "online" }]);
  const token = Symbol("consumer");
  controller.attachConsumer(token);
  controller.setConsumerForeground(token, true);
  await waitFor(() => invoked, 300, "initial slow RPC started");
  assert.equal(controller.getState().hosts[0].status, "pending");

  controller.setHosts([{ serverId: "srv-a", label: "A", status: "offline" }]);
  assert.equal(controller.getState().hosts[0].status, "offline");
  assert.equal(controller.getState().onlineCount, 0);

  release();
  await delay(20);
  const state = controller.getState();
  assert.equal(state.hosts[0].status, "offline", "late old RPC response must not overwrite offline directory status");
  assert.equal(state.hosts[0].snapshot, undefined);
  assert.equal(state.onlineCount, 0);
  assert.equal(state.peakCpuPercent, null);
  assert.equal(state.peakMemPercent, null);
  controller.detachConsumer(token);
  controller.dispose();
});

test("R144-r2 M-02: a host coming online while another poll is in flight gets a bounded-debounced incremental sample immediately after it settles (no 10–30s wait)", async () => {
  const root = {};
  let releaseA = null;
  let invocationsA = 0;
  let invocationsB = 0;
  registerHostResourcesExecutor(async () => {
    invocationsA += 1;
    return await new Promise((resolve) => { releaseA = () => resolve(snapshot("srv-a", { cpuPercent: 20, cpuUsageRatio: 0.2, cpuUsedCores: 1.6 })); });
  }, root).setServerId("srv-a");
  registerHostResourcesExecutor(async () => {
    invocationsB += 1;
    return snapshot("srv-b", { cpuPercent: 55, cpuUsageRatio: 0.55, cpuUsedCores: 4.4 });
  }, root).setServerId("srv-b");
  const controller = new HostResourcesController({
    root,
    timeoutMs: 500,
    setIntervalFn: () => 1, // polling interval never ticks in this test
    clearIntervalFn: () => {},
    directoryDebounceMs: 15,
    maxDirectoryDebounceMs: 45,
  });
  controller.setHosts([{ serverId: "srv-a", label: "A", status: "online" }]);
  const token = Symbol("consumer");
  controller.attachConsumer(token);
  controller.setConsumerForeground(token, true);
  await waitFor(() => invocationsA === 1, 300, "initial poll for A in flight");
  assert.equal(invocationsB, 0);

  controller.setHosts([
    { serverId: "srv-a", label: "A", status: "online" },
    { serverId: "srv-b", label: "B", status: "online" },
  ]);
  // Bounded debounce: no synchronous/overlapping RPC while A's request is still pending.
  await delay(30);
  assert.equal(invocationsB, 0, "incremental sample waits for the in-flight poll and debounce window instead of overlapping");
  releaseA();
  await waitFor(() => invocationsB === 1 && controller.getState().hosts.find((h) => h.serverId === "srv-b")?.status === "ready", 500, "immediate incremental poll for newly online B");
  const state = controller.getState();
  assert.equal(state.onlineCount, 2);
  assert.equal(state.hosts.find((h) => h.serverId === "srv-b").snapshot.cpuPercent, 55);
  controller.detachConsumer(token);
  controller.dispose();
});

test("R144-r2 M-02: an offline→online generation bump discards a pre-offline late response and samples the new generation instead", async () => {
  const root = {};
  const releases = [];
  let calls = 0;
  registerHostResourcesExecutor(async () => {
    calls += 1;
    const value = calls === 1 ? 11 : 77;
    return await new Promise((resolve) => {
      releases.push(() => resolve(snapshot("srv-reonline", { cpuPercent: value, cpuUsageRatio: value / 100, cpuUsedCores: Math.round(value * 0.08 * 10) / 10 })));
    });
  }, root).setServerId("srv-reonline");
  const controller = new HostResourcesController({
    root,
    timeoutMs: 800,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    directoryDebounceMs: 10,
    maxDirectoryDebounceMs: 30,
  });
  controller.setHosts([{ serverId: "srv-reonline", label: "重连主机", status: "online" }]);
  const token = Symbol("consumer");
  controller.attachConsumer(token);
  controller.setConsumerForeground(token, true);
  await waitFor(() => releases.length === 1, 300, "first online generation request started");
  controller.setHosts([{ serverId: "srv-reonline", label: "重连主机", status: "offline" }]);
  controller.setHosts([{ serverId: "srv-reonline", label: "重连主机", status: "online" }]);
  assert.equal(controller.getState().hosts[0].status, "pending");
  await delay(25); // bounded debounce fires while the pre-offline request is still in flight
  releases[0](); // stale response from the previous online generation arrives late
  await waitFor(() => releases.length === 2 && calls === 2, 400, "new generation sampled after stale response is ignored");
  assert.equal(controller.getState().hosts[0].status, "pending", "stale pre-offline response must not become ready in the new online generation");
  assert.equal(controller.getState().hosts[0].snapshot, undefined);
  releases[1]();
  await waitFor(() => controller.getState().hosts[0].status === "ready", 300, "new generation response becomes ready");
  assert.equal(controller.getState().hosts[0].snapshot.cpuPercent, 77);
  assert.equal(controller.getState().onlineCount, 1);
  controller.detachConsumer(token);
  controller.dispose();
});

test("R144-r2 M-02: burst directory changes are debounced into one bounded incremental refresh (anti-storm) and all new hosts are sampled together", async () => {
  const root = {};
  let invocations = 0;
  const seen = [];
  for (const id of ["srv-a", "srv-b", "srv-c", "srv-d"]) {
    registerHostResourcesExecutor(async () => {
      invocations += 1;
      seen.push(id);
      return snapshot(id, { cpuPercent: 30, cpuUsageRatio: 0.3, cpuUsedCores: 2.4 });
    }, root).setServerId(id);
  }
  const controller = new HostResourcesController({
    root,
    timeoutMs: 300,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    directoryDebounceMs: 25,
    maxDirectoryDebounceMs: 80,
  });
  controller.setHosts([{ serverId: "srv-a", label: "A", status: "online" }]);
  const token = Symbol("consumer");
  controller.attachConsumer(token);
  controller.setConsumerForeground(token, true);
  await waitFor(() => controller.getState().hosts.find((h) => h.serverId === "srv-a")?.status === "ready", 300, "initial A ready");
  const before = invocations;
  assert.equal(before, 1);

  // Burst of directory updates within the debounce window.
  controller.setHosts([
    { serverId: "srv-a", label: "A", status: "online" },
    { serverId: "srv-b", label: "B", status: "online" },
  ]);
  controller.setHosts([
    { serverId: "srv-a", label: "A", status: "online" },
    { serverId: "srv-b", label: "B", status: "online" },
    { serverId: "srv-c", label: "C", status: "online" },
  ]);
  controller.setHosts([
    { serverId: "srv-a", label: "A", status: "online" },
    { serverId: "srv-b", label: "B", status: "online" },
    { serverId: "srv-c", label: "C", status: "online" },
    { serverId: "srv-d", label: "D", status: "online" },
  ]);
  await delay(8);
  assert.equal(invocations, before, "no immediate RPC explosion on every directory event; debounce window is respected");
  await waitFor(() => controller.getState().onlineCount === 4, 500, "debounced incremental refresh samples all newly online hosts");
  assert.equal(invocations - before, 3, "one incremental refresh invokes exactly the three newly online executors (A was already healthy)");
  assert.deepEqual([...new Set(seen.slice(1))].sort(), ["srv-b", "srv-c", "srv-d"]);
  controller.detachConsumer(token);
  controller.dispose();
});

test("R144-r2 M-03: controller computes CPU and memory peaks independently — cpuReady:false keeps valid memory peak and hides fake CPU peak", async () => {
  const root = {};
  registerHostResourcesExecutor(async () => snapshot("srv-sampling", {
    cpuReady: false,
    cpuUsageRatio: null,
    cpuUsedCores: null,
    cpuPercent: null,
    totalMemMB: 16384,
    usedMemMB: 14418,
    availMemMB: 1966,
    memUsageRatio: 14418 / 16384,
    memPercent: 88,
  }), root).setServerId("srv-sampling");
  registerHostResourcesExecutor(async () => snapshot("srv-cpu", {
    cpuPercent: 72,
    cpuUsageRatio: 0.72,
    cpuUsedCores: 5.8,
    memPercent: 40,
    memUsageRatio: 0.4,
    usedMemMB: 13107,
    availMemMB: 19661,
  }), root).setServerId("srv-cpu");
  const controller = new HostResourcesController({ root, timeoutMs: 300, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  controller.setHosts([
    { serverId: "srv-sampling", label: "sampling", status: "online" },
    { serverId: "srv-cpu", label: "cpu", status: "online" },
  ]);
  const token = Symbol("consumer");
  controller.attachConsumer(token);
  controller.setConsumerForeground(token, true);
  await waitFor(() => controller.getState().onlineCount === 2, 300, "both hosts sampled");
  const state = controller.getState();
  assert.equal(state.hosts[0].status, "ready");
  assert.equal(state.hosts[0].snapshot.cpuReady, false);
  assert.equal(state.peakCpuPercent, 72, "CPU peak comes only from CPU-ready hosts");
  assert.equal(state.peakMemPercent, 88, "memory peak stays independently valid even on a CPU-sampling host");
  controller.detachConsumer(token);
  controller.dispose();

  // No CPU-ready host at all: CPU peak is null, memory peak remains available.
  const root2 = {};
  registerHostResourcesExecutor(async () => snapshot("srv-only-mem", {
    cpuReady: false, cpuUsageRatio: null, cpuUsedCores: null, cpuPercent: null,
    totalMemMB: 16384, usedMemMB: 14418, availMemMB: 1966, memUsageRatio: 14418 / 16384, memPercent: 88,
  }), root2).setServerId("srv-only-mem");
  const c2 = new HostResourcesController({ root: root2, timeoutMs: 300, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  c2.setHosts([{ serverId: "srv-only-mem", label: "only-mem", status: "online" }]);
  const token2 = Symbol("consumer2");
  c2.attachConsumer(token2);
  c2.setConsumerForeground(token2, true);
  await waitFor(() => c2.getState().onlineCount === 1, 300, "memory-only host sampled");
  assert.equal(c2.getState().peakCpuPercent, null);
  assert.equal(c2.getState().peakMemPercent, 88);
  c2.detachConsumer(token2);
  c2.dispose();
});
