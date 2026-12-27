import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostLoadService } from "../server/host-load.ts";
import { createDoorbellScheduler } from "../server/doorbell-scheduler.ts";
import { createListHostLoadTool } from "../server/host-load-tool.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";
import { buildCapacityHostView } from "../shared/capacity-build.ts";
import { deriveCapacityFromSnapshot } from "../shared/capacity-fallback.ts";
import { deriveCapacityReasonText, selectCapacityVerdict } from "../shared/capacity-verdict.ts";
import {
  CAPACITY_PALETTES,
  buildCapacityRowModel,
  capacityBarColor,
  capacityMetricColor,
  capacityPalette,
  formatCollapsedMetric,
} from "../client/capacity-view-model.ts";

/**
 * R190 — remaining-battery display contract.
 *
 * Every number and every graphic on the host resource surfaces now speaks one language:
 * remaining capacity (full = plenty, empty = cannot accept more; warning/danger only when the
 * scheduler trigger flags that resource). Used-percent fields stay in the data contract for
 * existing tool consumers; the remaining metrics are built once in the same pure builder.
 */

const T0 = 1_815_000_000_000;

function close(actual, expected, epsilon = 1e-9, message = "") {
  assert.ok(typeof actual === "number" && Number.isFinite(actual) && Math.abs(actual - expected) <= epsilon, `${message}: expected ${expected} ±${epsilon}, got ${actual}`);
}

const GREEN_EVALS = {
  heavy: { admitted: true, elasticState: "open", reason: "可承接" },
  normal: { admitted: true, elasticState: "open", reason: "可承接" },
  light: { admitted: true, elasticState: "open", reason: "可承接" },
};

const RED_CPU_LIMIT = { cpu: true, memory: false, cpuSustained: true, cpuBurst: false, memoryBottomLine: false, memoryAlert: false };

function verdicts() {
  const green = selectCapacityVerdict({ evaluations: GREEN_EVALS });
  const red = selectCapacityVerdict({
    evaluations: {
      heavy: { admitted: false, elasticState: "cruise", reason: "巡航中", capacityLimit: RED_CPU_LIMIT },
      normal: { admitted: false, elasticState: "cruise", reason: "巡航中" },
      light: { admitted: false, elasticState: "cruise", reason: "巡航中" },
    },
  });
  const reserved = selectCapacityVerdict({
    evaluations: {
      heavy: { admitted: true, elasticState: "open", reason: "可承接", pendingBufferMB: 1024, pendingReservationCores: 1 },
      normal: { admitted: true, elasticState: "open", reason: "可承接", pendingBufferMB: 1024, pendingReservationCores: 1 },
      light: { admitted: true, elasticState: "open", reason: "可承接", pendingBufferMB: 1024, pendingReservationCores: 1 },
    },
  });
  return { green, red, reserved };
}

function snapshot(overrides = {}) {
  return {
    serverId: "srv-r190",
    hostname: "r190-host",
    platform: "win32",
    cpuCores: 16,
    cpuUsageRatio: 0.25,
    cpuUsedCores: 4,
    cpuPercent: 25,
    cpuReady: true,
    cpuAvg60s: 0.25,
    cpuAvg60sSpanMs: 60_000,
    totalMemMB: 32_768,
    availMemMB: 24_576,
    usedMemMB: 8_192,
    memUsageRatio: 0.25,
    memPercent: 25,
    containerCapped: false,
    capacityState: "open",
    hostRole: "interactive",
    runningCount: 0,
    dshRunningCount: 0,
    sampledAt: T0,
    ...overrides,
  };
}

function rowFromSnapshot(snap) {
  const view = deriveCapacityFromSnapshot(snap, { now: snap.sampledAt });
  const schedulerHost = { serverId: snap.serverId, label: snap.hostname, online: true, runningCount: snap.runningCount, capacity: view };
  return { view, row: buildCapacityRowModel({ view: { serverId: snap.serverId, label: snap.hostname, status: "ready", snapshot: snap }, schedulerHost, now: snap.sampledAt }) };
}

function facts(overrides = {}) {
  return {
    serverId: "srv-r190-local",
    hostname: "r190-local-host",
    platform: "win32",
    cpuCores: 16,
    cpuUsageRatio: 0.25,
    cpuUsedCores: 4,
    cpuPercent: 25,
    cpuReady: true,
    cpuAvg60s: 0.25,
    cpuAvg60sSpanMs: 60_000,
    totalMemMB: 32_768,
    availMemMB: 24_576,
    usedMemMB: 8_192,
    memUsageRatio: 0.25,
    memPercent: 25,
    containerCapped: false,
    capacityState: "open",
    hostRole: "interactive",
    runningCount: 0,
    dshRunningCount: 0,
    sampledAt: T0,
    ...overrides,
  };
}

