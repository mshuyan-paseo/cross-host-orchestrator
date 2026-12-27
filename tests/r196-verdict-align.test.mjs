import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostLoadService, capacitySignalFromFacts } from "../server/host-load.ts";
import { createDoorbellScheduler, deriveOrchestratorHostStatus } from "../server/doorbell-scheduler.ts";
import { createListHostLoadTool } from "../server/host-load-tool.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";
import { buildCapacityHostView } from "../shared/capacity-build.ts";
import { deriveCapacityFromSnapshot } from "../shared/capacity-fallback.ts";
import { buildHostTelemetrySignal, evaluateElasticSchedule, HOST_RESERVATION_TTL_MS } from "../shared/elastic-scheduler.ts";
import { buildCapacityMetrics, classifyMemoryColor, floorOneDecimal, selectCapacityVerdict } from "../shared/capacity-verdict.ts";
import { buildCapacityRowModel, CAPACITY_DOT_SHAPES, formatCollapsedMetric } from "../client/capacity-view-model.ts";

/**
 * R196 — unified remaining-capacity colours, bars, 20s countdown and dispatch verdict.
 *
 * Single source of truth contract:
 *  - CPU remaining >=40% normal, [20%,40%) yellow, <20% red;
 *  - Memory remaining (physical available, no 3GB pre-deduction): >=40% ALWAYS normal (hard
 *    guarantee including 8/10GB hosts); below 40%: <10% or <3GB red, >=20% and >=5GB normal,
 *    otherwise yellow;
 *  - Floor display for percentages and 1-decimal GB; judge and display share exact raw precision;
 *  - Expanded bars total width = true remaining fraction; reserved gray sits inside the total
 *    (solid + reserved = total);
 *  - 20s recent-dispatch countdown never self-renews on repeated queries and clears immediately
 *    at expiry or reconciliation;
 *  - UI, list_host_load, claim:true, doorbell waitKey and recommendedOrder consume one verdict.
 */

const T0 = 1_820_000_000_000;
const EPS = 1e-9;
const iso = (ms) => new Date(ms).toISOString();

function close(actual, expected, epsilon = 1e-9, message = "") {
  assert.ok(
    typeof actual === "number" && Number.isFinite(actual) && Math.abs(actual - expected) <= epsilon,
    `${message}: expected ${expected} ±${epsilon}, got ${actual}`,
  );
}

function oracleCpuColor(rawCpuRemainingPct) {
  if (rawCpuRemainingPct + EPS >= 40) return "normal";
  if (rawCpuRemainingPct + EPS >= 20) return "yellow";
  return "red";
}

function oracleMemoryColor(availMemMB, totalMemMB) {
  const pct = (availMemMB / totalMemMB) * 100;
  if (pct + EPS >= 40) return "normal";
  const gb = availMemMB / 1024;
  if (pct + EPS < 10 || gb + EPS < 3) return "red";
  if (pct + EPS >= 20 && gb + EPS >= 5) return "normal";
  return "yellow";
}

function makeFacts(serverId, overrides = {}) {
  const totalMemMB = overrides.totalMemMB ?? 32_768;
  const availMemMB = overrides.availMemMB ?? 24_576;
  const usedMemMB = Math.max(0, totalMemMB - availMemMB);
  const cpuAvg60s = overrides.cpuAvg60s ?? 0.15;
  const cpuUsageRatio = overrides.cpuUsageRatio ?? cpuAvg60s;
  const cpuCores = overrides.cpuCores ?? 8;
  return {
    serverId,
    hostname: `${serverId}-host`,
    platform: "win32",
    cpuCores,
    cpuUsageRatio,
    cpuUsedCores: Number((cpuCores * cpuUsageRatio).toFixed(1)),
    cpuPercent: Math.round(cpuUsageRatio * 100),
    cpuReady: true,
    cpuAvg60s,
    cpuAvg60sSpanMs: 60_000,
    totalMemMB,
    availMemMB,
    usedMemMB,
    memUsageRatio: totalMemMB > 0 ? usedMemMB / totalMemMB : 0,
    memPercent: totalMemMB > 0 ? Math.round((usedMemMB / totalMemMB) * 100) : 0,
    containerCapped: false,
    capacityState: "open",
    hostRole: "interactive",
    runningCount: 0,
    dshRunningCount: 0,
    sampledAt: T0,
    ...overrides,
  };
}

function createMultiHostHarness(hostSpecs, initialNow = T0, extraSettings = {}) {
  const clock = { now: initialNow };
  const stateById = new Map(
    hostSpecs.map((spec) => [
      spec.serverId,
      {
        label: spec.label,
        online: spec.online !== false,
        facts: { ...(spec.facts ?? {}) },
        agents: [...(spec.agents ?? [])],
      },
    ]),
  );
  const settings = crossHostOrchestratorSettingsSchema.parse({
    enabled: true,
    controllerLabel: "r196-ctrl",
    targetHosts: hostSpecs.map((spec) => ({ label: spec.label, serverId: spec.serverId, os: "windows" })),
    ...extraSettings,
  });
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "ctrl-self", label: "主控本机" },
        hosts: hostSpecs.map((spec) => ({
          serverId: spec.serverId,
          label: spec.label,
          enabled: true,
          status: stateById.get(spec.serverId).online ? "online" : "offline",
        })),
      }),
      client: async (serverId) => ({
        agents: {
          list: async () => ({
            entries: stateById.get(serverId).agents.map((agent) => ({ agent })),
            pageInfo: { hasMore: false },
          }),
        },
        dispose: async () => {},
      }),
    },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
    },
  };
  const service = createHostLoadService({
    getSettings: () => settings,
    now: () => clock.now,
    getRole: () => "controller",
    readHostFacts: async ({ serverId }) => {
      const entry = stateById.get(serverId);
      const running = entry.agents.filter((a) => a.status === "running" || a.status === "initializing").length;
      return makeFacts(serverId, {
        sampledAt: clock.now,
        runningCount: running,
        dshRunningCount: 0,
        ...entry.facts,
      });
    },
  });
  const wakes = [];
  const scheduler = createDoorbellScheduler({
    service,
    now: () => clock.now,
    getRole: () => "controller",
    dataDir: null,
    setTimer: () => null,
    clearTimer: () => {},
    sendWake: async (payload) => { wakes.push(payload); },
    inspectController: async () => ({ alive: true, archived: false, status: "idle", title: "主控" }),
  });
  const tool = createListHostLoadTool({ service, scheduler });
  const ctx = (agentId = "ctrl-agent") => ({
    agent: { id: agentId, title: "主控", provider: "claude", workspaceId: null, parentAgentId: null, cwd: "E:\\", background: false, metadata: {} },
    paseo,
    signal: new AbortController().signal,
  });
  return {
    clock,
    service,
    scheduler,
    tool,
    paseo,
    wakes,
    ctx,
    setFacts: (serverId, next) => {
      Object.assign(stateById.get(serverId).facts, next);
    },
    setAgents: (serverId, next) => {
      stateById.get(serverId).agents = [...next];
    },
    runTool: async (input, agentId = "ctrl-agent") => {
      const result = await tool.execute(input, ctx(agentId));
      assert.notEqual(result.isError, true, result.text);
      return result;
    },
    view: () => scheduler.buildView(paseo),
    dispose: () => {
      scheduler.dispose();
      service.dispose();
    },
  };
}

