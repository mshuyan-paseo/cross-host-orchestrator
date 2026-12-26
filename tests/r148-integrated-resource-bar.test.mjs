import assert from "node:assert/strict";
import { test } from "node:test";

const loadFormat = () => import("../client/host-resources-format.ts");
const loadStore = () => import("../client/host-resources-store.ts");

const flush = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function snapshot(serverId, overrides = {}) {
  return {
    serverId,
    hostname: `${serverId}-host`,
    platform: "win32",
    cpuCores: 8,
    cpuUsageRatio: 0.44,
    cpuUsedCores: 3.5,
    cpuPercent: 44,
    cpuReady: true,
    totalMemMB: 32768,
    availMemMB: 10486,
    usedMemMB: 22282,
    memUsageRatio: 22282 / 32768,
    memPercent: 68,
    containerCapped: false,
    capacityState: "open",
    sampledAt: 1_000,
    ...overrides,
  };
}

test("R148 format: short host names prefer 公/家/本/笼 aliases, adapt generic hostnames to short first characters and stay unique", async () => {
  const format = await loadFormat();
  assert.deepEqual(
    format.shortHostNames(["公司-笔记本", "公司-pc", "家里-pc", "公司-pc-cage"]),
    ["本", "公", "家", "笼"],
  );
  assert.deepEqual(
    format.shortHostNames(["公司-pc-cage", "家里-pc", "本机", "公司-pc"]),
    ["笼", "家", "本", "公"],
  );
  // Generic hostnames fall back to a short first character (CJK or Latin, upper-cased).
  assert.deepEqual(format.shortHostNames(["alpha-box", "beta-box", "studio", "北京-测试"]), ["A", "B", "S", "北"]);
  // Colliding generic prefixes escalate to a longer short name instead of rendering ambiguous chips.
  const colliding = format.shortHostNames(["公司-测试", "公司-运维", "公司-预发"]);
  assert.equal(colliding.length, 3);
  assert.equal(new Set(colliding).size, 3, `colliding short names must stay unique: ${colliding.join(",")}`);
  for (const short of colliding) assert.ok(short.length >= 1 && short.length <= 2, `short name stays compact: ${short}`);
  const duplicateLabels = format.shortHostNames(["alpha", "alpha"]);
  assert.equal(new Set(duplicateLabels).size, 2, `duplicate labels still disambiguate: ${duplicateLabels.join(",")}`);
  assert.deepEqual(format.shortHostNames([]), []);
});

test("R148 format: CPU/memory summary pairs use — for unready samples, keep genuine 0%, and severity thresholds follow normal/warning/danger tiers", async () => {
  const format = await loadFormat();
  assert.equal(format.HOST_RESOURCE_WARNING_THRESHOLD, 65);
  assert.equal(format.HOST_RESOURCE_DANGER_THRESHOLD, 85);
  assert.equal(format.formatMetricPercent(null), "—");
  assert.equal(format.formatMetricPercent(undefined), "—");
  assert.equal(format.formatMetricPercent(Number.NaN), "—");
  assert.equal(format.formatMetricPercent(0), "0");
  assert.equal(format.formatMetricPercent(44), "44");
  assert.equal(format.formatMetricPercent(100.4), "100");
  assert.equal(format.formatCpuMemPair(44, 68), "44/68");
  assert.equal(format.formatCpuMemPair(null, 88), "—/88");
  assert.equal(format.formatCpuMemPair(null, null), "—/—");
  assert.equal(format.formatCpuMemPair(0, 0), "0/0");
  assert.equal(format.formatCpuMemPair(undefined, 51), "—/51");

  assert.equal(format.metricSeverity(null), "unavailable");
  assert.equal(format.metricSeverity(0), "normal");
  assert.equal(format.metricSeverity(44), "normal");
  assert.equal(format.metricSeverity(64), "normal");
  assert.equal(format.metricSeverity(65), "warning");
  assert.equal(format.metricSeverity(72), "warning");
  assert.equal(format.metricSeverity(84), "warning");
  assert.equal(format.metricSeverity(85), "danger");
  assert.equal(format.metricSeverity(100), "danger");

  // CPU readiness is honest: cpuReady:false/null renders —, while a ready sample of 0% shows 0.
  const notReady = { cpuReady: false, cpuPercent: null };
  assert.equal(format.readyCpuPercent(notReady), null);
  assert.equal(format.readyCpuPercent({ cpuReady: false, cpuPercent: 57 }), null);
  assert.equal(format.readyCpuPercent({ cpuReady: true, cpuPercent: null }), null);
  assert.equal(format.readyCpuPercent({ cpuReady: true, cpuPercent: 0 }), 0);
  assert.equal(format.readyMemPercent(null), null);
  assert.equal(format.readyMemPercent({ memPercent: 0 }), 0);
  assert.equal(format.readyMemPercent({ memPercent: 88 }), 88);
  assert.equal(format.formatCpuMemPair(format.readyCpuPercent(notReady), format.readyMemPercent({ memPercent: 88 })), "—/88");
  assert.equal(format.formatCpuMemPair(format.readyCpuPercent({ cpuReady: true, cpuPercent: 0 }), format.readyMemPercent({ memPercent: 0 })), "0/0");
});