async function harness({ role = "worker", initialFacts = {}, agents = [], now = T0 } = {}) {
  const clock = { now };
  let factOverrides = { ...initialFacts };
  let currentAgents = agents;
  const label = "测试主机";
  const settings = crossHostOrchestratorSettingsSchema.parse({
    enabled: true,
    controllerLabel: role === "controller" ? "r190-controller" : "",
    targetHosts: [{ label, serverId: "srv-r190-local", os: "windows" }],
  });
  const paseo = {
    hosts: {
      list: async () => ({ self: { serverId: "srv-r190-local", label }, hosts: [{ serverId: "srv-r190-local", label, enabled: true, status: "online" }] }),
      client: async () => { throw new Error("local facts only"); },
    },
    agents: {
      list: async () => ({ entries: currentAgents.map((agent) => ({ agent })), pageInfo: { hasMore: false } }),
    },
  };
  const service = createHostLoadService({
    getSettings: () => settings,
    now: () => clock.now,
    getRole: () => role,
    readHostFacts: async () => facts({ sampledAt: clock.now, ...factOverrides }),
  });
  const scheduler = createDoorbellScheduler({ service, now: () => clock.now, getRole: () => role, dataDir: null, setTimer: () => null, clearTimer: () => {} });
  const tool = createListHostLoadTool({ service, scheduler: undefined });
  const ctx = () => ({ agent: { id: "ctrl-agent", title: "主控", provider: "claude", workspaceId: null, parentAgentId: null, cwd: "E:\\", background: false, metadata: {} }, paseo, signal: new AbortController().signal });
  return {
    setAgents: (next) => { currentAgents = next; },
    toolSnapshot: async (weight = "heavy") => {
      const result = await tool.execute({ weight }, ctx());
      assert.notEqual(result.isError, true, result.text);
      return result.structuredContent;
    },
    view: async () => await scheduler.buildView(paseo),
    dispose: () => { scheduler.dispose(); service.dispose(); },
  };
}

test("R190-01 remainingCpuPercent is 100 minus the rounded 60s used percent while legacy cpuPercent stays used", () => {
  const { green } = verdicts();
  const base = { role: "interactive", totalMemMB: 32_768, availMemMB: 24_576, baseReserveMB: 3072, cpuCores: 16, cpuAvg60sSpanMs: 60_000 };
  const at25 = buildCapacityHostView({ facts: { ...base, cpuAvg60s: 0.25, cpuUsageRatio: 0.60 }, source: "scheduler" });
  // Use the single builder for the real metrics record.
  const m25 = at25.metrics;
  assert.equal(m25.cpuPercent, 25, "legacy used cpuPercent stays used for tool consumers");
  assert.equal(m25.remainingCpuPercent, 75, "used 25% -> remaining 75");
  assert.equal(m25.cpuRatio, 0.25);
  assert.equal(m25.instantaneousCpuPercent, 60, "instantaneous used ratio is unchanged");
  assert.equal(m25.instantaneousRemainingCpuPercent, 40, "instantaneous remaining is reported explicitly");

  const m0 = buildCapacityHostView({ facts: { ...base, cpuAvg60s: 0, cpuUsageRatio: 0 } }).metrics;
  assert.equal(m0.cpuPercent, 0);
  assert.equal(m0.remainingCpuPercent, 100, "idle CPU is 100% remaining");
  const m100 = buildCapacityHostView({ facts: { ...base, cpuAvg60s: 1, cpuUsageRatio: 1 } }).metrics;
  assert.equal(m100.cpuPercent, 100);
  assert.equal(m100.remainingCpuPercent, 0, "fully used CPU is 0% remaining");
  const m85 = buildCapacityHostView({ facts: { ...base, cpuAvg60s: 0.85, cpuUsageRatio: 0.85 } }).metrics;
  assert.equal(m85.cpuPercent, 85);
  assert.equal(m85.remainingCpuPercent, 15, "remaining percentage is not clamped to the admit line");
  const mRounded = buildCapacityHostView({ facts: { ...base, cpuAvg60s: 0.256, cpuUsageRatio: 0.256 } }).metrics;
  assert.equal(mRounded.cpuPercent, 26);
  assert.equal(mRounded.remainingCpuPercent, 74, "remaining always sums with the displayed rounded used percent to 100");
  const free = buildCapacityHostView({ facts: { role: "interactive" }, unknown: true }).metrics;
  assert.equal(free.cpuPercent, null);
  assert.equal(free.remainingCpuPercent, null);
  const unavailable = buildCapacityHostView({ facts: { ...base, cpuAvg60s: 0.25, cpuUsageRatio: 0.25 }, offline: true }).metrics;
  assert.equal(unavailable.cpuPercent, 25, "metrics arithmetic stays pure even on an offline row");
  assert.equal(unavailable.remainingCpuPercent, 75);
  void green;
});

test("R190-02 remainingMemPercent is 100 minus rounded used memory percent; expanded net available GB stays remaining", () => {
  const mk = (overrides) => buildCapacityHostView({ facts: { role: "interactive", baseReserveMB: 3072, cpuCores: 16, cpuAvg60s: 0.1, cpuShortRatio: 0.1, cpuAvg60sSpanMs: 60_000, totalMemMB: 32_768, availMemMB: 24_576, memPercent: 25, ...overrides } }).metrics;
  const m25 = mk({});
  assert.equal(m25.memPercent, 25, "legacy used memPercent stays used");
  assert.equal(m25.remainingMemPercent, 75, "used 25% -> remaining 75");
  assert.equal(m25.availableAfterReserveMB, 21_504);
  assert.equal(m25.availableAfterReserveGB, 21);
  assert.equal(m25.availableAfterReserveGB.toFixed(1), "21.0");

  assert.equal(mk({ memPercent: 0 }).remainingMemPercent, 100);
  assert.equal(mk({ memPercent: 100 }).remainingMemPercent, 0);
  assert.equal(mk({ memPercent: 38 }).remainingMemPercent, 62);
  assert.equal(mk({ memPercent: 99.6 }).remainingMemPercent, 0, "rounded used 100 leaves zero remaining");
  assert.equal(mk({ memPercent: 37, availMemMB: 3_000 }).availableAfterReserveGB, 0, "net available GB is never negative and stays the expanded remaining number");
  const derivedMem = buildCapacityHostView({ facts: { role: "interactive", totalMemMB: 16_384, availMemMB: 9_728, baseReserveMB: 3072, cpuCores: 16, cpuAvg60s: 0.1, cpuShortRatio: 0.1, cpuAvg60sSpanMs: 60_000 } }).metrics;
  assert.equal(derivedMem.memPercent, 41, "when memPercent is absent it is derived from total/avail exactly as before");
  assert.equal(derivedMem.remainingMemPercent, 59);
  const unknown = buildCapacityHostView({ facts: {}, unknown: true }).metrics;
  assert.equal(unknown.memPercent, null);
  assert.equal(unknown.remainingMemPercent, null);
});

