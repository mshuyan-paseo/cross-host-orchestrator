import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHostLoadService } from "../server/host-load.ts";
import { createDoorbellScheduler } from "../server/doorbell-scheduler.ts";
import { createListHostLoadTool } from "../server/host-load-tool.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";
import { buildCapacityRowModel, buildCapacityRows, CAPACITY_DOT_SHAPES, formatCollapsedMetric } from "../client/capacity-view-model.ts";
import { deriveCapacityFromSnapshot } from "../shared/capacity-fallback.ts";
import { deriveCapacityReasonText, selectCapacityVerdict } from "../shared/capacity-verdict.ts";

/**
 * R188 — tool/view same-builder consistency and display-model contracts.
 * Same input → list_host_load structuredContent, get-orchestrator-view hosts[].capacity and the
 * shared UI row model agree on admitted, raw reason, numbers, conclusion, triggers and reason.
 */

const T0 = 1_815_000_000_000;
const iso = (ms) => new Date(ms).toISOString();

function facts(overrides = {}) {
  return {
    serverId: "srv-r188-local",
    hostname: "r188-host",
    platform: "win32",
    cpuCores: 16,
    cpuUsageRatio: 0.1,
    cpuUsedCores: 1.6,
    cpuPercent: 10,
    cpuReady: true,
    cpuAvg60s: 0.1,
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
    controllerLabel: role === "controller" ? "r188-controller" : "",
    targetHosts: [{ label, serverId: "srv-r188-local", os: "windows" }],
  });
  const paseo = {
    hosts: {
      list: async () => ({ self: { serverId: "srv-r188-local", label }, hosts: [{ serverId: "srv-r188-local", label, enabled: true, status: "online" }] }),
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
    clock, service, scheduler, tool, paseo, ctx,
    setFacts: (next) => { factOverrides = { ...factOverrides, ...next }; },
    setAgents: (next) => { currentAgents = next; },
    toolSnapshot: async (weight = "heavy") => {
      const result = await tool.execute({ weight }, ctx());
      assert.notEqual(result.isError, true, result.text);
      return result.structuredContent;
    },
    runTool: async (input) => {
      const result = await tool.execute(input, ctx());
      assert.notEqual(result.isError, true, result.text);
      return result.structuredContent;
    },
    view: async () => await scheduler.buildView(paseo),
    dispose: () => { scheduler.dispose(); service.dispose(); },
  };
}

const NUMERIC_FIELDS = [
  "cpuCores", "cpuAvg60s", "cpuShortRatio", "availMemMB", "baseReserveMB", "runningBufferMB",
  "pendingBufferMB", "pendingTaskBufferMB", "pendingReservationCores", "requiredMemMB",
  "virtualMemMB", "virtualCores", "projectedMemAvailMB", "projectedCpu60s", "projectedCpuPeak",
  "netFreeCores", "netFreeMemGB", "score",
];

function assertRawEqualsView(toolEval, viewEval, context) {
  assert.equal(viewEval.admitted, toolEval.admitted, `${context} admitted`);
  assert.equal(viewEval.reason, toolEval.reason, `${context} raw reason unchanged`);
  assert.equal(viewEval.elasticState, toolEval.elasticState, `${context} state`);
  assert.equal(viewEval.inAlertZone ?? null, toolEval.inAlertZone ?? null, `${context} inAlertZone`);
  assert.equal(viewEval.needCooldown ?? null, toolEval.needCooldown ?? null, `${context} needCooldown`);
  assert.equal(viewEval.hostRole ?? null, toolEval.hostRole ?? null, `${context} hostRole`);
  assert.deepEqual(viewEval.capacityLimit ?? null, toolEval.capacityLimit ?? null, `${context} structured triggers`);
  for (const key of NUMERIC_FIELDS) {
    assert.equal(viewEval[key] ?? null, toolEval[key] ?? null, `${context}.${key}`);
  }
}