test("R148 format: wide-row exact used/total core and GB values keep their precision", async () => {
  const format = await loadFormat();
  assert.equal(format.formatCpuUsedTotal(snapshot("srv-a")), "3.5/8核");
  assert.equal(format.formatCpuUsedTotal(snapshot("srv-a", { cpuCores: 16, cpuUsedCores: 11.5 })), "11.5/16核");
  assert.equal(format.formatCpuUsedTotal(snapshot("srv-a", { cpuCores: 12.5, cpuUsedCores: 0 })), "0.0/12.5核");
  assert.equal(format.formatMemUsedTotal(snapshot("srv-a")), "21.8/32G");
  assert.equal(format.formatMemUsedTotal(snapshot("srv-a", { totalMemMB: 65536, usedMemMB: 41943, memPercent: 64 })), "41.0/64G");
  assert.equal(format.formatMemUsedTotal(snapshot("srv-a", { totalMemMB: 16384, usedMemMB: 16384, memPercent: 100 })), "16.0/16G");
});

test("R148 preferences: default collapsed on first run, explicit expanded preference persists across controllers and is shared across host instances", async () => {
  const { HostResourcesController, getSharedHostResourcesRuntime, resetSharedHostResourcesRuntime } = await loadStore();
  const fresh = new HostResourcesController({ setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(fresh.getState().collapsed, true, "first run defaults to the one-line collapsed Style A bar");
  assert.equal(fresh.getState().intervalSec, 10);
  fresh.dispose();

  const missing = new HostResourcesController({ storage: { read: () => null, write: () => {} }, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(missing.getState().collapsed, true, "missing stored preferences default to collapsed");
  missing.dispose();

  const invalid = new HostResourcesController({ storage: { read: () => ({ collapsed: "yes", intervalSec: 999 }), write: () => {} }, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(invalid.getState().collapsed, true, "invalid collapsed preference falls back to collapsed");
  assert.equal(invalid.getState().intervalSec, 10);
  invalid.dispose();

  const persisted = { collapsed: true, intervalSec: 10 };
  const writes = [];
  const storage = {
    read: () => persisted,
    write: (value) => { writes.push(value); persisted.collapsed = value.collapsed; persisted.intervalSec = value.intervalSec; },
  };
  const first = new HostResourcesController({ storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(first.getState().collapsed, true);
  first.setCollapsed(false);
  assert.equal(first.getState().collapsed, false, "clicking the summary row expands");
  assert.deepEqual(writes.at(-1), { collapsed: false, intervalSec: 10 }, "expanded state is written to storage");
  first.dispose();

  const second = new HostResourcesController({ storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(second.getState().collapsed, false, "expanded state is remembered across controllers");
  second.setCollapsed(true);
  assert.equal(second.getState().collapsed, true);
  second.dispose();
  const third = new HostResourcesController({ storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(third.getState().collapsed, true, "collapsed state is remembered across controllers");
  third.dispose();

  const root = {};
  const sharedA = getSharedHostResourcesRuntime({ root, storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  const sharedB = getSharedHostResourcesRuntime({ root, storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.strictEqual(sharedA, sharedB);
  sharedA.setCollapsed(true);
  assert.equal(sharedB.getState().collapsed, true);
  sharedB.setCollapsed(false);
  assert.equal(sharedA.getState().collapsed, false, "every host bundle observes the same persisted collapse state");
  resetSharedHostResourcesRuntime(root);
});