test("R196-01 exhaustive 122,412 combinations: >=40% never turns yellow/red, bar total equals true remaining, zero contradictions", async () => {
  const judgeMod = await import("../shared/capacity-judge.ts");
  assert.equal(typeof judgeMod.judgeHostCapacity, "function");
  assert.equal(typeof judgeMod.computeCapacityBars, "function");

  const memTotalsGB = [8, 10, 12, 16, 32, 64];
  let totalCombos = 0;
  let cpuGe40Combos = 0;
  let memGe40Combos = 0;
  let contradictions = 0;
  let maxCpuBarErrPct = 0;
  let maxMemBarErrPct = 0;
  let maxMemGbBarErrPct = 0;
  const counts = { ok: 0, small_only: 0, wait: 0, red: 0 };

  for (const cpuRem of Array.from({ length: 101 }, (_, i) => i)) {
    const cpuAvg60s = (100 - cpuRem) / 100;
    for (const memRem of Array.from({ length: 101 }, (_, i) => i)) {
      for (const totalGB of memTotalsGB) {
        const totalMemMB = totalGB * 1024;
        const availMemMB = (totalMemMB * memRem) / 100;
        for (const hasRecentDispatch of [false, true]) {
          totalCombos += 1;
          // When simulating recent dispatch causing temporary insufficiency, reserve enough virtual
          // cores to drop projected remaining below 40% while keeping physical remaining intact.
          const reservedCores = hasRecentDispatch ? 6 : 0;
          const reservedMemMB = hasRecentDispatch ? 2048 : 0;
          const recentMs = hasRecentDispatch ? 20_000 : 0;
          const j = judgeMod.judgeHostCapacity({
            cpuAvg60s,
            cpuCores: 8,
            availMemMB,
            totalMemMB,
            reservedCores,
            reservedMemMB,
            recentDispatchRemainingMs: recentMs,
          });
          const expectedCpu = oracleCpuColor(cpuRem);
          const expectedMem = oracleMemoryColor(availMemMB, totalMemMB);
          if (cpuRem >= 40) {
            cpuGe40Combos += 1;
            if (j.cpuColor !== "normal") contradictions += 1;
          }
          if (memRem >= 40) {
            memGe40Combos += 1;
            if (j.memoryColor !== "normal") contradictions += 1;
          }
          if (j.cpuColor !== expectedCpu || j.memoryColor !== expectedMem) contradictions += 1;

          // Expected verdict priority: red > wait > small_only > ok.
          // With reservedCores=6 on 8 cores (75% reserved), projected CPU remaining is always <=25% <40%,
          // so hasRecentDispatch always makes recentDispatchActive=true whenever recentMs>0.
          const expectedRecentActive = hasRecentDispatch;
          let expectedCode;
          if (expectedCpu === "red" || expectedMem === "red") expectedCode = "red";
          else if (cpuRem < 30 || expectedRecentActive) expectedCode = "wait";
          else if (cpuRem < 40 || expectedMem === "yellow") expectedCode = "small_only";
          else expectedCode = "ok";
          if (j.verdictCode !== expectedCode) contradictions += 1;
          counts[j.verdictCode] += 1;

          const expectedCanDispatch = expectedCode === "ok" || expectedCode === "small_only";
          if (j.canDispatch !== expectedCanDispatch) contradictions += 1;
          if (expectedCode === "ok" && j.allowedWeights.join(",") !== "heavy,normal,light") contradictions += 1;
          if (expectedCode === "small_only" && j.allowedWeights.join(",") !== "light") contradictions += 1;
          if (!expectedCanDispatch && j.allowedWeights.length !== 0) contradictions += 1;

          // Floor display consistency.
          if (j.displayCpuPct !== cpuRem) contradictions += 1;
          if (j.displayMemPct !== memRem) contradictions += 1;
          const expectedFloorGB = Math.floor((availMemMB / 1024) * 10 + EPS) / 10;
          if (Math.abs(j.displayAvailMemGB - expectedFloorGB) > 1e-12) contradictions += 1;

          // Reason text invariants.
          if (expectedCode === "ok") {
            if (j.reasonText !== null) contradictions += 1;
          } else {
            if (!j.reasonText || j.reasonText.includes("CPU 剩余持续偏低") || j.reasonText.includes("CPU 剩余骤降") || j.reasonText.includes("可用内存接近保留线") || j.reasonText.includes("可用内存不足")) {
              contradictions += 1;
            }
            const hasCpuMention = j.reasonText.includes(`CPU 仅剩 ${cpuRem}%`);
            const hasMemMention = j.reasonText.includes(`内存仅剩 ${expectedFloorGB.toFixed(1)}GB`);
            const hasWaitMention = j.reasonText.includes("刚派出任务，约 20 秒后再看");
            if (hasCpuMention !== (expectedCpu !== "normal")) contradictions += 1;
            if (hasMemMention !== (expectedMem !== "normal")) contradictions += 1;
            if (expectedCode === "red" && hasWaitMention) contradictions += 1;
            if (expectedCode === "wait" && expectedRecentActive && !hasWaitMention) contradictions += 1;
          }

          // Bar consistency (expanded total === true remaining; solid + reserved === total).
          const bars = judgeMod.computeCapacityBars({
            cpuRatio: cpuAvg60s,
            cpuCores: 8,
            availMemMB,
            totalMemMB,
            reservedCores,
            reservedMemMB,
          });
          if (Math.abs(bars.cpuRemainingFraction - cpuRem / 100) > 1e-12) contradictions += 1;
          if (Math.abs(bars.memRemainingFraction - memRem / 100) > 1e-12) contradictions += 1;
          if (Math.abs(bars.netCpuRemaining + bars.reservedCpuSegment - bars.cpuRemainingFraction) > 1e-12) contradictions += 1;
          if (Math.abs(bars.netMemRemaining + bars.reservedMemSegment - bars.memRemainingFraction) > 1e-12) contradictions += 1;
          if (bars.netCpuRemaining < 0 || bars.reservedCpuSegment < 0 || bars.netMemRemaining < 0 || bars.reservedMemSegment < 0) contradictions += 1;
          maxCpuBarErrPct = Math.max(maxCpuBarErrPct, Math.abs(bars.cpuRemainingFraction * 100 - j.displayCpuPct));
          maxMemBarErrPct = Math.max(maxMemBarErrPct, Math.abs(bars.memRemainingFraction * 100 - j.displayMemPct));
          maxMemGbBarErrPct = Math.max(maxMemGbBarErrPct, Math.abs(bars.memRemainingFraction * 100 - (j.displayAvailMemGB / totalGB) * 100));
        }
      }
    }
  }

  assert.equal(totalCombos, 122_412, "exact 101 x 101 x 6 x 2 exhaustive matrix");
  assert.equal(cpuGe40Combos, 73_932);
  assert.equal(memGe40Combos, 73_932);
  assert.equal(contradictions, 0, "zero contradictions across all 122,412 combinations");
  assert.ok(maxCpuBarErrPct < 1e-9, `CPU bar vs floor pct error ${maxCpuBarErrPct}`);
  assert.ok(maxMemBarErrPct < 1e-9, `Mem bar vs floor pct error ${maxMemBarErrPct}`);
  assert.ok(maxMemGbBarErrPct <= 1.0 + 1e-9, `Mem bar vs 1-decimal floor GB error ${maxMemGbBarErrPct}`);
  assert.deepEqual(counts, { red: 45_624, wait: 43_134, small_only: 8_400, ok: 25_254 });
});