test("R188-20 list_host_load tool and orchestrator view share one builder across all three task sizes and every boundary/state", async () => {
  const row = (name, role, overrides, expectedCode) => ({ name, role, overrides, expectedCode });
  const scenarios = [
    row("green idle", "worker", { hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.20, cpuUsageRatio: 0.20, cpuPercent: 20, availMemMB: 24_576 }, "ok"),
    row("small-only sustained CPU 50% 16c", "worker", { hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.50, cpuUsageRatio: 0.50, cpuPercent: 50, availMemMB: 24_576 }, "small_only"),
    row("small-only memory alert 6GB", "worker", { hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.10, cpuUsageRatio: 0.10, cpuPercent: 10, availMemMB: 6_144 }, "small_only"),
    row("small-only CPU burst 50%", "worker", { hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.10, cpuUsageRatio: 0.50, cpuPercent: 50, availMemMB: 24_576 }, "small_only"),
    row("wait CPU 65% 8c", "worker", { hostRole: "interactive", cpuCores: 8, cpuAvg60s: 0.65, cpuUsageRatio: 0.65, cpuPercent: 65, availMemMB: 24_576 }, "wait"),
    row("wait memory 4GB 16c", "worker", { hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.10, cpuUsageRatio: 0.10, cpuPercent: 10, availMemMB: 4_096 }, "wait"),
    row("red CPU 70% 8c", "worker", { hostRole: "interactive", cpuCores: 8, cpuAvg60s: 0.70, cpuUsageRatio: 0.70, cpuPercent: 70, availMemMB: 24_576 }, "red"),
    row("red memory bottom line", "worker", { hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.10, cpuUsageRatio: 0.10, cpuPercent: 10, availMemMB: 3_328 }, "red"),
    row("wait alert boundary 55% 16c", "worker", { hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.55, cpuUsageRatio: 0.55, cpuPercent: 55, availMemMB: 24_576 }, "wait"),
    row("small-only just below 55% alert 53% 16c", "worker", { hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.53, cpuUsageRatio: 0.53, cpuPercent: 53, availMemMB: 24_576 }, "small_only"),
    row("worker role 70% stays cooling", "worker", { hostRole: "worker", cpuCores: 16, cpuAvg60s: 0.70, cpuUsageRatio: 0.70, cpuPercent: 70, availMemMB: 24_576 }, "wait"),
    row("worker role 80% admit line red", "worker", { hostRole: "worker", cpuCores: 16, cpuAvg60s: 0.80, cpuUsageRatio: 0.80, cpuPercent: 80, availMemMB: 24_576 }, "red"),
    row("worker role 65% alert boundary 8c", "worker", { hostRole: "worker", cpuCores: 8, cpuAvg60s: 0.65, cpuUsageRatio: 0.65, cpuPercent: 65, availMemMB: 24_576 }, "wait"),
    row("paused", "worker", { hostRole: "interactive", capacityState: "paused", cpuAvg60s: 0.10, cpuUsageRatio: 0.10, availMemMB: 24_576 }, "paused"),
    row("controller local", "controller", { hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.10, cpuUsageRatio: 0.10, availMemMB: 24_576, memPercent: 25 }, "controller"),
  ];
  for (const scenario of scenarios) {
    const h = await harness({ role: scenario.role, initialFacts: scenario.overrides });
    try {
      const toolByWeight = {};
      for (const weight of ["heavy", "normal", "light"]) {
        toolByWeight[weight] = await h.toolSnapshot(weight);
        // The snapshot embeds the exact same capacity record the view will expose.
        assert.ok(toolByWeight[weight].hosts[0].capacity, `${scenario.name}/${weight}: tool host carries capacity`);
        assert.equal(toolByWeight[weight].hosts[0].capacity.source, "scheduler");
        assert.equal(toolByWeight[weight].hosts[0].capacity.reservationIncluded, true);
      }
      const view = await h.view();
      const viewHost = view.hosts[0];
      assert.ok(viewHost.capacity, `${scenario.name}: view host carries capacity`);
      assert.deepEqual(viewHost.capacity, toolByWeight.heavy.hosts[0].capacity, `${scenario.name}: tool and view capacity objects are identical`);
      for (const weight of ["heavy", "normal", "light"]) {
        const toolSnap = toolByWeight[weight];
        const toolEval = toolSnap.elasticSchedule.hosts[0];
        assert.equal(toolEval.taskWeight, weight);
        assertRawEqualsView(toolEval, viewHost.capacity.evaluations[weight], `${scenario.name}/${weight}`);
        const toolHost = toolSnap.hosts[0];
        assert.equal(toolHost.admitted, toolEval.admitted, `${scenario.name}/${weight} tool host admitted matches schedule`);
        assert.equal(toolHost.reason, toolEval.reason, `${scenario.name}/${weight} tool host reason matches schedule`);
        assert.equal(toolHost.admitted, viewHost.capacity.evaluations[weight].admitted, `${scenario.name}/${weight} tool admitted equals view raw admitted`);
        assert.equal(toolHost.reason, viewHost.capacity.evaluations[weight].reason, `${scenario.name}/${weight} tool reason equals view raw reason`);
      }
      // UI row model consumes the view record verbatim and reaches the frozen conclusion.
      const rowModel = buildCapacityRowModel({ view: { serverId: "srv-r188-local", label: "测试主机", status: "ready" }, schedulerHost: viewHost, now: T0 });
      assert.equal(rowModel.verdict.code, scenario.expectedCode, `${scenario.name}: conclusion ${rowModel.verdict.code}`);
      assert.equal(rowModel.capacity, viewHost.capacity, "UI uses the authoritative capacity object without recomputation");
      assert.equal(rowModel.fromSnapshotFallback, false);
      assert.equal(rowModel.reservationNotice, null);
      assert.ok(rowModel.accessibilityLabel.includes(rowModel.verdict.label), "accessibility includes conclusion");
      assert.equal(rowModel.dotShape, CAPACITY_DOT_SHAPES[rowModel.verdict.code]);

      // Trigger consistency: the selected primary raw evaluation is the REAL tool result for that weight.
      const primary = viewHost.capacity.verdict.primaryWeight;
      if (primary) {
        const raw = toolByWeight[primary].elasticSchedule.hosts[0];
        const limit = raw.capacityLimit ?? {};
        if (rowModel.verdict.code !== "ok") {
          assert.equal(rowModel.verdict.reasonText, deriveCapacityReasonText(raw), `${scenario.name}: UI reason generated from the primary evaluation`);
        }
        if (rowModel.verdict.code === "ok") {
          assert.equal(rowModel.verdict.cpuTriggered, false);
          assert.equal(rowModel.verdict.memoryTriggered, false);
          assert.equal(rowModel.verdict.burst, false);
        } else {
          assert.equal(rowModel.verdict.cpuTriggered, limit.cpu === true, `${scenario.name}: CPU trigger mirrors evaluateHost`);
          assert.equal(rowModel.verdict.memoryTriggered, limit.memory === true, `${scenario.name}: memory trigger mirrors evaluateHost`);
          assert.equal(rowModel.verdict.burst, limit.cpu === true && limit.cpuBurst === true, `${scenario.name}: burst mirrors evaluateHost`);
          assert.equal(rowModel.cpu.triggered, rowModel.verdict.cpuTriggered && rowModel.verdict.tone !== "ok" && rowModel.verdict.code !== "probing" && rowModel.verdict.code !== "paused" && rowModel.verdict.code !== "controller");
          assert.equal(rowModel.memory.triggered, rowModel.verdict.memoryTriggered && rowModel.verdict.tone !== "ok");
          assert.equal(rowModel.cpu.arrow, rowModel.cpu.triggered && rowModel.verdict.burst);
          assert.ok(rowModel.supplementalText && rowModel.supplementalText.includes(rowModel.verdict.reasonText), `${scenario.name}: reason in supplemental/a11y text`);
        }
      }
    } finally {
      h.dispose();
    }
  }
});