test("R190-03 cpuRemainingFraction is full at idle and empty at the role admit line; reserved segment sits adjacent to net remaining", async () => {
  const base = { totalMemMB: 32_768, availMemMB: 24_576, baseReserveMB: 3072, cpuCores: 16, cpuShortRatio: 0.25, cpuAvg60sSpanMs: 60_000 };
  const mk = (overrides) => buildCapacityHostView({ facts: { ...base, ...overrides } }).metrics;
  // Interactive admit line = 70% of CPU.
  const idle = mk({ role: "interactive", cpuAvg60s: 0 });
  assert.equal(idle.admitCpuThreshold, 0.7);
  assert.equal(idle.cpuRemainingFraction, 1, "idle CPU is a full battery relative to the admit line");
  const half = mk({ role: "interactive", cpuAvg60s: 0.35 });
  close(half.cpuRemainingFraction, 0.5, 1e-9, "interactive used 35% leaves half of the admit-line headroom");
  assert.equal(half.netCpuRemaining, half.cpuRemainingFraction);
  assert.equal(half.reservedCpuSegment, 0);
  const atAdmit = mk({ role: "interactive", cpuAvg60s: 0.70 });
  assert.equal(atAdmit.cpuRemainingFraction, 0, "at the interactive admit line the battery is empty");
  const above = mk({ role: "interactive", cpuAvg60s: 0.85 });
  assert.equal(above.cpuRemainingFraction, 0, "above the admit line remaining is clamped to zero, never negative");
  // Worker admit line = 80% of CPU.
  const workerHalf = mk({ role: "worker", cpuAvg60s: 0.40 });
  assert.equal(workerHalf.admitCpuThreshold, 0.8);
  close(workerHalf.cpuRemainingFraction, 0.5, 1e-9, "worker used 40% leaves half of the 80% admit line");
  const workerEmpty = mk({ role: "worker", cpuAvg60s: 0.80 });
  assert.equal(workerEmpty.cpuRemainingFraction, 0);

  // Just-dispatched reservation: used 30% + 1 reserved core of 10 on interactive (admit 70%).
  const { reserved } = verdicts();
  const withRes = mk({ role: "interactive", cpuCores: 10, cpuAvg60s: 0.30 });
  const reservedMetrics = (await import("../shared/capacity-verdict.ts")).buildCapacityMetrics(
    { role: "interactive", totalMemMB: 32_768, availMemMB: 24_576, baseReserveMB: 3072, cpuCores: 10, cpuAvg60s: 0.30, cpuShortRatio: 0.30, cpuAvg60sSpanMs: 60_000 },
    reserved,
  );
  close(reservedMetrics.cpuRemainingFraction, 1 - 0.30 / 0.70, 1e-9, "physical CPU remaining ignores reservations");
  close(reservedMetrics.netCpuRemaining, 1 - (0.30 + 1 / 10) / 0.70, 1e-9, "solid net remaining subtracts the reserved cores");
  close(reservedMetrics.reservedCpuSegment, reservedMetrics.cpuRemainingFraction - reservedMetrics.netCpuRemaining, 1e-9, "gray segment fills the gap between physical and net remaining");
  assert.ok(reservedMetrics.reservedCpuSegment > 0);
  close(reservedMetrics.cpuRemainingFraction, reservedMetrics.netCpuRemaining + reservedMetrics.reservedCpuSegment, 1e-12, "solid + gray = physical remaining");
  close(withRes.cpuRemainingFraction, 1 - 0.30 / 0.70, 1e-9, "no reservation noise in the pure facts builder");

  // Reservation larger than the remaining headroom empties the solid segment and caps the gray at physical remaining.
  const nearEmpty = (await import("../shared/capacity-verdict.ts")).buildCapacityMetrics(
    { role: "interactive", totalMemMB: 32_768, availMemMB: 24_576, baseReserveMB: 3072, cpuCores: 10, cpuAvg60s: 0.68, cpuShortRatio: 0.68, cpuAvg60sSpanMs: 60_000 },
    reserved,
  );
  close(nearEmpty.cpuRemainingFraction, 1 - 0.68 / 0.70, 1e-9);
  assert.equal(nearEmpty.netCpuRemaining, 0);
  close(nearEmpty.reservedCpuSegment, nearEmpty.cpuRemainingFraction, 1e-12);
  // Missing core count cannot apportion reserved cores onto the CPU bar.
  const noCores = (await import("../shared/capacity-verdict.ts")).buildCapacityMetrics(
    { role: "interactive", totalMemMB: 32_768, availMemMB: 24_576, baseReserveMB: 3072, cpuCores: null, cpuAvg60s: 0.30, cpuShortRatio: 0.30, cpuAvg60sSpanMs: 60_000 },
    reserved,
  );
  close(noCores.cpuRemainingFraction, 1 - 0.30 / 0.70, 1e-9);
  assert.equal(noCores.netCpuRemaining, noCores.cpuRemainingFraction);
  assert.equal(noCores.reservedCpuSegment, 0);
});