test("R196-02 floor boundaries and unified raw precision: never show 40% yellow or 3.0GB red; small-memory >=40% always normal", () => {
  // CPU 39.6% remaining (cpuAvg60s = 0.604) must NOT round to 0.60/40% in signal or UI.
  const facts396 = makeFacts("srv-396", { cpuAvg60s: 0.604, cpuUsageRatio: 0.604, totalMemMB: 32_768, availMemMB: 24_576 });
  const sig396 = capacitySignalFromFacts(facts396, "srv-396");
  assert.equal(sig396.cpuAvg60s, 0.604, "signal keeps raw 60s precision instead of 2-decimal rounding");
  assert.equal(sig396.totalMemMB, 32_768, "signal carries totalMemMB for percentage memory evaluation");
  const view396 = deriveCapacityFromSnapshot(facts396, { now: T0 });
  assert.equal(view396.metrics.remainingCpuPercent, 39, "39.6% floors to 39%");
  assert.equal(view396.verdict.code, "small_only");
  assert.equal(view396.verdict.cpuColor, "yellow");
  assert.equal(view396.verdict.reasonText, "CPU 仅剩 39%");

  // CPU 39.9% remaining (cpuAvg60s = 0.601) floors to 39% yellow.
  const view399 = deriveCapacityFromSnapshot(makeFacts("srv-399", { cpuAvg60s: 0.601, totalMemMB: 32_768, availMemMB: 24_576 }), { now: T0 });
  assert.equal(view399.metrics.remainingCpuPercent, 39);
  assert.equal(view399.verdict.code, "small_only");
  assert.equal(view399.verdict.cpuColor, "yellow");
  assert.equal(view399.verdict.reasonText, "CPU 仅剩 39%");

  // CPU 40.0% remaining (cpuAvg60s = 0.60) is normal & ok.
  const view400 = deriveCapacityFromSnapshot(makeFacts("srv-400", { cpuAvg60s: 0.60, totalMemMB: 32_768, availMemMB: 24_576 }), { now: T0 });
  assert.equal(view400.metrics.remainingCpuPercent, 40);
  assert.equal(view400.verdict.code, "ok");
  assert.equal(view400.verdict.cpuColor, "normal");

  // CPU 19.6% remaining (cpuAvg60s = 0.804) floors to 19% red.
  const view196 = deriveCapacityFromSnapshot(makeFacts("srv-196", { cpuAvg60s: 0.804, totalMemMB: 32_768, availMemMB: 24_576 }), { now: T0 });
  assert.equal(view196.metrics.remainingCpuPercent, 19);
  assert.equal(view196.verdict.code, "red");
  assert.equal(view196.verdict.cpuColor, "red");
  assert.equal(view196.verdict.reasonText, "CPU 仅剩 19%");

  // Memory 2.99GB on 16GB host floors to 2.9GB and is red.
  const snap299 = makeFacts("srv-299", { cpuAvg60s: 0.15, totalMemMB: 16_384, availMemMB: 3_062 }); // 2.990234GB
  const view299 = deriveCapacityFromSnapshot(snap299, { now: T0 });
  const row299 = buildCapacityRowModel({ view: { serverId: "srv-299", label: "M299", status: "ready", snapshot: snap299 }, now: T0 });
  assert.equal(row299.memory.text, "2.9", "2.99GB floors to 2.9GB (never 3.0GB while red)");
  assert.equal(view299.verdict.code, "red");
  assert.equal(view299.verdict.memoryColor, "red");
  assert.equal(view299.verdict.reasonText, "内存仅剩 2.9GB");

  // H12: 10GB total, 4.90GB physical available (49.0%) => >=40% ALWAYS normal, ok, no reason.
  const snapH12 = makeFacts("srv-h12", { cpuAvg60s: 0.15, totalMemMB: 10_240, availMemMB: 5_018 });
  const viewH12 = deriveCapacityFromSnapshot(snapH12, { now: T0 });
  const rowH12 = buildCapacityRowModel({ view: { serverId: "srv-h12", label: "H12", status: "ready", snapshot: snapH12 }, now: T0 });
  assert.equal(viewH12.verdict.code, "ok");
  assert.equal(viewH12.verdict.memoryColor, "normal");
  assert.equal(viewH12.verdict.reasonText, null);
  assert.equal(rowH12.memory.text, "4.9");
  assert.equal(rowH12.memory.colorRole, "neutral");
  assert.equal(viewH12.metrics.remainingMemPercent, 49);

  // 10GB total, 3.99GB physical available (39.9%) => floors to 39% / 3.9GB, yellow, small_only.
  const snap399m = makeFacts("srv-399m", { cpuAvg60s: 0.15, totalMemMB: 10_240, availMemMB: 4_086 });
  const view399m = deriveCapacityFromSnapshot(snap399m, { now: T0 });
  const row399m = buildCapacityRowModel({ view: { serverId: "srv-399m", label: "M399", status: "ready", snapshot: snap399m }, now: T0 });
  assert.equal(view399m.metrics.remainingMemPercent, 39);
  assert.equal(row399m.memory.text, "3.9");
  assert.equal(view399m.verdict.code, "small_only");
  assert.equal(view399m.verdict.memoryColor, "yellow");
  assert.equal(view399m.verdict.reasonText, "内存仅剩 3.9GB");

  // H8: 32GB total, 4916MB (~4.80GB, 15.0%) => yellow, small_only, 内存仅剩 4.8GB.
  const snapH8 = makeFacts("srv-h8", { cpuAvg60s: 0.15, totalMemMB: 32_768, availMemMB: 4_916 });
  const viewH8 = deriveCapacityFromSnapshot(snapH8, { now: T0 });
  const rowH8 = buildCapacityRowModel({ view: { serverId: "srv-h8", label: "H8", status: "ready", snapshot: snapH8 }, now: T0 });
  assert.equal(viewH8.verdict.code, "small_only");
  assert.equal(viewH8.verdict.memoryColor, "yellow");
  assert.equal(rowH8.memory.text, "4.8");
  assert.equal(viewH8.verdict.reasonText, "内存仅剩 4.8GB");

  // 64GB total, 20% = 12.8GB => normal & ok; 8GB total, 35% = 2.8GB => red.
  const view64 = deriveCapacityFromSnapshot(makeFacts("srv-64", { cpuAvg60s: 0.15, totalMemMB: 65_536, availMemMB: 13_108 }), { now: T0 });
  assert.equal(view64.verdict.code, "ok");
  assert.equal(view64.verdict.memoryColor, "normal");
  const view8 = deriveCapacityFromSnapshot(makeFacts("srv-8", { cpuAvg60s: 0.15, totalMemMB: 8_192, availMemMB: 2_868 }), { now: T0 });
  assert.equal(view8.verdict.code, "red");
  assert.equal(view8.verdict.memoryColor, "red");
  assert.equal(view8.verdict.reasonText, "内存仅剩 2.8GB");
  // Floor check: 2867MB = 2.7998GB floors to 2.7GB (never rounds up to 2.8GB).
  const view8Floor = deriveCapacityFromSnapshot(makeFacts("srv-8f", { cpuAvg60s: 0.15, totalMemMB: 8_192, availMemMB: 2_867 }), { now: T0 });
  assert.equal(view8Floor.verdict.reasonText, "内存仅剩 2.7GB");
});