test("R188-20b R-03 query filters requireLocal/requireZeroDsh/hostPolicy only gate admission and ordering, never pollute objective capacity", async () => {
  const h = await harness({
    role: "worker",
    initialFacts: {
      hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.10, cpuUsageRatio: 0.10, cpuPercent: 10,
      availMemMB: 24_576, runningCount: 0, dshRunningCount: 1,
    },
  });
  try {
    const view = await h.view();
    const objective = view.hosts[0].capacity;
    assert.equal(objective.verdict.code, "ok");
    assert.equal(objective.verdict.label, "可承接");
    const baseline = await h.toolSnapshot("heavy");
    assert.deepEqual(baseline.hosts[0].capacity, objective, "unfiltered tool and view share the objective capacity");
    assert.equal(baseline.hosts[0].admitted, true);
    assert.ok(baseline.recommendedOrder.some((entry) => entry.serverId === "srv-r188-local"));

    // requireLocal: this host is excluded from this query only because no preferred local machine is configured.
    const localOnly = await h.runTool({ weight: "heavy", requireLocal: true });
    assert.equal(localOnly.elasticSchedule.requireLocal, true);
    assert.equal(localOnly.elasticSchedule.hosts[0].admitted, false, "query admission is still gated by requireLocal");
    assert.match(localOnly.elasticSchedule.hosts[0].reason, /本地限制/);
    assert.equal(localOnly.elasticSchedule.hosts[0].localBlocked, true);
    assert.equal(localOnly.elasticSchedule.recommendedOrder.length, 0);
    assert.equal(localOnly.recommendedOrder.length, 0);
    assert.equal(localOnly.hosts[0].admitted, false, "tool top-level admission reflects the query filter");
    assert.deepEqual(localOnly.hosts[0].capacity, objective, "requireLocal must not turn an objectively green host red in capacity");
    assert.equal(localOnly.hosts[0].capacity.verdict.code, "ok");
    assert.equal(localOnly.hosts[0].capacity.verdict.label, "可承接");
    for (const weight of ["heavy", "normal", "light"]) {
      assert.equal(localOnly.hosts[0].capacity.evaluations[weight].admitted, true, `objective ${weight} evaluation stays admitted`);
    }

    // requireZeroDsh: DSH traffic only removes this host from this particular zero-DSH request.
    const zeroDsh = await h.runTool({ weight: "heavy", requireZeroDsh: true });
    assert.equal(zeroDsh.elasticSchedule.hosts[0].admitted, false, "query admission is still gated by requireZeroDsh");
    assert.equal(zeroDsh.elasticSchedule.hosts[0].elasticState, "dsh_busy");
    assert.equal(zeroDsh.elasticSchedule.hosts[0].reason, "有 DSH 在跑(1)");
    assert.equal(zeroDsh.elasticSchedule.recommendedOrder.length, 0);
    assert.equal(zeroDsh.hosts[0].admitted, false);
    assert.deepEqual(zeroDsh.hosts[0].capacity, objective, "requireZeroDsh must not label the host's objective resource capacity red");
    assert.equal(zeroDsh.hosts[0].capacity.verdict.code, "ok");
    assert.equal(zeroDsh.hosts[0].capacity.verdict.label, "可承接");

    // hostPolicy: query result scope still includes only matched hosts; each matched host keeps full objective capacity.
    const policy = await h.runTool({ weight: "heavy", hostPolicy: { include: ["测试主机"] } });
    assert.equal(policy.elasticSchedule.requireLocal, false);
    assert.deepEqual(policy.hosts.map((host) => host.serverId), ["srv-r188-local"], "policy still scopes the query result");
    assert.equal(policy.hosts[0].admitted, true);
    assert.equal(policy.elasticSchedule.hosts[0].admitted, true);
    assert.equal(policy.elasticSchedule.hosts[0].eligible, true);
    assert.deepEqual(policy.hosts[0].capacity, objective, "hostPolicy-scoped host capacity equals the unfiltered view byte-for-byte");
    assert.deepEqual(policy.recommendedOrder.map((entry) => entry.serverId), ["srv-r188-local"]);
    const excluded = await h.runTool({ weight: "heavy", hostPolicy: { exclude: ["测试主机"] } });
    assert.equal(excluded.hosts.length, 0, "excluded hosts do not leak into the filtered query result");
    assert.equal(excluded.recommendedOrder.length, 0);
  } finally {
    h.dispose();
  }
});