test("R190-04 memRemainingFraction equals net available over usable memory; reserved segment sits adjacent to net remaining", async () => {
  const { reserved } = verdicts();
  const shared = await import("../shared/capacity-verdict.ts");
  const base = { role: "interactive", totalMemMB: 32_768, availMemMB: 24_576, baseReserveMB: 3072, cpuCores: 16, cpuAvg60s: 0.1, cpuShortRatio: 0.1, cpuAvg60sSpanMs: 60_000 };
  const full = shared.buildCapacityMetrics({ ...base, totalMemMB: 19_456, availMemMB: 16_384 }, reserved);
  // usable = 19456 - 3072 = 16384; availableAfterReserve = 16384 - 3072 = 13312; reserved 1024MB.
  close(full.memRemainingFraction, 13_312 / 16_384, 1e-9, "net available over usable memory");
  close(full.netMemRemaining, (13_312 - 1024) / 16_384, 1e-9, "solid net remaining subtracts reserved memory");
  close(full.reservedMemSegment, 1024 / 16_384, 1e-9, "gray segment is the reserved share of usable memory");
  close(full.memRemainingFraction, full.netMemRemaining + full.reservedMemSegment, 1e-12, "solid + gray = physical memory remaining");

  const half = shared.buildCapacityMetrics({ ...base, totalMemMB: 19_456, availMemMB: 9_728 }, { ...verdicts().green, reservedMemMB: 0 });
  // usable = 16384; availableAfterReserve = 6656 -> remaining = 6656 / 16384.
  close(half.memRemainingFraction, 6656 / 16_384, 1e-9);
  close(half.memoryBarFraction, 1 - 6656 / 16_384, 1e-9, "legacy pressure fraction stays available for existing consumers");
  assert.equal(half.availableAfterReserveGB, 6.5);
  const empty = shared.buildCapacityMetrics({ ...base, totalMemMB: 16_384, availMemMB: 3_072 }, { ...verdicts().red, reservedMemMB: 0 });
  assert.equal(empty.availableAfterReserveMB, 0);
  assert.equal(empty.memRemainingFraction, 0, "zero net available is an empty battery");
  const overReserved = shared.buildCapacityMetrics({ ...base, totalMemMB: 16_384, availMemMB: 3_584 }, reserved);
  // usable 13312; availableAfterReserve 512MB < reserved 1024MB.
  close(overReserved.memRemainingFraction, 512 / 13_312, 1e-9);
  assert.equal(overReserved.netMemRemaining, 0);
  close(overReserved.reservedMemSegment, overReserved.memRemainingFraction, 1e-12);
  const unknown = shared.buildCapacityMetrics({ ...base, totalMemMB: null, availMemMB: null }, { ...verdicts().green, reservedMemMB: 0 });
  assert.equal(unknown.memRemainingFraction, null);
  assert.equal(unknown.netMemRemaining, 0);
  assert.equal(unknown.reservedMemSegment, 0);
});