test("R196-03 expanded bar total equals true remaining and reserved sits inside total; collapsed height matches floor numbers", () => {
  // H5: CPU 35% remaining => bar total = 0.35 (never nearly empty by old admit-line scale).
  const snapH5 = makeFacts("srv-h5", { cpuCores: 8, cpuAvg60s: 0.65, totalMemMB: 32_768, availMemMB: 24_576 });
  const viewH5 = deriveCapacityFromSnapshot(snapH5, { now: T0 });
  close(viewH5.metrics.cpuRemainingFraction, 0.35, 1e-9, "H5 CPU bar total = 35%");
  close(viewH5.metrics.netCpuRemaining, 0.35, 1e-9);
  assert.equal(viewH5.metrics.reservedCpuSegment, 0);
  close(viewH5.metrics.memRemainingFraction, 0.75, 1e-9, "H5 mem bar total = 75%");
  const rowH5 = buildCapacityRowModel({ view: { serverId: "srv-h5", label: "H5", status: "ready", snapshot: snapH5 }, now: T0 });
  assert.equal(formatCollapsedMetric(rowH5).cpuRemainingPercent, 35);
  assert.equal(formatCollapsedMetric(rowH5).memRemainingPercent, 75);

  // H6: CPU 25% remaining => bar total = 0.25 (never empty!).
  const snapH6 = makeFacts("srv-h6", { cpuCores: 8, cpuAvg60s: 0.75, totalMemMB: 32_768, availMemMB: 24_576 });
  const viewH6 = deriveCapacityFromSnapshot(snapH6, { now: T0 });
  close(viewH6.metrics.cpuRemainingFraction, 0.25, 1e-9, "H6 CPU bar total = 25%");
  assert.equal(viewH6.verdict.code, "wait");
  assert.equal(viewH6.verdict.cpuColor, "yellow");
  assert.equal(viewH6.verdict.reasonText, "CPU 仅剩 25%");

  // H3: CPU 65% remaining on 8 cores + 3 reserved cores (37.5%), Mem 75% on 32GB + 3072MB reserved (9.375%).
  const h3Verdict = selectCapacityVerdict({
    evaluations: {
      heavy: { admitted: false, elasticState: "warming", reason: "刚派出任务，约 20 秒后再看", cpuCores: 8, cpuAvg60s: 0.35, availMemMB: 24_576, totalMemMB: 32_768, pendingReservationCores: 3, pendingBufferMB: 3072, verdictCode: "wait", cpuColor: "normal", memoryColor: "normal", recentDispatchRemainingMs: 20_000 },
      normal: { admitted: false, elasticState: "warming", reason: "刚派出任务，约 20 秒后再看", cpuCores: 8, cpuAvg60s: 0.35, availMemMB: 24_576, totalMemMB: 32_768, pendingReservationCores: 3, pendingBufferMB: 3072, verdictCode: "wait", cpuColor: "normal", memoryColor: "normal", recentDispatchRemainingMs: 20_000 },
      light: { admitted: false, elasticState: "warming", reason: "刚派出任务，约 20 秒后再看", cpuCores: 8, cpuAvg60s: 0.35, availMemMB: 24_576, totalMemMB: 32_768, pendingReservationCores: 3, pendingBufferMB: 3072, verdictCode: "wait", cpuColor: "normal", memoryColor: "normal", recentDispatchRemainingMs: 20_000 },
    },
  });
  const h3Metrics = buildCapacityMetrics({ role: "interactive", cpuCores: 8, cpuAvg60s: 0.35, totalMemMB: 32_768, availMemMB: 24_576 }, h3Verdict);
  close(h3Metrics.cpuRemainingFraction, 0.65, 1e-9, "H3 CPU total = 65%");
  close(h3Metrics.reservedCpuSegment, 0.375, 1e-9, "H3 CPU reserved = 3/8 = 37.5%");
  close(h3Metrics.netCpuRemaining, 0.275, 1e-9, "H3 CPU solid = 27.5%");
  close(h3Metrics.netCpuRemaining + h3Metrics.reservedCpuSegment, h3Metrics.cpuRemainingFraction, 1e-12);
  close(h3Metrics.memRemainingFraction, 0.75, 1e-9, "H3 mem total = 75%");
  close(h3Metrics.reservedMemSegment, 3072 / 32_768, 1e-9, "H3 mem reserved = 9.375%");
  close(h3Metrics.netMemRemaining, 0.75 - 3072 / 32_768, 1e-9, "H3 mem solid = 65.625%");
  close(h3Metrics.netMemRemaining + h3Metrics.reservedMemSegment, h3Metrics.memRemainingFraction, 1e-12);

  // Over-reserved: CPU remaining 10%, reserved 4/8 cores (50%) => total stays 10%, solid=0, reserved=10%.
  const overVerdict = { ...h3Verdict, reservedCores: 4, reservedMemMB: 16_384 };
  const overMetrics = buildCapacityMetrics({ role: "interactive", cpuCores: 8, cpuAvg60s: 0.90, totalMemMB: 32_768, availMemMB: 3_277 }, overVerdict);
  close(overMetrics.cpuRemainingFraction, 0.10, 1e-9);
  assert.equal(overMetrics.netCpuRemaining, 0);
  close(overMetrics.reservedCpuSegment, 0.10, 1e-9);
  close(overMetrics.memRemainingFraction, 3_277 / 32_768, 1e-9);
  assert.equal(overMetrics.netMemRemaining, 0);
  close(overMetrics.reservedMemSegment, overMetrics.memRemainingFraction, 1e-9);
});