test("R188-21 unretired reservation flows through tool and view identically; green turns to 稍后再派, gray segments and numbers mirror the ledger", async () => {
  const h = await harness({ role: "worker", initialFacts: { hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.48, cpuUsageRatio: 0.48, cpuPercent: 48, availMemMB: 24_576 } });
  try {
    const before = await h.toolSnapshot("heavy");
    const beforeView = await h.view();
    assert.equal(before.hosts[0].admitted, true, JSON.stringify({ admitted: before.hosts[0].admitted, reason: before.hosts[0].reason, elasticState: before.hosts[0].elasticState, eval: before.elasticSchedule.hosts[0], capacity: before.hosts[0].capacity }));
    assert.equal(beforeView.hosts[0].capacity.verdict.code, "ok");
    const rowBefore = buildCapacityRowModel({ view: { serverId: "srv-r188-local", label: "测试主机", status: "ready" }, schedulerHost: beforeView.hosts[0], now: T0 });
    assert.equal(rowBefore.metrics.reservedCores, 0);
    assert.equal(rowBefore.metrics.reservedMemMB, 0);
    assert.equal(rowBefore.cpu.reservedFraction, 0);
    assert.equal(rowBefore.memory.reservedFraction, 0);
    assert.equal(rowBefore.metrics.reservedCpuSegment, 0);
    assert.equal(rowBefore.metrics.reservedMemSegment, 0);
    assert.equal(rowBefore.metrics.reservedCpuBarFraction, 0);
    assert.equal(rowBefore.metrics.reservedMemBarFraction, 0);
    assert.ok(Math.abs(rowBefore.cpu.barFraction - rowBefore.metrics.cpuRemainingFraction) < 1e-12, "R190: no reservation makes solid net fill equal physical remaining");
    assert.ok(Math.abs(rowBefore.memory.barFraction - rowBefore.metrics.memRemainingFraction) < 1e-12);

    const claim = h.service.tryClaimDispatch("srv-r188-local", "heavy");
    assert.equal(claim.granted, true, claim.reason);
    const toolByWeight = {};
    for (const weight of ["heavy", "normal", "light"]) toolByWeight[weight] = await h.toolSnapshot(weight);
    const view = await h.view();
    const viewHost = view.hosts[0];
    assert.deepEqual(viewHost.capacity, toolByWeight.heavy.hosts[0].capacity);
    for (const weight of ["heavy", "normal", "light"]) {
      const raw = toolByWeight[weight].elasticSchedule.hosts[0];
      assertRawEqualsView(raw, viewHost.capacity.evaluations[weight], `reserved/${weight}`);
      assert.equal(raw.pendingBufferMB, 1024, `${weight}: reserved memory ledger`);
      assert.equal(raw.pendingReservationCores, 1, `${weight}: reserved cores ledger`);
      assert.equal(viewHost.capacity.evaluations[weight].pendingBufferMB, raw.pendingBufferMB);
      assert.equal(viewHost.capacity.evaluations[weight].pendingReservationCores, raw.pendingReservationCores);
    }
    assert.equal(viewHost.capacity.verdict.code, "wait");
    assert.equal(viewHost.capacity.verdict.label, "稍后再派");
    const row = buildCapacityRowModel({ view: { serverId: "srv-r188-local", label: "测试主机", status: "ready" }, schedulerHost: viewHost, now: T0 });
    assert.equal(row.metrics.reservedCores, 1);
    assert.equal(row.metrics.reservedMemMB, 1024);
    assert.ok(row.metrics.reservedCpuBarFraction > 0, "CPU gray reservation segment positive");
    assert.ok(row.metrics.reservedMemBarFraction > 0, "memory gray reservation segment positive");
    assert.ok(row.metrics.reservedCpuSegment > 0, "R190 CPU gray reserved segment is positive");
    assert.ok(row.metrics.reservedMemSegment > 0, "R190 memory gray reserved segment is positive");
    assert.ok(row.cpu.barFraction < row.cpu.remainingFraction, "R190 solid CPU fill is net remaining, smaller than physical remaining");
    assert.ok(row.memory.barFraction < row.memory.remainingFraction, "R190 solid memory fill is net remaining, smaller than physical remaining");
    assert.ok(Math.abs(row.cpu.remainingFraction - (row.cpu.barFraction + row.cpu.reservedFraction)) < 1e-12, "R190 CPU solid+gray = physical remaining");
    assert.ok(Math.abs(row.memory.remainingFraction - (row.memory.barFraction + row.memory.reservedFraction)) < 1e-12, "R190 memory solid+gray = physical remaining");
    assert.ok(row.cpu.barFraction + row.cpu.reservedFraction <= 1.0000001, "CPU fill + gray never exceeds 100%");
    assert.ok(row.memory.barFraction + row.memory.reservedFraction <= 1.0000001, "memory fill + gray never exceeds 100%");
    assert.ok(row.accessibilityLabel.includes("已预留 1 核 / 1 GB"), row.accessibilityLabel);
    assert.equal(row.cpu.triggered, viewHost.capacity.verdict.cpuTriggered);
    assert.equal(row.memory.triggered, viewHost.capacity.verdict.memoryTriggered);
  } finally {
    h.dispose();
  }
});

