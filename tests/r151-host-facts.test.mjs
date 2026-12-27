import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * R151 layer 1 — single pure in-memory physical fact source.
 *
 * The same CPU tick ring feeds both the short-window cpuPercent (UI bars) and the 60s sliding
 * average cpuAvg60s (scheduler admission). Local running / dsh-managed counts are read from the
 * public in-memory agents list only; there is no disk write and no workspace metadata access.
 * get-host-resources stays backward compatible through additive optional fields.
 */

const loadShared = () => import("../shared/host-resources.ts");
const loadServer = () => import("../server/host-resources.ts");

function cpu(busy, idle) {
  return [{ times: { user: busy, nice: 0, sys: 0, irq: 0, idle } }];
}

function linuxFiles() {
  const files = {
    "/proc/meminfo": "MemTotal:       67108864 kB\nMemFree:        10000000 kB\nMemAvailable:   40960000 kB\n",
  };
  return async (path) => {
    if (Object.prototype.hasOwnProperty.call(files, path)) return files[path];
    const error = new Error("ENOENT");
    error.code = "ENOENT";
    throw error;
  };
}

function baseOptions(server, overrides = {}) {
  let now = 1_000;
  let sample = cpu(0, 1_000);
  const service = server.createHostResourcesService({
    serverId: "srv-facts",
    hostname: "facts-node",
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

test("R151 facts schema: additive optional fields keep old get-host-resources snapshots valid and strict", async () => {
  const shared = await loadShared();
  const legacy = {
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
  assert.equal(shared.hostResourcesSnapshotSchema.safeParse(legacy).success, true, "old snapshot remains valid");
  const extended = { ...legacy, cpuAvg60s: 0.28, runningCount: 3, dshRunningCount: 1 };
  const parsed = shared.hostResourcesSnapshotSchema.parse(extended);
  assert.equal(parsed.cpuAvg60s, 0.28);
  assert.equal(parsed.runningCount, 3);
  assert.equal(parsed.dshRunningCount, 1);
  for (const [field, value] of [
    ["cpuAvg60s", 1.2],
    ["cpuAvg60s", -0.1],
    ["runningCount", -1],
    ["runningCount", 1.5],
    ["dshRunningCount", -1],
    ["dshRunningCount", "1"],
  ]) {
    assert.equal(shared.hostResourcesSnapshotSchema.safeParse({ ...extended, [field]: value }).success, false, `${field}=${value} must reject`);
  }
  assert.equal(shared.hostResourcesSnapshotSchema.safeParse({ ...extended, extra: "path" }).success, false, "strict unknown fields still reject");
  assert.equal(shared.getHostResourcesRpc.name, "cross-host-orchestrator.get-host-resources");
});

test("R151 facts CPU: one ticks ring outputs short-window cpuPercent and 60s sliding cpuAvg60s; debounce applies to both", async () => {
  const server = await loadServer();
  const h = baseOptions(server);
  // t=1000: delta busy 100 / total 400 = 25%.
  h.setSample(cpu(100, 1_300));
  const first = await h.service.getSnapshot();
  assert.equal(first.cpuReady, true);
  assert.equal(first.cpuPercent, 25);
  assert.ok(typeof first.cpuAvg60s === "number", "cpuAvg60s is a real ratio when ready");
  assert.ok(Math.abs(first.cpuAvg60s - 0.25) < 0.002, `first window avg=${first.cpuAvg60s}`);

  // t=1100 inside the debounce window: a 100% busy spike must not move either output.
  h.setNow(1_100);
  h.setSample(cpu(500, 1_300));
  const debounced = await h.service.getSnapshot();
  assert.equal(debounced.cpuPercent, 25);
  assert.ok(Math.abs(debounced.cpuAvg60s - 0.25) < 0.002, "debounced sample never enters the ring");

  // t=2000: since the last accepted baseline (100 busy / 1300 idle): Δbusy 200 Δidle 200 = 50%.
  h.setNow(2_000);
  h.setSample(cpu(300, 1_500));
  const second = await h.service.getSnapshot();
  assert.equal(second.cpuPercent, 50);
  // R188: samples are weighted by real elapsed time. First sample at creation ms uses the
  // degenerate zero-elapsed fallback weight (400 ticks); second covers 1000ms.
  assert.ok(Math.abs(second.cpuAvg60s - (0.25 * 400 + 0.5 * 1000) / 1400) < 0.003, `two-window avg=${second.cpuAvg60s}`);

  // t=3000: Δbusy 400 Δidle 100 = 80% short spike; the sliding average stays far below it.
  h.setNow(3_000);
  h.setSample(cpu(700, 1_600));
  const third = await h.service.getSnapshot();
  assert.equal(third.cpuPercent, 80);
  assert.ok(Math.abs(third.cpuAvg60s - (0.25 * 400 + 0.5 * 1000 + 0.8 * 1000) / 2400) < 0.003, `smoothed avg=${third.cpuAvg60s}`);
  assert.ok(third.cpuAvg60s < third.cpuPercent / 100, "60s average smooths the single short spike");

  // R188: continue at a realistic 5s cadence (a 67s jump alone is now a sleep/gap discontinuity).
  // By t=68s all elevated windows from t<=3s fell out of the 60s ring; genuine idle samples yield 0%.
  for (let step = 1; step <= 13; step += 1) {
    h.setNow(3_000 + step * 5_000);
    h.setSample(cpu(700, 1_600 + step * 5_000));
    await h.service.getSnapshot();
  }
  const idle = await h.service.getSnapshot();
  assert.equal(idle.cpuPercent, 0);
  assert.equal(idle.cpuAvg60s, 0);
  assert.equal(idle.cpuReady, true, "a genuine ready 0% is still real data");
  h.service.dispose();
});

test("R151 facts CPU cgroup: container accounting feeds the same ring and avg, warmup is honest null", async () => {
  const server = await loadServer();
  let now = 1_000;
  const files = {
    "/sys/fs/cgroup/cpu.max": "200000 100000\n",
    "/sys/fs/cgroup/cpu.stat": "usage_usec 1000000\n",
  };
  const service = server.createHostResourcesService({
    serverId: "srv-cage",
    hostname: "cage-node",
    platform: "linux",
    cpuCount: 8,
    cpuTimes: () => cpu(0, 1_000),
    now: () => now,
    readFileText: async (path) => {
      if (Object.prototype.hasOwnProperty.call(files, path)) return files[path];
      const error = new Error("ENOENT");
      error.code = "ENOENT";
      throw error;
    },
    getScheduling: () => ({ paused: false, role: "interactive", controller: false }),
  });
  const baseline = await service.getSnapshot();
  assert.equal(baseline.cpuReady, false);
  assert.equal(baseline.cpuAvg60s, null, "no fabricated average while the first baseline is being sampled");

  now = 2_000;
  files["/sys/fs/cgroup/cpu.stat"] = "usage_usec 1500000\n"; // 0.5 core-second / 2 quota = 25%
  const busy = await service.getSnapshot();
  assert.equal(busy.cpuPercent, 25);
  assert.ok(Math.abs(busy.cpuAvg60s - 0.25) < 0.003);

  now = 3_000;
  files["/sys/fs/cgroup/cpu.stat"] = "usage_usec 1500000\n"; // zero extra usage = ready 0%
  const idle = await service.getSnapshot();
  assert.equal(idle.cpuPercent, 0);
  assert.ok(Math.abs(idle.cpuAvg60s - 0.125) < 0.003, `weighted avg=${idle.cpuAvg60s}`);
  service.dispose();
});

test("R151 facts counts: local runningCount and dshRunningCount come from the in-memory agents list only (zero metadata writes)", async () => {
  const server = await loadServer();
  let listCalls = 0;
  const entries = [
    { agent: { id: "a", status: "running", provider: "dsh-managed" } },
    { agent: { id: "b", status: "initializing", provider: "dsh-managed/[\"tokenplan\",\"deepseek-v4.1\"]" } },
    { agent: { id: "c", status: "running", provider: "claude" } },
    { agent: { id: "d", status: "idle", provider: "dsh-managed" } },
    { agent: { id: "e", status: "closed", provider: "dsh-managed" } },
    { agent: { id: "f", status: "error", provider: "dsh-managed" } },
  ];
  const paseo = {
    hosts: {
      list: async () => ({ self: { serverId: "srv-facts" }, hosts: [] }),
      client: async () => { throw new Error("remote client not expected for local facts"); },
    },
    agents: {
      list: async (options) => {
        listCalls += 1;
        assert.equal(options.includeBackground, true);
        return { entries, pageInfo: { hasMore: false } };
      },
      ref: () => { throw new Error("facts layer must never dereference or write agent metadata"); },
    },
  };
  const h = baseOptions(server);
  h.setSample(cpu(50, 1_300)); // real short window
  const snapshot = await h.service.getSnapshot(paseo);
  assert.equal(listCalls, 1);
  assert.equal(snapshot.runningCount, 3, "running + initializing count as running sessions");
  assert.equal(snapshot.dshRunningCount, 2, "only running/initializing dsh-managed sessions count");
  assert.ok(Object.keys(snapshot).every((key) => !/write|metadata/i.test(key)), "snapshot only carries public counters");
  h.service.dispose();
});

test("R151 facts counts degrade honestly when agents.list is unavailable (never fabricate zero)", async () => {
  const server = await loadServer();
  const h = baseOptions(server, { serverId: "srv-fallback" });
  h.setSample(cpu(100, 1_300));
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "srv-fallback" }, hosts: [] }) },
    agents: { list: async () => { throw new Error("agents list unavailable"); } },
  };
  const snapshot = await h.service.getSnapshot(paseo);
  assert.equal(snapshot.cpuPercent, 25, "hardware facts remain valid");
  assert.equal(snapshot.runningCount, null);
  assert.equal(snapshot.dshRunningCount, null);
  h.service.dispose();
});