test("R196-04 20s cooldown counts down from real dispatch time, never self-renews on repeated queries, and clears at 20s or retirement", async () => {
  const h = createMultiHostHarness([
    { serverId: "srv-h3", label: "H3", facts: { cpuCores: 8, cpuAvg60s: 0.35, cpuUsageRatio: 0.35, totalMemMB: 32_768, availMemMB: 24_576 } },
  ]);
  try {
    // Initial snapshot: H3 starts as H2 (65% CPU remaining, 24GB/32GB mem) => ok.
    const s0 = await h.runTool({ weight: "heavy" });
    assert.equal(s0.structuredContent.hosts[0].capacity.verdict.code, "ok");

    // Claim 3 heavy tasks at T0 => 3 reserved cores (37.5%), net CPU 27.5% < 40% => enters temporary wait.
    for (let i = 0; i < 3; i += 1) {
      const claim = h.service.tryClaimDispatch("srv-h3", "heavy");
      assert.equal(claim.granted, true, `claim #${i + 1} should succeed: ${claim.reason}`);
    }
    const denied4 = h.service.tryClaimDispatch("srv-h3", "heavy");
    assert.equal(denied4.granted, false, "4th claim is blocked by 20s temporary insufficiency");
    assert.equal(denied4.reason, "刚派出任务，约 20 秒后再看");

    // Repeated queries across the 20s window must count down strictly without self-renewing back to 20s.
    const checkpoints = [
      [0, "刚派出任务，约 20 秒后再看"],
      [4_000, "刚派出任务，约 16 秒后再看"],
      [4_999, "刚派出任务，约 16 秒后再看"],
      [5_000, "刚派出任务，约 15 秒后再看"],
      [15_000, "刚派出任务，约 5 秒后再看"],
      [19_000, "刚派出任务，约 1 秒后再看"],
      [19_999, "刚派出任务，约 1 秒后再看"],
    ];
    for (const [elapsed, expectedReason] of checkpoints) {
      h.clock.now = T0 + elapsed;
      const snap = (await h.runTool({ weight: "heavy" })).structuredContent;
      const view = await h.view();
      const host = snap.hosts[0];
      const vHost = view.hosts[0];
      assert.equal(host.admitted, false, `elapsed=${elapsed}ms must not admit`);
      assert.equal(host.capacity.verdict.code, "wait", `elapsed=${elapsed}ms verdict wait`);
      assert.equal(host.capacity.verdict.cpuColor, "normal", `elapsed=${elapsed}ms CPU stays neutral`);
      assert.equal(host.capacity.verdict.memoryColor, "normal", `elapsed=${elapsed}ms mem stays neutral`);
      assert.equal(host.capacity.verdict.reasonText, expectedReason, `elapsed=${elapsed}ms tool reason`);
      assert.equal(vHost.capacity.verdict.reasonText, expectedReason, `elapsed=${elapsed}ms view reason`);
      assert.equal(host.reason, expectedReason, `elapsed=${elapsed}ms raw engine reason matches`);
    }

    // At exactly T0 + 20_000ms, the 20s reservations expire and cooldown ends immediately.
    h.clock.now = T0 + HOST_RESERVATION_TTL_MS;
    const expiredSnap = (await h.runTool({ weight: "heavy" })).structuredContent;
    const expiredView = await h.view();
    assert.equal(expiredSnap.hosts[0].admitted, true, "at 20s host immediately admits again");
    assert.equal(expiredSnap.hosts[0].capacity.verdict.code, "ok");
    assert.equal(expiredSnap.hosts[0].capacity.verdict.reasonText, null);
    assert.equal(expiredView.hosts[0].capacity.metrics.reservedCpuSegment, 0, "gray segment disappears at expiry");
    assert.equal(expiredView.hosts[0].capacity.metrics.reservedMemSegment, 0);

    // B-02 Phase 2: claim 3 heavy tasks then retire them 1-to-1 via setAgents while still in 0~20s warmup.
    // The UI gray reservation segment must stay non-zero and decay linearly alongside evaluateHost, then hit 0 at 20s.
    const T1 = T0 + 30_000;
    h.clock.now = T1;
    await h.runTool({ weight: "heavy" });
    for (let i = 0; i < 3; i += 1) {
      const claim = h.service.tryClaimDispatch("srv-h3", "heavy");
      assert.equal(claim.granted, true, `T1 claim #${i + 1} should succeed`);
    }
    h.setAgents("srv-h3", [
      { id: "run-1", status: "running", provider: "claude", labels: { "paseo.task-weight": "heavy" }, createdAt: iso(T1 + 1_000), updatedAt: iso(T1 + 1_000) },
      { id: "run-2", status: "running", provider: "claude", labels: { "paseo.task-weight": "heavy" }, createdAt: iso(T1 + 1_000), updatedAt: iso(T1 + 1_000) },
      { id: "run-3", status: "running", provider: "claude", labels: { "paseo.task-weight": "heavy" }, createdAt: iso(T1 + 1_000), updatedAt: iso(T1 + 1_000) },
    ]);
    // Observe at T1 + 2s: all 3 local claims retired 1-to-1 (pendingBufferMB === 0), running warmup served 2s (w=0.9) => 2.7 cores / 2764.8 MB!
    h.clock.now = T1 + 2_000;
    const retired2Snap = (await h.runTool({ weight: "heavy" })).structuredContent;
    const retired2View = await h.view();
    const r2Host = retired2Snap.hosts[0];
    const r2Metrics = retired2View.hosts[0].capacity.metrics;
    assert.equal(r2Host.capacity.evaluations.heavy.pendingBufferMB, 0, "local claims retired 1-to-1");
    assert.equal(r2Host.capacity.verdict.code, "wait", "still in 20s temporary insufficiency after retirement");
    close(r2Host.capacity.verdict.reservedCores, 2.7, 1e-6, "B-02 retired 2s reservedCores decays linearly");
    close(r2Host.capacity.verdict.reservedMemMB, 2764.8, 1e-6, "B-02 retired 2s reservedMemMB decays linearly");
    close(r2Metrics.reservedCpuSegment, 2.7 / 8, 1e-6, "B-02 retired 2s gray CPU segment stays visible");
    close(r2Metrics.reservedMemSegment, 2764.8 / 32_768, 1e-6, "B-02 retired 2s gray mem segment stays visible");
    close(r2Metrics.netCpuRemaining + r2Metrics.reservedCpuSegment, r2Metrics.cpuRemainingFraction, 1e-9, "solid + gray === total");
    close(r2Metrics.netMemRemaining + r2Metrics.reservedMemSegment, r2Metrics.memRemainingFraction, 1e-9, "mem solid + gray === total");

    // At T1 + 10s: served 10s (w=0.5) => 1.5 cores / 1536 MB (still decaying smoothly, strictly smaller than at 2s).
    h.clock.now = T1 + 10_000;
    const retired10View = await h.view();
    const r10Metrics = retired10View.hosts[0].capacity.metrics;
    close(retired10View.hosts[0].capacity.verdict.reservedCores, 1.5, 1e-6, "B-02 retired 10s reservedCores");
    close(retired10View.hosts[0].capacity.verdict.reservedMemMB, 1536, 1e-6, "B-02 retired 10s reservedMemMB");
    assert.ok(r10Metrics.reservedCpuSegment > 0 && r10Metrics.reservedCpuSegment < r2Metrics.reservedCpuSegment, "gray CPU segment decays monotonically");
    assert.ok(r10Metrics.reservedMemSegment > 0 && r10Metrics.reservedMemSegment < r2Metrics.reservedMemSegment, "gray mem segment decays monotonically");

    // At T1 + 20s: warmup complete => active reservations and gray segments hit 0 and host immediately recovers to ok.
    h.clock.now = T1 + HOST_RESERVATION_TTL_MS;
    const retired20Snap = (await h.runTool({ weight: "heavy" })).structuredContent;
    const retired20View = await h.view();
    assert.equal(retired20Snap.hosts[0].admitted, true, "at 20s post-retirement host immediately admits again");
    assert.equal(retired20Snap.hosts[0].capacity.verdict.code, "ok");
    assert.equal(retired20View.hosts[0].capacity.verdict.reservedCores, 0);
    assert.equal(retired20View.hosts[0].capacity.verdict.reservedMemMB, 0);
    assert.equal(retired20View.hosts[0].capacity.metrics.reservedCpuSegment, 0);
    assert.equal(retired20View.hosts[0].capacity.metrics.reservedMemSegment, 0);

    // B-02 Phase 3: direct dispatch WITHOUT claim:true also surfaces linear-decaying gray reservation and clears at 20s.
    const T2 = T1 + 30_000;
    h.clock.now = T2;
    h.setAgents("srv-h3", [
      { id: "direct-1", status: "running", provider: "claude", labels: { "paseo.task-weight": "heavy" }, createdAt: iso(T2), updatedAt: iso(T2) },
      { id: "direct-2", status: "running", provider: "claude", labels: { "paseo.task-weight": "heavy" }, createdAt: iso(T2), updatedAt: iso(T2) },
      { id: "direct-3", status: "running", provider: "claude", labels: { "paseo.task-weight": "heavy" }, createdAt: iso(T2), updatedAt: iso(T2) },
    ]);
    const direct0View = await h.view();
    assert.equal(direct0View.hosts[0].capacity.verdict.code, "wait", "direct dispatch without claim still enters temporary wait");
    close(direct0View.hosts[0].capacity.verdict.reservedCores, 3, 1e-6, "direct dispatch T2+0s reservedCores");
    close(direct0View.hosts[0].capacity.metrics.reservedCpuSegment, 3 / 8, 1e-6, "direct dispatch T2+0s gray CPU segment");
    h.clock.now = T2 + 5_000;
    const direct5View = await h.view();
    close(direct5View.hosts[0].capacity.verdict.reservedCores, 2.25, 1e-6, "direct dispatch T2+5s decays linearly");
    close(direct5View.hosts[0].capacity.metrics.reservedCpuSegment, 2.25 / 8, 1e-6, "direct dispatch T2+5s gray CPU segment decays");
    h.clock.now = T2 + HOST_RESERVATION_TTL_MS;
    const direct20View = await h.view();
    assert.equal(direct20View.hosts[0].capacity.verdict.code, "ok");
    assert.equal(direct20View.hosts[0].capacity.verdict.reservedCores, 0);
    assert.equal(direct20View.hosts[0].capacity.metrics.reservedCpuSegment, 0);

    // B-02 Phase 4: static mock without timestamps (observedRemainingMs === 0) must NEVER draw bogus gray segments.
    const staticHost = {
      serverId: "srv-static",
      label: "Static",
      online: true,
      reachable: true,
      status: "ok",
      runningCount: 1,
      running: ["heavy"],
      sessions: [],
      requireAuthoritativeTelemetry: true,
      telemetry: buildHostTelemetrySignal({
        serverId: "srv-static",
        state: "open",
        role: "interactive",
        cpuCores: 8,
        cpuAvg60s: 0.2,
        availMemMB: 24_576,
        totalMemMB: 32_768,
        sampledAt: T2,
      }),
    };
    const staticEvals = {
      heavy: evaluateElasticSchedule({ hosts: [staticHost], now: T2, taskWeight: "heavy" }).hosts[0],
      normal: evaluateElasticSchedule({ hosts: [staticHost], now: T2, taskWeight: "normal" }).hosts[0],
      light: evaluateElasticSchedule({ hosts: [staticHost], now: T2, taskWeight: "light" }).hosts[0],
    };
    const staticView = buildCapacityHostView({
      evaluations: staticEvals,
      facts: { role: "interactive", cpuCores: 8, cpuAvg60s: 0.2, totalMemMB: 32_768, availMemMB: 24_576, cpuAvg60sSpanMs: 60_000 },
    });
    assert.equal(staticView.verdict.reservedCores, 0, "static mock without timestamps must not draw reservedCores");
    assert.equal(staticView.verdict.reservedMemMB, 0, "static mock without timestamps must not draw reservedMemMB");
    assert.equal(staticView.metrics.reservedCpuSegment, 0, "static mock without timestamps must not draw gray CPU bar");
    assert.equal(staticView.metrics.reservedMemSegment, 0, "static mock without timestamps must not draw gray mem bar");
  } finally {
    h.dispose();
  }
});