test("R188-22 half-open probe is 试探中 (yellow) in tool/view/UI even when admitted=true, raw admitted preserved", async () => {
  const failed = { id: "bad", status: "error", provider: "claude", labels: {}, createdAt: iso(T0), updatedAt: iso(T0), lastError: "429 rate limited" };
  const h = await harness({ role: "worker", now: T0 + 45_000, agents: [failed], initialFacts: { hostRole: "interactive", cpuCores: 16, cpuAvg60s: 0.10, cpuUsageRatio: 0.10, cpuPercent: 10, availMemMB: 24_576, runningCount: 0 } });
  try {
    const toolByWeight = {};
    for (const weight of ["heavy", "normal", "light"]) toolByWeight[weight] = await h.toolSnapshot(weight);
    const heavyRaw = toolByWeight.heavy.elasticSchedule.hosts[0];
    assert.equal(heavyRaw.elasticState, "half_open");
    assert.equal(heavyRaw.admitted, true, "real engine admits the single probe");
    const view = await h.view();
    const viewHost = view.hosts[0];
    assert.deepEqual(viewHost.capacity, toolByWeight.heavy.hosts[0].capacity);
    assert.equal(viewHost.capacity.verdict.code, "probing");
    assert.equal(viewHost.capacity.verdict.label, "试探中");
    assert.equal(viewHost.capacity.verdict.tone, "warning");
    for (const weight of ["heavy", "normal", "light"]) {
      assertRawEqualsView(toolByWeight[weight].elasticSchedule.hosts[0], viewHost.capacity.evaluations[weight], `half-open/${weight}`);
      assert.equal(viewHost.capacity.evaluations[weight].admitted, true);
    }
    const row = buildCapacityRowModel({ view: { serverId: "srv-r188-local", label: "测试主机", status: "ready" }, schedulerHost: viewHost, now: T0 + 45_000 });
    assert.equal(row.verdict.label, "试探中");
    assert.equal(row.verdict.tone, "warning");
    assert.notEqual(row.tone, "ok", "never green even though admitted");
    assert.equal(row.cpu.triggered, false);
    assert.equal(row.memory.triggered, false);
    assert.equal(row.cpu.arrow, false);
  } finally {
    h.dispose();
  }
});