test("R190-05 expanded row model shows remaining CPU percent and net available GB with remaining-only accessibility text", async () => {
  const snap = snapshot({ cpuAvg60s: 0.25, cpuUsageRatio: 0.25, cpuPercent: 25, memPercent: 25, availMemMB: 24_576 });
  const { view, row } = rowFromSnapshot(snap);
  assert.equal(view.verdict.code, "ok");
  assert.equal(view.metrics.remainingCpuPercent, 75);
  assert.equal(view.metrics.remainingMemPercent, 75);
  assert.equal(row.cpu.text, "75", "expanded CPU number is the remaining percent, without a percent sign in the number node");
  assert.equal(row.cpu.unit, "%");
  assert.equal(row.memory.text, "21.0", "expanded memory number remains net available GB after reserve");
  assert.equal(row.memory.unit, "GB");
  assert.equal(row.cpu.star, false);
  assert.equal(row.cpu.arrow, false);
  close(row.cpu.remainingFraction, 1 - 0.25 / 0.70, 1e-9, "row CPU physical remaining is admit-line scaled");
  close(row.cpu.barFraction, 1 - 0.25 / 0.70, 1e-9, "no reservation: solid fill equals physical remaining");
  assert.equal(row.cpu.reservedFraction, 0);
  close(row.memory.remainingFraction, 21_504 / 29_696, 1e-9, "row memory physical remaining = net available / usable");
  close(row.memory.barFraction, 21_504 / 29_696, 1e-9);
  assert.equal(row.memory.reservedFraction, 0);
  for (const text of [row.accessibilityLabel, row.tooltipText, row.supplementalText ?? ""]) {
    assert.ok(!/距承接上限还剩/.test(text), "no old used-pressure phrasing remains");
  }
  assert.ok(row.accessibilityLabel.includes("CPU 剩余 75%"), row.accessibilityLabel);
  assert.ok(row.accessibilityLabel.includes("60 秒平均"));
  assert.ok(row.accessibilityLabel.includes("内存剩余 21.0 GB"), row.accessibilityLabel);
  assert.ok(row.accessibilityLabel.includes("剩余可派余量"));
  assert.ok(row.accessibilityLabel.includes("瞬时 CPU 剩余 75%"), "instantaneous CPU is also spoken as remaining, never as used");
  assert.ok(!row.accessibilityLabel.includes("可用内存 21.0 GB"), "old available-memory phrasing is unified to 内存剩余");
  assert.equal(row.tooltipText, row.accessibilityLabel);
  // Triggered memory-only row keeps CPU neutral; both numbers stay remaining.
  const memoryLimit = { cpu: false, memory: true, cpuSustained: false, cpuBurst: false, memoryBottomLine: false, memoryAlert: true };
  const memOnly = selectCapacityVerdict({
    evaluations: {
      heavy: { admitted: false, elasticState: "cruise", reason: "巡航中", capacityLimit: memoryLimit },
      normal: { admitted: false, elasticState: "cruise", reason: "巡航中" },
      light: { admitted: false, elasticState: "cruise", reason: "巡航中" },
    },
  });
  const memMetrics = (await import("../shared/capacity-verdict.ts")).buildCapacityMetrics(
    { role: "interactive", totalMemMB: 32_768, availMemMB: 6_144, memPercent: 81, baseReserveMB: 3072, cpuCores: 16, cpuAvg60s: 0.10, cpuShortRatio: 0.10, cpuAvg60sSpanMs: 60_000 },
    memOnly,
  );
  assert.equal(memMetrics.remainingMemPercent, 19);
  assert.equal(memMetrics.remainingCpuPercent, 90);
  assert.equal(memMetrics.availableAfterReserveGB, 3);
});

test("R190-06 burst CPU shows downward arrow and remaining-drop wording; sustained shows remaining-low wording", () => {
  const burstSnap = snapshot({ cpuCores: 16, cpuAvg60s: 0.31, cpuUsageRatio: 0.65, cpuPercent: 65, cpuShortRatio: 0.65, memPercent: 25 });
  const { row: burst } = rowFromSnapshot(burstSnap);
  assert.equal(burst.verdict.code, "wait");
  assert.equal(burst.verdict.burst, true);
  assert.equal(burst.cpu.triggered, true);
  assert.equal(burst.cpu.text, "69", "avg 31% -> remaining 69%");
  assert.equal(burst.cpu.arrow, true);
  assert.equal(burst.verdict.reasonText, "CPU 剩余骤降，当前剩 35%", "short-window 65% used is spoken as 35% remaining");
  assert.ok(burst.supplementalText.includes("CPU 剩余骤降，当前剩 35%"));
  assert.ok(burst.accessibilityLabel.includes("CPU 剩余 69%"));
  assert.ok(burst.accessibilityLabel.includes("短时突发"));
  assert.ok(burst.accessibilityLabel.includes("CPU 剩余骤降，当前剩 35%"));
  assert.equal(burst.accessibilityLabel.includes("突然升高"), false, "old used-rise wording is gone");
  assert.equal(burst.tooltipText.includes("突然升高"), false);
  // Burst reason uses the short-window remaining, not the 60s average.
  const synthetic = deriveCapacityReasonText({
    attempted: true,
    admitted: false,
    elasticState: "warming",
    reason: "raw",
    capacityLimit: { cpu: true, memory: false, cpuSustained: false, cpuBurst: true, memoryBottomLine: false, memoryAlert: false },
    cpuShortRatio: 0.65,
    cpuAvg60s: 0.31,
  });
  assert.equal(synthetic, "CPU 剩余骤降，当前剩 35%");
  const syntheticFallback = deriveCapacityReasonText({
    admitted: false,
    elasticState: "warming",
    reason: "raw",
    capacityLimit: { cpu: true, memory: false, cpuSustained: false, cpuBurst: true, memoryBottomLine: false, memoryAlert: false },
    cpuAvg60s: 0.50,
  });
  assert.equal(syntheticFallback, "CPU 剩余骤降，当前剩 50%");

  // Sustained alert load: no arrow, remaining-low wording.
  const sustainedSnap = snapshot({ cpuCores: 16, cpuAvg60s: 0.60, cpuUsageRatio: 0.60, cpuPercent: 60, cpuShortRatio: 0.60, memPercent: 25 });
  const { row: sustained } = rowFromSnapshot(sustainedSnap);
  assert.equal(sustained.verdict.cpuTriggered, true);
  assert.equal(sustained.verdict.burst, false);
  assert.equal(sustained.cpu.text, "40");
  assert.equal(sustained.cpu.arrow, false);
  assert.equal(sustained.verdict.reasonText, "CPU 剩余持续偏低");
  assert.equal(sustained.verdict.reasonText.includes("持续偏高"), false);
  // Small CPU burst (still warning) keeps yellow semantics and a downward arrow.
  const smallBurstSnap = snapshot({ cpuCores: 16, cpuAvg60s: 0.10, cpuUsageRatio: 0.50, cpuPercent: 50, cpuShortRatio: 0.50, memPercent: 25 });
  const { row: smallBurst } = rowFromSnapshot(smallBurstSnap);
  assert.equal(smallBurst.verdict.code, "small_only");
  assert.equal(smallBurst.verdict.tone, "warning");
  assert.equal(smallBurst.cpu.text, "90");
  assert.equal(smallBurst.cpu.arrow, true);
  assert.equal(smallBurst.verdict.reasonText, "CPU 剩余骤降，当前剩 50%");
  assert.equal(smallBurst.cpu.colorRole, "warning");
});