test("R196-05 true-remaining-only colours: 5s burst does not colour/block; CPU yellow + mem red do not bleed; paused & backing_off keep real colours", async () => {
  const errTime = T0 - 10_000;
  const h = createMultiHostHarness([
    { serverId: "srv-h4", label: "H4", facts: { cpuCores: 16, cpuAvg60s: 0.43, cpuUsageRatio: 0.90, totalMemMB: 32_768, availMemMB: 24_576 } },
    { serverId: "srv-mix", label: "Mix", facts: { cpuCores: 8, cpuAvg60s: 0.65, cpuUsageRatio: 0.65, totalMemMB: 8_192, availMemMB: 2_868 } },
    { serverId: "srv-h9", label: "H9", facts: { cpuCores: 8, cpuAvg60s: 0.65, cpuUsageRatio: 0.65, totalMemMB: 32_768, availMemMB: 24_576, capacityState: "paused" } },
    {
      serverId: "srv-h11",
      label: "H11",
      facts: { cpuCores: 8, cpuAvg60s: 0.65, cpuUsageRatio: 0.65, totalMemMB: 32_768, availMemMB: 24_576 },
      agents: [{ id: "err-1", status: "error", provider: "claude", labels: {}, createdAt: iso(errTime), updatedAt: iso(errTime), lastError: "429 rate limited" }],
    },
  ]);
  try {
    const view = await h.view();
    const byId = new Map(view.hosts.map((entry) => [entry.serverId, entry]));

    // H4: 60s avg 43% used (57% rem), 5s burst 90% used (10% rem) => ok, neutral, no arrow, a11y keeps instantaneous 10%.
    const rowH4 = buildCapacityRowModel({ view: { serverId: "srv-h4", label: "H4", status: "ready" }, schedulerHost: byId.get("srv-h4"), now: T0 });
    assert.equal(rowH4.verdict.code, "ok");
    assert.equal(rowH4.verdict.label, "可承接");
    assert.equal(rowH4.verdict.reasonText, null);
    assert.equal(rowH4.cpu.text, "57");
    assert.equal(rowH4.cpu.colorRole, "neutral");
    assert.equal(rowH4.cpu.arrow, false, "5s burst never shows ↓ arrow");
    assert.ok(rowH4.accessibilityLabel.includes("瞬时 CPU 剩余 10%"), rowH4.accessibilityLabel);

    // Mix: CPU 35% (yellow) + 8GB mem 2.8GB (red) => verdict red, CPU stays warning (NOT danger!), mem is danger.
    const rowMix = buildCapacityRowModel({ view: { serverId: "srv-mix", label: "Mix", status: "ready" }, schedulerHost: byId.get("srv-mix"), now: T0 });
    assert.equal(rowMix.verdict.code, "red");
    assert.equal(rowMix.verdict.tone, "danger");
    assert.equal(rowMix.cpu.colorRole, "warning", "CPU yellow must NOT bleed into red when memory is red");
    assert.equal(rowMix.memory.colorRole, "danger");
    assert.equal(rowMix.verdict.reasonText, "CPU 仅剩 35%；内存仅剩 2.8GB");

    // H9: paused with real CPU 35% yellow, mem 24.0GB normal.
    const rowH9 = buildCapacityRowModel({ view: { serverId: "srv-h9", label: "H9", status: "ready" }, schedulerHost: byId.get("srv-h9"), now: T0 });
    assert.equal(rowH9.verdict.code, "paused");
    assert.equal(rowH9.verdict.label, "已暂停接单");
    assert.equal(rowH9.verdict.reasonText, "已暂停接单，暂不派发新任务");
    assert.equal(rowH9.cpu.colorRole, "warning", "paused host still colours CPU by true remaining");
    assert.equal(rowH9.memory.colorRole, "neutral");

    // H11: backing_off with real CPU 35% yellow, mem 24.0GB normal; status is 退避中 (warning hollow-circle).
    const rowH11 = buildCapacityRowModel({ view: { serverId: "srv-h11", label: "H11", status: "ready" }, schedulerHost: byId.get("srv-h11"), now: T0 });
    assert.equal(rowH11.verdict.code, "backing_off");
    assert.equal(rowH11.verdict.label, "退避中");
    assert.equal(rowH11.verdict.tone, "warning");
    assert.equal(rowH11.dotShape, CAPACITY_DOT_SHAPES.backing_off);
    assert.equal(rowH11.dotShape, "hollow-circle");
    assert.equal(rowH11.verdict.reasonText, "上次任务异常，正在退避");
    assert.equal(rowH11.cpu.colorRole, "warning");
    assert.equal(rowH11.memory.colorRole, "neutral");
  } finally {
    h.dispose();
  }
});