const MUTATION_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// release.mjs materializes the target tree under .git/paseo-release-target-*/tree, where a
// worktree-relative node_modules does not exist. Resolve the real installed dependency directory
// through Node package lookup (the same convention as r115-host-load-contract and sdk-pin).
const requireFromTest = createRequire(import.meta.url);
const MUTATION_NODE_MODULES = (() => {
  try {
    const lifecycleEntry = realpathSync(requireFromTest.resolve("@getpaseo/plugin/internal/lifecycle"));
    const sdkRoot = resolve(dirname(lifecycleEntry), "..", "..");
    const nodeModulesDir = resolve(sdkRoot, "..", "..");
    if (!statSync(nodeModulesDir).isDirectory() || !existsSync(join(nodeModulesDir, "@getpaseo", "plugin", "package.json"))) {
      throw new Error(`derived path is not the installed node_modules directory: ${nodeModulesDir}`);
    }
    return nodeModulesDir;
  } catch (error) {
    throw new Error(`R188-23 cannot locate installed node_modules through Node package resolution: ${error instanceof Error ? error.message : String(error)}`);
  }
})();

/**
 * S-04: run the REAL R188 tests against temporary copies of the production tree whose source
 * files were actually edited. No local-object simulation and no test-private assertion helper.
 */
function runMutation({ file, pattern, mutate }) {
  const dir = mkdtempSync(join(tmpdir(), "cho-r188-r2-mut-"));
  try {
    for (const part of ["server", "shared", "client", "tests"]) {
      cpSync(join(MUTATION_REPO_ROOT, part), join(dir, part), { recursive: true });
    }
    symlinkSync(MUTATION_NODE_MODULES, join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    mutate(dir);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_OPTIONS;
    const child = spawnSync(process.execPath, ["--test", `--test-name-pattern=${pattern}`, file], {
      cwd: dir,
      env,
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
    });
    return { status: child.status, signal: child.signal, error: child.error, output: `${child.stdout ?? ""}\n${child.stderr ?? ""}` };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

test("R188-23 mutation sensitivity: real edits to the production admit threshold or CPU bar denominator turn the real R188 suite red", () => {
  // Control: the untouched temporary copy passes the targeted production test.
  const clean = runMutation({ file: "tests/r188-tool-view-consistency.test.mjs", pattern: "^R188-20 ", mutate: () => {} });
  assert.equal(clean.status, 0, `unmutated temp copy must stay green:\n${clean.output.slice(-3000)}`);

  // Mutation A — production policy threshold: interactive admit 0.70 -> 0.60 in shared/scheduler-policy.ts.
  // Tool and view both recompute from the edited policy; fixed boundary expectations in R188-20 must fail.
  const policyMutation = runMutation({
    file: "tests/r188-tool-view-consistency.test.mjs",
    pattern: "^R188-20 ",
    mutate(dir) {
      const file = join(dir, "shared", "scheduler-policy.ts");
      const source = readFileSync(file, "utf8");
      const needle = "admitThreshold: 0.7,";
      assert.equal(source.split(needle).length - 1, 1, "interactive admit threshold anchor exists exactly once");
      writeFileSync(file, source.replace(needle, "admitThreshold: 0.6,"), "utf8");
    },
  });
  assert.notEqual(policyMutation.status, 0, `edited production admit threshold must be caught by R188-20:\n${policyMutation.output.slice(-3000)}`);
  assert.match(policyMutation.output, /AssertionError|not ok|failing tests/);

  // Mutation B — production bar denominator: CPU gauge uses a fixed 0.80 instead of the role admit line.
  // shared/capacity-verdict.ts feeds tool, view and UI; R188-14's real boundary expectations must fail.
  const barMutation = runMutation({
    file: "tests/r188-capacity-display.test.mjs",
    pattern: "^R188-14",
    mutate(dir) {
      const file = join(dir, "shared", "capacity-verdict.ts");
      const source = readFileSync(file, "utf8");
      const needle = "clamp01(1 - ratio / admit) : null";
      assert.equal(source.split(needle).length - 1, 1, "R190 CPU remaining denominator anchor exists exactly once");
      writeFileSync(file, source.replace(needle, "clamp01(1 - ratio / 0.8) : null"), "utf8");
    },
  });
  assert.notEqual(barMutation.status, 0, `edited production CPU bar denominator must be caught by R188-14:\n${barMutation.output.slice(-3000)}`);
  assert.match(barMutation.output, /AssertionError|not ok|failing tests/);
});
/* --------------------------------------------------------------------------------------------- */
/* Fallback / legacy / formatting contracts                                                     */
/* --------------------------------------------------------------------------------------------- */

function snapshot(overrides = {}) {
  return {
    serverId: "srv-old", hostname: "旧版主机", platform: "win32", cpuCores: 8,
    cpuUsageRatio: 0.07, cpuUsedCores: 0.6, cpuPercent: 7, cpuReady: true,
    totalMemMB: 16_384, availMemMB: 10_240, usedMemMB: 6_144, memUsageRatio: 0.375, memPercent: 38,
    containerCapped: false, capacityState: "open", sampledAt: Date.now(),
    ...overrides,
  };
}

test("R188-24 no scheduler view: fall back to the same pure engine from the snapshot and mark reservations excluded", () => {
  const snap = snapshot({ cpuAvg60s: 0.2, cpuAvg60sSpanMs: 60_000, runningCount: 1, dshRunningCount: 0 });
  const row = buildCapacityRowModel({ view: { serverId: "srv-old", label: "旧版主机", status: "ready", snapshot: snap }, schedulerHost: null, now: snap.sampledAt });
  assert.equal(row.fromSnapshotFallback, true);
  assert.equal(row.capacity.source, "snapshot-fallback");
  assert.equal(row.capacity.reservationIncluded, false);
  assert.equal(row.reservationNotice, "未含刚派出任务的预留");
  assert.ok(row.accessibilityLabel.includes("未含刚派出任务的预留"));
  assert.equal(row.verdict.code, "ok");
  assert.equal(row.cpu.text, "80", "R190 expanded CPU shows remaining percent (avg 20% used -> 80% remaining)");
  assert.equal(row.cpu.star, false);
  assert.equal(row.memory.text, "7.0", "10GB avail - 3GB reserve = 7.0GB");
  assert.ok(row.accessibilityLabel.includes("CPU 剩余 80%"));
  assert.ok(row.accessibilityLabel.includes("内存剩余 7.0 GB"));
  // Directly matches the real evaluateHost outputs for the same snapshot.
  const view = deriveCapacityFromSnapshot(snap, { now: snap.sampledAt });
  assert.equal(view.verdict.code, row.verdict.code);
  assert.equal(view.evaluations.heavy.admitted, true);
  assert.equal(view.metrics.availableAfterReserveMB, 7_168);
});

test("R188-25 legacy host without cpuAvg60s falls back to the short-window ratio with an honest star, never a fake 60s average", () => {
  const legacy = snapshot({ cpuAvg60s: undefined, cpuAvg60sSpanMs: undefined, cpuUsageRatio: 0.07, cpuPercent: 7, runningCount: 1, dshRunningCount: 0 });
  const view = deriveCapacityFromSnapshot(legacy, { now: legacy.sampledAt });
  assert.equal(view.metrics.cpuSource, "fallback-short");
  assert.equal(view.metrics.cpuRatio, 0.07);
  assert.equal(view.metrics.cpuPercent, 7);
  assert.equal(view.metrics.cpuStar, true);
  assert.match(view.metrics.cpuStarReason, /旧版主机未上报 60 秒平均/);
  assert.equal(view.evaluations.heavy.admitted, false, "authoritative scheduler never admits a host without the real 60s average");
  assert.equal(view.verdict.code, "unknown", "display conclusion is 未知, not a fabricated admission");
  const row = buildCapacityRowModel({ view: { serverId: "srv-old", label: "旧版主机", status: "ready", snapshot: legacy }, now: legacy.sampledAt });
  assert.equal(row.cpu.text, "93", "R190 legacy short-window 7% used is spoken as 93% remaining");
  assert.equal(row.cpu.star, true);
  assert.equal(row.cpu.arrow, false);
  assert.ok(row.accessibilityLabel.includes("旧版主机回退短窗值，非 60 秒平均"));
  assert.ok(row.accessibilityLabel.includes("CPU 剩余 93%*"));
  assert.ok(row.accessibilityLabel.includes("未知"));
  assert.ok(row.supplementalText.includes("旧版主机未上报 60 秒平均，CPU 剩余显示的是短窗值"));
  const collapsed = formatCollapsedMetric(row);
  assert.equal(collapsed.cpuRemainingPercentText, "93*", "collapsed remaining integer keeps the honest star");
  assert.equal(collapsed.memRemainingPercentText, "62", "collapsed memory is remaining (100 - 38 used)");
  assert.equal(collapsed.cpuPercentText, "93*");
  assert.equal(collapsed.memPercentText, "62");
});

test("R188-26 under-60s average is marked with * and explains measured seconds; full window is unmarked", () => {
  const partial = snapshot({ cpuAvg60s: 0.2, cpuAvg60sSpanMs: 25_000, cpuUsageRatio: 0.18, runningCount: 0, dshRunningCount: 0 });
  const rowPartial = buildCapacityRowModel({ view: { serverId: "srv-old", label: "新主机", status: "ready", snapshot: partial }, now: partial.sampledAt });
  assert.equal(rowPartial.metrics.cpuSource, "avg60s");
  assert.equal(rowPartial.metrics.cpuPartialWindow, true);
  assert.equal(rowPartial.metrics.cpuSpanSeconds, 25);
  assert.equal(rowPartial.cpu.star, true);
  assert.equal(rowPartial.cpu.text, "80", "R190 partial-window CPU still speaks remaining (avg 20% used -> 80% remaining)");
  assert.equal(rowPartial.metrics.cpuStarReason, "CPU 剩余平均已统计 25 秒，不足 60 秒");
  assert.match(rowPartial.supplementalText, /已统计 25 秒/);
  assert.ok(rowPartial.accessibilityLabel.includes("已统计 25 秒"));
  const full = snapshot({ cpuAvg60s: 0.2, cpuAvg60sSpanMs: 60_000, cpuUsageRatio: 0.2, runningCount: 0, dshRunningCount: 0 });
  const rowFull = buildCapacityRowModel({ view: { serverId: "srv-old", label: "新主机", status: "ready", snapshot: full }, now: full.sampledAt });
  assert.equal(rowFull.cpu.star, false);
  assert.equal(rowFull.metrics.cpuPartialWindow, false);
  assert.equal(rowFull.metrics.cpuStarReason, null);
});

test("R188-27 offline rows show dashes only; controller rows are muted with blank sessions; order is fixed and never reordered by load", () => {
  const offline = buildCapacityRowModel({ view: { serverId: "srv-off", label: "离线机", status: "offline" }, now: 1 });
  assert.equal(offline.verdict.code, "offline");
  assert.equal(offline.verdict.label, "离线");
  assert.equal(offline.verdict.tone, "muted");
  assert.equal(offline.cpu.text, "—");
  assert.equal(offline.memory.text, "—");
  assert.equal(offline.cpu.unit, "");
  assert.equal(offline.memory.unit, "");
  assert.equal(offline.cpu.barFraction, null, "offline draws no progress bars");
  assert.equal(offline.memory.barFraction, null);
  assert.equal(offline.cpu.remainingFraction, null);
  assert.equal(offline.memory.remainingFraction, null);
  assert.equal(offline.cpu.text, "—");
  assert.equal(offline.memory.text, "—");
  assert.equal(offline.sessionsText, "—");
  assert.equal(offline.dotShape, "dash");

  const controllerSnap = snapshot({ capacityState: "controller", cpuAvg60s: 0.2, cpuAvg60sSpanMs: 60_000, runningCount: 0, dshRunningCount: 0 });
  const controller = buildCapacityRowModel({ view: { serverId: "srv-ctrl", label: "主控本机", status: "ready", snapshot: controllerSnap }, now: controllerSnap.sampledAt });
  assert.equal(controller.verdict.code, "controller");
  assert.equal(controller.verdict.label, "主控机");
  assert.equal(controller.verdict.tone, "muted");
  assert.equal(controller.sessionsText, "", "controller row leaves sessions blank");
  assert.equal(controller.dotShape, "hollow-circle-muted");
  assert.ok(controller.cpu.text !== "—" && controller.memory.text !== "—", "controller keeps muted numbers");

  // Fixed order: inputs [heavy-red, green, offline, small-yellow] stay in that exact order.
  const rows = buildCapacityRows([
    { view: { serverId: "r", label: "红", status: "ready", snapshot: snapshot({ serverId: "r", cpuAvg60s: 0.9, cpuUsageRatio: 0.9, cpuAvg60sSpanMs: 60_000, runningCount: 0, dshRunningCount: 0 }) }, now: Date.now() },
    { view: { serverId: "g", label: "绿", status: "ready", snapshot: snapshot({ serverId: "g", cpuAvg60s: 0.1, cpuUsageRatio: 0.1, cpuAvg60sSpanMs: 60_000, runningCount: 0, dshRunningCount: 0 }) }, now: Date.now() },
    { view: { serverId: "o", label: "离", status: "offline" } },
    { view: { serverId: "y", label: "黄", status: "ready", snapshot: snapshot({ serverId: "y", cpuAvg60s: 0.47, cpuUsageRatio: 0.47, cpuAvg60sSpanMs: 60_000, runningCount: 0, dshRunningCount: 0 }) }, now: Date.now() },
  ]);
  assert.deepEqual(rows.map((row) => row.serverId), ["r", "g", "o", "y"]);
  assert.deepEqual(rows.map((row) => row.verdict.code), ["red", "ok", "offline", "small_only"]);
});