test("R190-07 partial and legacy CPU keep the star with remaining-average wording", () => {
  const partialSnap = snapshot({ cpuCores: 16, cpuAvg60s: 0.25, cpuUsageRatio: 0.25, cpuPercent: 25, cpuAvg60sSpanMs: 30_000, short: 0.25, memPercent: 38 });
  const { row: partial, view: partialView } = rowFromSnapshot(partialSnap);
  assert.equal(partialView.metrics.cpuPartialWindow, true);
  assert.equal(partialView.metrics.cpuStar, true);
  assert.equal(partialView.metrics.cpuStarReason, "CPU 剩余平均已统计 30 秒，不足 60 秒");
  assert.equal(partial.cpu.text, "75");
  assert.equal(partial.cpu.star, true);
  assert.match(partial.supplementalText, /CPU 剩余平均已统计 30 秒，不足 60 秒/);
  assert.ok(partial.accessibilityLabel.includes("CPU 剩余 75%*"));
  assert.ok(partial.accessibilityLabel.includes("已统计 30 秒，不足 60 秒平均"));
  const collapsedPartial = formatCollapsedMetric(partial);
  assert.equal(collapsedPartial.cpuRemainingPercentText, "75*", "collapsed remaining integer keeps the honest star");
  assert.equal(collapsedPartial.cpuPercentText, "75*");
  assert.equal(collapsedPartial.memRemainingPercentText, "62", "collapsed memory is also remaining (100 - 38)");

  const legacySnap = snapshot({ cpuReady: true, cpuAvg60s: undefined, cpuAvg60sSpanMs: undefined, cpuUsageRatio: 0.2, cpuPercent: 20, cpuUsedCores: 1.6, memPercent: 38 });
  const { row: legacy, view: legacyView } = rowFromSnapshot(legacySnap);
  assert.equal(legacyView.verdict.code, "unknown");
  assert.equal(legacyView.metrics.cpuSource, "fallback-short");
  assert.equal(legacyView.metrics.remainingCpuPercent, 80);
  assert.equal(legacyView.metrics.cpuStarReason, "旧版主机未上报 60 秒平均，CPU 剩余显示的是短窗值");
  assert.equal(legacy.cpu.text, "80");
  assert.equal(legacy.cpu.star, true);
  assert.equal(legacy.cpu.arrow, false);
  assert.ok(legacy.accessibilityLabel.includes("旧版主机回退短窗值，非 60 秒平均"));
  assert.ok(legacy.accessibilityLabel.includes("CPU 剩余 80%*"));
  assert.ok(legacy.supplementalText.includes("旧版主机未上报 60 秒平均，CPU 剩余显示的是短窗值"));
  const collapsedLegacy = formatCollapsedMetric(legacy);
  assert.equal(collapsedLegacy.cpuRemainingPercentText, "80*");
  assert.equal(collapsedLegacy.memRemainingPercentText, "62");
});

test("R190-08 collapsed formatter shows compact remaining integers (star kept), offline and unavailable stay dashes", () => {
  const { row: normal } = rowFromSnapshot(snapshot({ cpuCores: 16, cpuAvg60s: 0.25, cpuUsageRatio: 0.25, cpuPercent: 25, memPercent: 38 }));
  const collapsed = formatCollapsedMetric(normal);
  assert.equal(collapsed.cpuRemainingPercentText, "75");
  assert.equal(collapsed.memRemainingPercentText, "62");
  assert.equal(collapsed.cpuRemainingPercent, 75);
  assert.equal(collapsed.memRemainingPercent, 62);
  assert.equal(collapsed.cpuPercentText, "75");
  assert.equal(collapsed.memPercentText, "62");
  assert.equal(collapsed.cpuArrow, false);
  assert.equal(collapsed.cpuRemainingPercentText.includes("%"), false, "collapsed line stays a compact integer without a unit");

  const offlineRow = buildCapacityRowModel({ view: { serverId: "srv-off", label: "离线机", status: "offline" }, now: 1 });
  const offlineCollapsed = formatCollapsedMetric(offlineRow);
  assert.equal(offlineRow.cpu.text, "—");
  assert.equal(offlineRow.memory.text, "—");
  assert.equal(offlineRow.cpu.unit, "");
  assert.equal(offlineRow.memory.unit, "");
  assert.equal(offlineRow.cpu.remainingFraction, null);
  assert.equal(offlineRow.cpu.barFraction, null);
  assert.equal(offlineRow.memory.remainingFraction, null);
  assert.equal(offlineRow.memory.barFraction, null);
  assert.equal(offlineCollapsed.cpuRemainingPercentText, "—");
  assert.equal(offlineCollapsed.memRemainingPercentText, "—");
  assert.equal(offlineCollapsed.cpuRemainingPercent, null);
  assert.equal(offlineCollapsed.memRemainingPercent, null);

  const unavailableRow = buildCapacityRowModel({ view: { serverId: "srv-wait", label: "未就绪机", status: "ready" }, now: 1 });
  assert.equal(unavailableRow.verdict.code, "unknown");
  assert.equal(unavailableRow.cpu.text, "—");
  assert.equal(unavailableRow.memory.text, "—");
  assert.equal(unavailableRow.cpu.barFraction, null, "not-ready rows draw no CPU bar");
  assert.equal(unavailableRow.memory.barFraction, null, "not-ready rows draw no memory bar");
  const unavailableCollapsed = formatCollapsedMetric(unavailableRow);
  assert.equal(unavailableCollapsed.cpuRemainingPercentText, "—");
  assert.equal(unavailableCollapsed.memRemainingPercentText, "—");

  const controllerSnap = snapshot({ capacityState: "controller", cpuCores: 16, cpuAvg60s: 0.12, cpuUsageRatio: 0.12, cpuPercent: 12, memPercent: 25 });
  const { row: controller } = rowFromSnapshot(controllerSnap);
  assert.equal(controller.verdict.code, "controller");
  const controllerCollapsed = formatCollapsedMetric(controller);
  assert.equal(controllerCollapsed.cpuRemainingPercentText, "88");
  assert.equal(controllerCollapsed.memRemainingPercentText, "75");
  assert.equal(controller.sessionsText, "");

  const burstCollapsed = formatCollapsedMetric(rowFromSnapshot(snapshot({ cpuCores: 16, cpuAvg60s: 0.31, cpuUsageRatio: 0.65, cpuPercent: 65, cpuShortRatio: 0.65 })).row);
  assert.equal(burstCollapsed.cpuRemainingPercentText, "69");
  assert.equal(burstCollapsed.cpuArrow, true);
});