test("R196-06 single verdict authority across UI, list_host_load, claim:true, doorbell waitKey and recommendedOrder", async () => {
  const errTime = T0 - 10_000;
  const h = createMultiHostHarness([
    { serverId: "srv-ok", label: "H1-正常", facts: { cpuCores: 8, cpuAvg60s: 0.15, totalMemMB: 32_768, availMemMB: 24_576 } },
    { serverId: "srv-small", label: "H5-仅小任务", facts: { cpuCores: 8, cpuAvg60s: 0.65, totalMemMB: 32_768, availMemMB: 24_576 } },
    { serverId: "srv-wait", label: "H6-稍后再派", facts: { cpuCores: 8, cpuAvg60s: 0.75, totalMemMB: 32_768, availMemMB: 24_576 } },
    { serverId: "srv-red", label: "H7-不可承接", facts: { cpuCores: 8, cpuAvg60s: 0.86, totalMemMB: 32_768, availMemMB: 24_576 } },
    { serverId: "srv-mem-small", label: "H8-内存黄", facts: { cpuCores: 8, cpuAvg60s: 0.15, totalMemMB: 32_768, availMemMB: 4_916 } },
    { serverId: "srv-h12", label: "H12-10G正常", facts: { cpuCores: 8, cpuAvg60s: 0.15, totalMemMB: 10_240, availMemMB: 5_018 } },
    { serverId: "srv-pause", label: "H9-暂停", facts: { cpuCores: 8, cpuAvg60s: 0.15, totalMemMB: 32_768, availMemMB: 24_576, capacityState: "paused" } },
    {
      serverId: "srv-backoff",
      label: "H11-退避",
      facts: { cpuCores: 8, cpuAvg60s: 0.15, totalMemMB: 32_768, availMemMB: 24_576 },
      agents: [{ id: "e-1", status: "error", provider: "claude", labels: {}, createdAt: iso(errTime), updatedAt: iso(errTime), lastError: "timeout" }],
    },
  ]);
  try {
    const heavySnap = (await h.runTool({ weight: "heavy" })).structuredContent;
    const normalSnap = (await h.runTool({ weight: "normal" })).structuredContent;
    const lightSnap = (await h.runTool({ weight: "light" })).structuredContent;
    const view = await h.view();

    // Heavy and normal admit ONLY ok hosts (srv-ok, srv-h12).
    assert.deepEqual(
      [...heavySnap.recommendedOrder.map((e) => e.serverId)].sort(),
      ["srv-h12", "srv-ok"],
    );
    assert.deepEqual(
      [...normalSnap.recommendedOrder.map((e) => e.serverId)].sort(),
      ["srv-h12", "srv-ok"],
    );
    // Light admits ok hosts FIRST, then small_only hosts (srv-small, srv-mem-small); NEVER wait/red/paused/backoff.
    const lightOrder = lightSnap.recommendedOrder.map((e) => e.serverId);
    assert.deepEqual([...lightOrder].sort(), ["srv-h12", "srv-mem-small", "srv-ok", "srv-small"]);
    assert.ok(
      lightOrder.indexOf("srv-ok") < lightOrder.indexOf("srv-small") &&
      lightOrder.indexOf("srv-h12") < lightOrder.indexOf("srv-small"),
      `ok hosts must rank ahead of small_only hosts for light tasks: ${lightOrder.join(",")}`,
    );

    // Zero occurrences of old misleading reason wording anywhere in tool or view.
    for (const host of [...heavySnap.hosts, ...lightSnap.hosts]) {
      assert.equal(String(host.reason ?? "").includes("CPU 剩余持续偏低"), false);
      assert.equal(String(host.capacity?.verdict?.reasonText ?? "").includes("CPU 剩余持续偏低"), false);
    }

    // View and tool capacity match byte-for-byte for every host.
    const toolCapById = new Map(heavySnap.hosts.map((entry) => [entry.serverId, entry.capacity]));
    for (const vHost of view.hosts) {
      assert.deepEqual(vHost.capacity, toolCapById.get(vHost.serverId), `${vHost.serverId} view capacity === tool capacity`);
      const status = deriveOrchestratorHostStatus(heavySnap.hosts.find((x) => x.serverId === vHost.serverId), { isController: false });
      assert.ok(status.statusText.startsWith(vHost.capacity.verdict.label), `${vHost.serverId} statusText=${status.statusText} vs label=${vHost.capacity.verdict.label}`);
    }

    // Claim alignment: small_only refuses heavy/normal and grants light; wait/red/paused/backoff refuse all.
    assert.equal(h.service.tryClaimDispatch("srv-small", "heavy").granted, false);
    assert.equal(h.service.tryClaimDispatch("srv-small", "normal").granted, false);
    assert.equal(h.service.tryClaimDispatch("srv-small", "light").granted, true);
    for (const blockedId of ["srv-wait", "srv-red", "srv-pause", "srv-backoff"]) {
      for (const w of ["heavy", "normal", "light"]) {
        assert.equal(h.service.tryClaimDispatch(blockedId, w).granted, false, `${blockedId} must refuse ${w}`);
      }
    }

    // Doorbell alignment: arm a heavy bell scoped to srv-small (small_only) and srv-wait (wait).
    // Neither can accept heavy => bell MUST arm (not_needed=false) and NEVER fire on beats.
    const armHeavy = await h.runTool({
      weight: "heavy",
      hostPolicy: { include: ["srv-small", "srv-wait"] },
      waitKey: "r196-heavy",
      waitLabel: "等重任务空位",
    });
    assert.equal(armHeavy.structuredContent.doorbell.action, "armed");
    await h.scheduler.beat(h.paseo);
    await h.scheduler.beat(h.paseo);
    assert.equal(h.wakes.length, 0, "doorbell must NOT fire for heavy on small_only or wait hosts");

    // Arm a light bell scoped to srv-wait (wait) => arms; once srv-wait recovers to 35% (small_only), light bell fires.
    const armLight = await h.runTool({
      weight: "light",
      hostPolicy: { include: ["srv-wait"] },
      waitKey: "r196-light",
      waitLabel: "等小任务空位",
    }, "ctrl-light");
    assert.equal(armLight.structuredContent.doorbell.action, "armed");
    h.scheduler.noteControllerTurnEnded("ctrl-light");
    h.setFacts("srv-wait", { cpuAvg60s: 0.65, cpuUsageRatio: 0.65 });
    h.clock.now = T0 + 3_000;
    await h.scheduler.beat(h.paseo);
    h.clock.now = T0 + 6_000;
    await h.scheduler.beat(h.paseo);
    assert.equal(h.wakes.length, 1, "light doorbell fires once srv-wait enters small_only (light admitted)");
    assert.equal(h.wakes[0].controllerAgentId, "ctrl-light");
    assert.deepEqual(h.wakes[0].waitKeys, ["r196-light"]);
  } finally {
    h.dispose();
  }
});

test("R196-07 B-01 preferredTargetHost cannot let yellow small_only jump ahead of green ok host for light dispatch and claim", async () => {
  // Case A: preferred host has CPU 35% remaining (yellow small_only), peer has CPU 75% remaining (green ok).
  const hCpu = createMultiHostHarness(
    [
      { serverId: "srv-pref", label: "首选机-CPU黄", facts: { cpuCores: 8, cpuAvg60s: 0.65, totalMemMB: 32_768, availMemMB: 24_576 } },
      { serverId: "srv-green", label: "绿色机-可承接", facts: { cpuCores: 8, cpuAvg60s: 0.25, totalMemMB: 32_768, availMemMB: 24_576 } },
    ],
    T0,
    { preferredTargetHost: "srv-pref" },
  );
  try {
    const res = (await hCpu.runTool({ weight: "light", claim: true })).structuredContent;
    assert.equal(res.recommendedOrder[0].serverId, "srv-green", "green ok must rank ahead of yellow small_only preferred host (CPU)");
    assert.equal(res.recommendedOrder[1].serverId, "srv-pref");
    assert.equal(res.claim.granted, true);
    assert.equal(res.claim.serverId, "srv-green", "claim:true must pick green ok host, not yellow preferred host");
  } finally {
    hCpu.dispose();
  }

  // Case B: preferred host has memory 4.8GB/32GB (yellow small_only), peer is green ok.
  const hMem = createMultiHostHarness(
    [
      { serverId: "srv-pref", label: "首选机-内存黄", facts: { cpuCores: 8, cpuAvg60s: 0.20, totalMemMB: 32_768, availMemMB: 4_916 } },
      { serverId: "srv-green", label: "绿色机-可承接", facts: { cpuCores: 8, cpuAvg60s: 0.30, totalMemMB: 32_768, availMemMB: 24_576 } },
    ],
    T0,
    { preferredTargetHost: "srv-pref" },
  );
  try {
    const res = (await hMem.runTool({ weight: "light", claim: true })).structuredContent;
    assert.equal(res.recommendedOrder[0].serverId, "srv-green", "green ok must rank ahead of yellow small_only preferred host (memory)");
    assert.equal(res.recommendedOrder[1].serverId, "srv-pref");
    assert.equal(res.claim.granted, true);
    assert.equal(res.claim.serverId, "srv-green", "claim:true must pick green ok host over memory-yellow preferred host");
  } finally {
    hMem.dispose();
  }

  // Control Case C: healthy green ok preferred host still wins when both are ok and preferred is lightly loaded.
  const hOk = createMultiHostHarness(
    [
      { serverId: "srv-pref", label: "首选机-绿色", facts: { cpuCores: 8, cpuAvg60s: 0.45, totalMemMB: 32_768, availMemMB: 24_576 } },
      { serverId: "srv-green", label: "绿色机-更空", facts: { cpuCores: 16, cpuAvg60s: 0.15, totalMemMB: 32_768, availMemMB: 24_576 } },
    ],
    T0,
    { preferredTargetHost: "srv-pref" },
  );
  try {
    const res = (await hOk.runTool({ weight: "light", claim: true })).structuredContent;
    assert.equal(res.recommendedOrder[0].serverId, "srv-pref", "green ok preferred host still ranks #1 under light load");
    assert.equal(res.claim.granted, true);
    assert.equal(res.claim.serverId, "srv-pref");
  } finally {
    hOk.dispose();
  }
});

test("R196-08 S-01 fractional availMemMB/totalMemMB stay unrounded in telemetry signal, engine and snapshot fallback", async () => {
  // S-01: buildHostTelemetrySignal preserves fractional availMemMB/totalMemMB without Math.round;
  // boundary 3071.6MB/16384MB (<3GB red) and 4095.6MB/10240MB (<40% yellow) agree across engine, tool and fallback.
  const sig = buildHostTelemetrySignal({
    serverId: "srv-frac",
    state: "open",
    role: "interactive",
    cpuCores: 8,
    cpuAvg60s: 0.2,
    availMemMB: 3071.6,
    totalMemMB: 16384.4,
    sampledAt: T0,
  });
  assert.equal(sig.availMemMB, 3071.6, "S-01 buildHostTelemetrySignal must not Math.round availMemMB");
  assert.equal(sig.totalMemMB, 16384.4, "S-01 buildHostTelemetrySignal must not Math.round totalMemMB");

  const hFrac = createMultiHostHarness([
    { serverId: "srv-red-frac", label: "3071.6MB边界", facts: { cpuCores: 8, cpuAvg60s: 0.2, totalMemMB: 16_384, availMemMB: 3071.6 } },
    { serverId: "srv-yel-frac", label: "4095.6MB边界", facts: { cpuCores: 8, cpuAvg60s: 0.2, totalMemMB: 10_240, availMemMB: 4095.6 } },
  ]);
  try {
    const snap = (await hFrac.runTool({ weight: "heavy" })).structuredContent;
    const redHost = snap.hosts.find((x) => x.serverId === "srv-red-frac");
    const yelHost = snap.hosts.find((x) => x.serverId === "srv-yel-frac");
    assert.equal(redHost.capacity.verdict.memoryColor, "red", "3071.6MB < 3072MB must stay red in engine");
    assert.equal(redHost.capacity.verdict.code, "red");
    assert.equal(redHost.capacity.metrics.displayAvailMemGB, 2.9);
    assert.equal(yelHost.capacity.verdict.memoryColor, "yellow", "4095.6MB / 10240MB (<40%) must stay yellow in engine");
    assert.equal(yelHost.capacity.verdict.code, "small_only");
    assert.equal(yelHost.capacity.metrics.remainingMemPercent, 39);
    assert.equal(yelHost.capacity.metrics.displayAvailMemGB, 3.9);

    const fbRed = deriveCapacityFromSnapshot(makeFacts("srv-red-frac", { cpuCores: 8, cpuAvg60s: 0.2, totalMemMB: 16_384, availMemMB: 3071.6 }), { now: T0 });
    const fbYel = deriveCapacityFromSnapshot(makeFacts("srv-yel-frac", { cpuCores: 8, cpuAvg60s: 0.2, totalMemMB: 10_240, availMemMB: 4095.6 }), { now: T0 });
    assert.equal(fbRed.verdict.memoryColor, "red");
    assert.equal(fbRed.metrics.availMemMB, 3071.6);
    assert.equal(fbYel.verdict.memoryColor, "yellow");
    assert.equal(fbYel.metrics.availMemMB, 4095.6);
  } finally {
    hFrac.dispose();
  }
});

test("R196-09 S-02 paused and backing_off early returns preserve raw cpuColor/memoryColor and active reservation segments", async () => {
  const hSpecial = createMultiHostHarness([
    { serverId: "srv-pause", label: "暂停保留预留", facts: { cpuCores: 8, cpuAvg60s: 0.65, totalMemMB: 32_768, availMemMB: 24_576 } },
    {
      serverId: "srv-backoff",
      label: "退避保留预留",
      facts: { cpuCores: 8, cpuAvg60s: 0.65, totalMemMB: 32_768, availMemMB: 24_576 },
      agents: [{ id: "existing-s02", status: "running", provider: "claude", labels: {}, createdAt: iso(T0 - 30_000), updatedAt: iso(T0 - 30_000) }],
    },
  ]);
  try {
    await hSpecial.runTool({ weight: "light" });
    assert.equal(hSpecial.service.tryClaimDispatch("srv-pause", "light").granted, true);
    assert.equal(hSpecial.service.tryClaimDispatch("srv-backoff", "light").granted, true);

    // Flip srv-pause to paused and fail the pre-existing session on srv-backoff (keeping the new claim active).
    hSpecial.setFacts("srv-pause", { capacityState: "paused" });
    hSpecial.setAgents("srv-backoff", [
      { id: "existing-s02", status: "error", provider: "claude", labels: {}, createdAt: iso(T0 - 30_000), updatedAt: iso(T0 + 1_000), lastError: "429 rate limited" },
    ]);
    hSpecial.clock.now = T0 + 2_000;
    const snap = (await hSpecial.runTool({ weight: "light" })).structuredContent;
    const view = await hSpecial.view();
    for (const [id, expectedCode] of [["srv-pause", "paused"], ["srv-backoff", "backing_off"]]) {
      const host = snap.hosts.find((x) => x.serverId === id);
      const vHost = view.hosts.find((x) => x.serverId === id);
      assert.equal(host.capacity.verdict.code, expectedCode);
      assert.equal(host.capacity.evaluations.heavy.cpuColor, "yellow", `S-02 ${id} raw eval carries cpuColor`);
      assert.equal(host.capacity.evaluations.heavy.memoryColor, "normal", `S-02 ${id} raw eval carries memoryColor`);
      assert.equal(host.capacity.evaluations.heavy.activeReservedCores, 0.25, `S-02 ${id} raw eval preserves activeReservedCores`);
      assert.equal(host.capacity.evaluations.heavy.activeReservedMemMB, 256, `S-02 ${id} raw eval preserves activeReservedMemMB`);
      assert.equal(vHost.capacity.verdict.reservedCores, 0.25, `S-02 ${id} verdict preserves reservedCores across ${expectedCode}`);
      assert.equal(vHost.capacity.verdict.reservedMemMB, 256, `S-02 ${id} verdict preserves reservedMemMB across ${expectedCode}`);
      close(vHost.capacity.metrics.reservedCpuSegment, 0.25 / 8, 1e-6, `S-02 ${id} gray CPU bar survives ${expectedCode}`);
      close(vHost.capacity.metrics.reservedMemSegment, 256 / 32_768, 1e-6, `S-02 ${id} gray mem bar survives ${expectedCode}`);
    }
  } finally {
    hSpecial.dispose();
  }
});

test("R196-10 S-03 floorOneDecimal aligns 1e-9 tolerance scale with classifyMemoryColor at 3.0GB and 5.0GB boundaries", () => {
  assert.equal(classifyMemoryColor((3.0 - 5e-10) * 1024, 16_384), "yellow");
  assert.equal(floorOneDecimal(3.0 - 5e-10), 3.0, "S-03 3.0 - 5e-10 must floor to 3.0 (aligned with classifyMemoryColor EPS)");
  assert.equal(classifyMemoryColor((5.0 - 5e-10) * 1024, 20_480), "normal");
  assert.equal(floorOneDecimal(5.0 - 5e-10), 5.0, "S-03 5.0 - 5e-10 must floor to 5.0");
  assert.equal(classifyMemoryColor((3.0 - 1e-4) * 1024, 16_384), "red");
  assert.equal(floorOneDecimal(3.0 - 1e-4), 2.9, "S-03 genuine sub-3GB still floors to 2.9 and is red");
});