test("R190-09 palette, contrast and triggered-only colours are unchanged by R190", async () => {
  const light = { foreground: "#1a1a1e", foregroundMuted: "#6a6a73" };
  const dark = { foreground: "#f4f4f5", foregroundMuted: "#a1a1aa" };
  const lightPalette = capacityPalette(false, light);
  const darkPalette = capacityPalette(true, dark);
  assert.equal(CAPACITY_PALETTES.light.foregroundMuted, "#6a6a73");
  assert.equal(CAPACITY_PALETTES.dark.foregroundMuted, "#a1a1aa");
  assert.equal(lightPalette.success, "#20744A");
  assert.equal(lightPalette.warning, "#b45309");
  assert.equal(lightPalette.danger, "#b04138");
  assert.equal(lightPalette.neutralBar, "#a1a1aa");
  assert.equal(lightPalette.reservation, "#d4d4d8");
  assert.equal(darkPalette.success, "#4ade80");
  assert.equal(darkPalette.warning, "#f59e0b");
  assert.equal(darkPalette.danger, "#ff7b72");
  assert.equal(darkPalette.neutralBar, "#71717a");
  assert.equal(darkPalette.reservation, "#52525b");
  // Neutral stays quiet regardless of how little remains; only structured triggers colour a metric.
  for (const tone of ["ok", "warning", "danger", "muted"]) {
    assert.equal(capacityMetricColor(false, tone, false, light), "#1a1a1e");
    assert.equal(capacityBarColor(false, tone, false, light), "#a1a1aa");
    assert.equal(capacityMetricColor(false, tone, true, dark), "#f4f4f5");
    assert.equal(capacityBarColor(false, tone, true, dark), "#71717a");
  }
  assert.equal(capacityMetricColor(true, "warning", false, light), "#b45309");
  assert.equal(capacityMetricColor(true, "danger", false, light), "#b04138");
  assert.equal(capacityBarColor(true, "warning", true, dark), "#f59e0b");
  assert.equal(capacityBarColor(true, "danger", true, dark), "#ff7b72");
  assert.equal(capacityMetricColor(true, "ok", false, light), "#1a1a1e", "green never colours numbers or bars");
  function luminance(hex) {
    const [r, g, b] = [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255).map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  function contrast(a, b) {
    const l1 = luminance(a);
    const l2 = luminance(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }
  assert.ok(contrast("#6a6a73", "#f4f4f5") >= 4.7, "light muted token on mobile surface2");
  assert.ok(contrast("#6a6a73", "#fafafa") >= 5.0, "light muted token on surface1");
  assert.ok(contrast("#6a6a73", "#ffffff") >= 5.0, "light muted token on surface0");
  assert.ok(contrast("#a1a1aa", "#1b1b22") >= 4.5, "dark muted token on mobile surface2");
  assert.ok(contrast("#a1a1aa", "#131318") >= 4.5);
  assert.ok(contrast("#a1a1aa", "#0b0b0e") >= 4.5);
  for (const [fg, bg] of [["#b45309", "#ffffff"], ["#b45309", "#fafafa"], ["#b04138", "#ffffff"], ["#b04138", "#fafafa"], ["#f59e0b", "#0b0b0e"], ["#f59e0b", "#131318"], ["#ff7b72", "#0b0b0e"], ["#ff7b72", "#131318"]]) {
    assert.ok(contrast(fg, bg) >= 4.5, `${fg} on ${bg}`);
  }
});

test("R190-10 list_host_load, orchestrator view and snapshot fallback share remaining metrics; tool/view raw used fields and raw reasons stay intact", async () => {
  const h = await harness({
    role: "worker",
    initialFacts: { hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.25, cpuUsageRatio: 0.25, cpuPercent: 25, availMemMB: 24_576, memPercent: 25, runningCount: 0, dshRunningCount: 0 },
  });
  try {
    const toolHeavy = await h.toolSnapshot("heavy");
    const toolHost = toolHeavy.hosts[0];
    assert.equal(toolHost.admitted, true, "raw admitted behavior unchanged");
    assert.equal(toolHost.reason, toolHeavy.elasticSchedule.hosts[0].reason, "raw tool reason remains the engine reason");
    assert.equal(toolHost.reason.includes("剩余"), false, "display remaining wording never leaks into list_host_load raw reason");
    assert.ok(toolHeavy.elasticSchedule.recommendedOrder.some((entry) => entry.serverId === "srv-r190-local"), "raw recommendedOrder behavior unchanged");
    assert.equal(toolHost.cpuPercent, 25, "legacy host cpuPercent remains used percent");
    assert.equal(toolHost.memPercent, 25, "legacy host memPercent remains used percent");
    const toolCapacity = toolHost.capacity;
    assert.ok(toolCapacity);
    assert.equal(toolCapacity.source, "scheduler");
    assert.equal(toolCapacity.reservationIncluded, true);
    const tm = toolCapacity.metrics;
    assert.equal(tm.remainingCpuPercent, 75);
    assert.equal(tm.remainingMemPercent, 75);
    assert.equal(tm.cpuPercent, 25, "capacity metrics legacy used fields preserved");
    assert.equal(tm.memPercent, 25);
    close(tm.cpuBarFraction, 0.25 / 0.70, 1e-9, "legacy used-scale bar fraction preserved");
    close(tm.memoryBarFraction, 1 - 21_504 / 29_696, 1e-9, "legacy memory pressure fraction preserved");
    close(tm.cpuRemainingFraction, 1 - 0.25 / 0.70, 1e-9);
    close(tm.netCpuRemaining, tm.cpuRemainingFraction, 1e-12);
    assert.equal(tm.reservedCpuSegment, 0);
    close(tm.memRemainingFraction, 21_504 / 29_696, 1e-9);
    close(tm.netMemRemaining, tm.memRemainingFraction, 1e-12);
    assert.equal(tm.reservedMemSegment, 0);
    assert.equal(tm.instantaneousCpuPercent, 25);
    assert.equal(tm.instantaneousRemainingCpuPercent, 75);

    const view = await h.view();
    const viewHost = view.hosts[0];
    assert.ok(viewHost.capacity);
    assert.deepEqual(viewHost.capacity, toolCapacity, "get-orchestrator-view capacity is byte-for-byte the tool capacity record");
    assert.equal(viewHost.capacity.metrics.remainingCpuPercent, 75);
    assert.equal(viewHost.capacity.metrics.remainingMemPercent, 75);
    assert.equal(viewHost.capacity.evaluations.heavy.reason, toolHeavy.elasticSchedule.hosts[0].reason);
    // The UI consumes the authoritative object and renders remaining numbers.
    const row = buildCapacityRowModel({ view: { serverId: "srv-r190-local", label: "测试主机", status: "ready" }, schedulerHost: viewHost, now: T0 });
    assert.equal(row.capacity, viewHost.capacity, "row model uses the authoritative capacity object without recomputation");
    assert.equal(row.cpu.text, "75");
    assert.equal(row.memory.text, "21.0");
    assert.ok(row.accessibilityLabel.includes("CPU 剩余 75%"));
    assert.ok(row.accessibilityLabel.includes("内存剩余 21.0 GB"));
    assert.equal(row.cpu.colorRole, "neutral");
    assert.equal(row.memory.colorRole, "neutral");

    // Snapshot fallback runs the same pure engine + builder and yields the same remaining metrics.
    const snap = snapshot({ cpuCores: 16, cpuAvg60s: 0.25, cpuUsageRatio: 0.25, cpuPercent: 25, availMemMB: 24_576, memPercent: 25, runningCount: 0, dshRunningCount: 0 });
    const fallback = deriveCapacityFromSnapshot(snap, { now: T0 });
    assert.equal(fallback.source, "snapshot-fallback");
    assert.equal(fallback.reservationIncluded, false);
    assert.equal(fallback.metrics.remainingCpuPercent, tm.remainingCpuPercent);
    assert.equal(fallback.metrics.remainingMemPercent, tm.remainingMemPercent);
    close(fallback.metrics.cpuRemainingFraction, tm.cpuRemainingFraction, 1e-9);
    close(fallback.metrics.netCpuRemaining, tm.netCpuRemaining, 1e-9);
    close(fallback.metrics.memRemainingFraction, tm.memRemainingFraction, 1e-9);
    close(fallback.metrics.netMemRemaining, tm.netMemRemaining, 1e-9);
    assert.equal(fallback.metrics.reservedCpuSegment, 0);
    assert.equal(fallback.metrics.reservedMemSegment, 0);
    const fallbackRow = buildCapacityRowModel({ view: { serverId: "srv-r190-local", label: "测试主机", status: "ready", snapshot: snap }, schedulerHost: null, now: T0 });
    assert.equal(fallbackRow.fromSnapshotFallback, true);
    assert.equal(fallbackRow.cpu.text, "75");
    assert.equal(fallbackRow.memory.text, "21.0");
    assert.equal(formatCollapsedMetric(fallbackRow).cpuRemainingPercentText, "75");
    assert.equal(formatCollapsedMetric(fallbackRow).memRemainingPercentText, "75");
  } finally {
    h.dispose();
  }
});
