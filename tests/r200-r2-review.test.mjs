import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

/**
 * R200 r2 — independent review blockers (B-01..B-05, R-01, R-02) + suggestions (S-01..S-03).
 * Every test imports production modules dynamically so the untouched 2cdaa89 baseline produces
 * real, independent red failures for each contract gap.
 */

const loadShared = async () => await import("../shared/dsh-supplier-policy.ts");
const loadServer = async () => await import("../server/dsh-supplier-policy.ts");
const loadHostResourcesServer = async () => await import("../server/host-resources.ts");

async function tempDir(t, prefix = "cho-r200-r2-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  return dir;
}

function hooksHarness() {
  const hooks = new Map();
  const removers = [];
  const server = {
    addHook: (name, handler) => {
      hooks.set(name, handler);
      const remove = () => { if (hooks.get(name) === handler) hooks.delete(name); };
      removers.push(remove);
      return remove;
    },
  };
  return { server, hooks, cleanup: () => { for (const remove of removers.splice(0)) remove(); hooks.clear(); } };
}

function minimalToolSnapshot(now) {
  return {
    generatedAt: new Date(now).toISOString(),
    source: "live",
    onlineRegisteredCount: 1,
    reachableRegisteredCount: 1,
    hosts: [{
      label: "公司-pc", serverId: "srv-worker-a", isLocal: false, online: true, reachable: true, status: "ok",
      runningCount: 0, idleCount: 0, totalRunningCount: 0, controllerRunningCount: 0, dshRunningCount: 0,
      elasticState: "open", telemetryStatus: "valid", reason: "",
    }],
    completeRegisteredCount: 1,
    recommendedTargets: [],
    idleTargets: [],
    lowLoadTargets: [],
    canAcceptTargets: [],
    hasSlack: false,
    loadGap: 0,
    controllerRunningSignature: "",
    controllerSignatures: {},
    imbalanced: false,
    imbalanceKind: null,
    warnings: [],
    recommendedOrder: [],
    dispatchOrder: [],
    elasticSummary: "[跨主机调度] 可承接：公司-pc",
    elasticSchedule: { taskWeight: "heavy", requireLocal: false, recommendedOrder: [], hosts: [] },
  };
}

/* --------------------------------------------------------------------------------------------- */
/* B-01 real Paseo 0.22.4 two-stage create.before(metadata) → open.before(labels)                  */
/* --------------------------------------------------------------------------------------------- */

test("R200-R2-01 B-01 real two-stage payloads: create.before writes supplier metadata without labels/parentAgentId and open.before blocks only dispatched labels", async () => {
  const server = await loadServer();
  let now = 1_960_000_000_000;
  const service = server.createDshSupplierPolicyService({ dataDir: null, now: () => now, isController: () => true, getTargetHosts: () => [] });
  const h = hooksHarness();
  server.registerDshSupplierPolicyHooks(h.server, service);
  try {
    const createBefore = h.hooks.get("agent.create.before");
    const openBefore = h.hooks.get("agent.open.before");
    assert.equal(typeof createBefore, "function");
    assert.equal(typeof openBefore, "function", "R2 requires the real agent.open.before hard-block stage");
    const ctx = { paseo: {}, signal: new AbortController().signal };
    const realCreate = {
      config: { provider: "dsh-managed", model: '["OpenRouter","deepseek-v4"]', cwd: "E:\\ai-workspace\\proj" },
      metadata: { keep: "yes" },
      workspaceId: "w-1",
    };
    // Stage 1 works even before any policy is active and returns a metadata-only patch; no labels/parentAgentId exist in this payload.
    const prepared = await createBefore({ request: realCreate }, ctx);
    assert.ok(prepared && typeof prepared === "object", "create.before should return the request patch with internal supplier metadata");
    assert.equal(prepared.config.provider, "dsh-managed");
    assert.equal(prepared.config.model, '["OpenRouter","deepseek-v4"]');
    assert.equal(prepared.metadata?.keep, "yes");
    assert.equal(prepared.metadata?.["cross-host-orchestrator.dshSupplier"], "OpenRouter");
    assert.equal(Object.prototype.hasOwnProperty.call(prepared, "labels"), false);

    await service.applySupplierEvent({ action: "record_fallback", supplier: "OpenRouter", errorText: "503 service unavailable" });
    const preparedCooling = await createBefore({ request: { ...realCreate, metadata: { keep: "yes" } } }, ctx);
    assert.equal(preparedCooling.metadata?.["cross-host-orchestrator.dshSupplier"], "OpenRouter");
    const realOpen = {
      agentId: "child-1",
      workspaceId: "w-1",
      provider: "dsh-managed",
      cwd: "E:\\ai-workspace\\proj",
      reason: "create",
      purpose: "interactive",
      title: null,
      background: false,
      labels: { requirement: "R200", "paseo.parent-agent-id": "controller-root" },
      metadata: preparedCooling.metadata,
    };
    await assert.rejects(
      async () => await openBefore({ request: realOpen }, ctx),
      (error) => {
        assert.match(error.message, /OpenRouter/);
        assert.match(error.message, /冷却中/);
        assert.match(error.message, /剩余/);
        assert.match(error.message, /\d+ 分 \d+ 秒/);
        assert.match(error.message, /自动恢复/);
        return true;
      },
    );
    // Both dispatch label variants block.
    await assert.rejects(async () => await openBefore({ request: { ...realOpen, labels: { "paseo.parent-agent-id": "p" } } }, ctx), /OpenRouter/);
    await assert.rejects(async () => await openBefore({ request: { ...realOpen, labels: { requirement: "R200" } } }, ctx), /OpenRouter/);
    // Manual user session has neither label: allowed even though create.before wrote the supplier metadata.
    assert.equal(await openBefore({ request: { ...realOpen, agentId: "manual-user", labels: {}, metadata: preparedCooling.metadata } }, ctx), undefined);
    assert.equal(await openBefore({ request: { ...realOpen, agentId: "manual-user-2", labels: {}, metadata: { keep: "yes" } } }, ctx), undefined);
    // Non-create opens (resume/refresh/import) are not creation interceptions.
    assert.equal(await openBefore({ request: { ...realOpen, reason: "refresh" } }, ctx), undefined);

    await service.applySupplierEvent({ action: "retire", supplier: "OpenRouter", errorText: "insufficient_quota" });
    const preparedRetired = await createBefore({ request: { ...realCreate, metadata: {} } }, ctx);
    assert.equal(preparedRetired.metadata?.["cross-host-orchestrator.dshSupplier"], "OpenRouter");
    await assert.rejects(
      async () => await openBefore({ request: { ...realOpen, metadata: preparedRetired.metadata } }, ctx),
      (error) => {
        assert.match(error.message, /OpenRouter/);
        assert.match(error.message, /额度耗尽/);
        assert.match(error.message, /已退役/);
        assert.match(error.message, /恢复可用/);
        assert.match(error.message, /设置|详情/);
        return true;
      },
    );
    assert.equal(await openBefore({ request: { ...realOpen, agentId: "manual", labels: {}, metadata: preparedRetired.metadata } }, ctx), undefined);
    await service.restoreSupplier("OpenRouter");
    assert.equal(await openBefore({ request: { ...realOpen, metadata: preparedRetired.metadata } }, ctx), undefined);
  } finally {
    h.cleanup();
  }
});

/* --------------------------------------------------------------------------------------------- */
/* B-02 real timeline entries[].item shape                                                        */
/* --------------------------------------------------------------------------------------------- */

test("R200-R2-02 B-02 real timeline entries[].item: error/notification evidence for this turn retires over generic primary error; other-turn noise ignored", async () => {
  const server = await loadServer();
  let now = 1_970_000_000_000;
  const makePaseo = (entries) => ({
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { id, provider: "dsh-managed", model: '["OpenRouter","deepseek-v4"]', lastError: null, labels: {} } }),
        current: () => null,
        timeline: { refetch: async () => ({ entries }) },
      }),
    },
  });
  const genericOutcome = { kind: "failed", error: { code: "provider_error", message: "Provider request failed" } };
  const agent = { id: "agent-real", workspaceId: null, parentAgentId: "parent-real", provider: "dsh-managed", cwd: "/x", title: null, background: false, metadata: {} };

  // Real shape: notification error entry inside item; top-level entry has no type/error.
  const s1 = server.createDshSupplierPolicyService({ dataDir: null, now: () => now, isController: () => true });
  const h1 = hooksHarness();
  server.registerDshSupplierPolicyHooks(h1.server, s1);
  try {
    await h1.hooks.get("agent.turn.after")({
      agent,
      turnId: "turn-real-1",
      outcome: genericOutcome,
    }, {
      paseo: makePaseo([
        { provider: "dsh", turnId: "other-turn", item: { type: "error", message: "[HTTP 402] other turn quota" } },
        { provider: "dsh", turnId: "turn-real-1", item: { type: "notification", level: "info", message: "benign notification" } },
        { provider: "dsh", turnId: "turn-real-1", item: { type: "assistant_message", text: "partial answer" } },
        { provider: "dsh", turnId: "turn-real-1", item: { type: "notification", level: "error", message: "[HTTP 402 AllocationQuota] quota exhausted" } },
      ]),
      signal: new AbortController().signal,
    });
    assert.equal(s1.getRevision(), 1, "timeline notification error must escalate generic primary failure into retirement");
    assert.equal(s1.getSupplierViews()[0]?.supplier, "OpenRouter");
    assert.equal(s1.getSupplierViews()[0]?.state, "retired");
    assert.equal(s1.getSnapshotFields().dshRecentFailures[0]?.kind, "quota_exhausted");
  } finally {
    h1.cleanup();
  }

  // Real shape: item.type === "error" with message (top-level entry still has no type/error).
  const s2 = server.createDshSupplierPolicyService({ dataDir: null, now: () => now, isController: () => true });
  const h2 = hooksHarness();
  server.registerDshSupplierPolicyHooks(h2.server, s2);
  try {
    await h2.hooks.get("agent.turn.after")({
      agent: { ...agent, id: "agent-real-2" },
      turnId: "turn-real-2",
      outcome: genericOutcome,
    }, {
      paseo: makePaseo([
        { provider: "dsh", turnId: "turn-real-2", item: { type: "error", message: "[HTTP 402] quota_exhausted" } },
      ]),
      signal: new AbortController().signal,
    });
    assert.equal(s2.getRevision(), 1, "timeline item.type=error must be parsed for the matching turn");
    assert.equal(s2.getSupplierViews()[0]?.state, "retired");
  } finally {
    h2.cleanup();
  }

  // Another turn's quota error must not escalate this turn; benign/5xx-quota-prose entries stay none.
  const s3 = server.createDshSupplierPolicyService({ dataDir: null, now: () => now, isController: () => true });
  const h3 = hooksHarness();
  server.registerDshSupplierPolicyHooks(h3.server, s3);
  try {
    await h3.hooks.get("agent.turn.after")({
      agent: { ...agent, id: "agent-real-3" },
      turnId: "turn-real-3",
      outcome: genericOutcome,
    }, {
      paseo: makePaseo([
        { provider: "dsh", turnId: "different-turn", item: { type: "error", message: "[HTTP 402] other turn quota" } },
        { provider: "dsh", turnId: "turn-real-3", item: { type: "notification", level: "info", message: "quota exceeded info only" } },
      ]),
      signal: new AbortController().signal,
    });
    assert.equal(s3.getRevision(), 0);
    assert.deepEqual(s3.getSupplierViews(), []);
  } finally {
    h3.cleanup();
  }
});

/* --------------------------------------------------------------------------------------------- */
/* B-03 authoritative classifier port                                                             */
/* --------------------------------------------------------------------------------------------- */

test("R200-R2-03 B-03 classifier fully aligns dsh-orchestrator 0.9.17 errors.ts with R200 mapping and 5xx ambiguity guard", async () => {
  const { classifyDshSupplierFailure } = await loadShared();
  const cases = [
    // Canonical quota codes outrank message words (aborted/canceled cannot swallow hard quota).
    [{ code: "dsh_quota_exhausted", message: "request aborted" }, "quota_exhausted"],
    [{ code: "402", message: "upstream canceled" }, "quota_exhausted"],
    [{ code: "insufficient_quota", message: "canceled by upstream" }, "quota_exhausted"],
    [{ code: "usage_limit_exceeded", message: "context_length_exceeded" }, "quota_exhausted"],
    // Canonical non-quota codes outrank quota prose.
    [{ code: "dsh_non_quota_error", message: "insufficient_quota quota exceeded" }, "none"],
    [{ code: "invalid_upstream_config", message: "503 service unavailable quota exceeded" }, "none"],
    [{ code: "context_length_exceeded", message: "quota exceeded while generating" }, "none"],
    [{ code: "content_filter", message: "quota exhausted" }, "none"],
    [{ code: "datainspectionfailed", message: "quota exceeded" }, "none"],
    [{ code: "aborted", message: "insufficient_quota" }, "none"],
    [{ code: "canceled", message: "quota exhausted" }, "none"],
    // Canonical supplier fault codes → non_quota.
    [{ code: "dsh_rate_limit_burst", message: "quota exceeded" }, "non_quota"],
    [{ code: "dsh_supplier_unavailable", message: "insufficient_quota" }, "non_quota"],
    // Structured [HTTP status ...] tag parsing and 5xx quota-prose ambiguity guard.
    [{ message: "[HTTP 402] Payment Required" }, "quota_exhausted"],
    [{ message: "[HTTP 402 allocation_quota] quota exhausted" }, "quota_exhausted"],
    [{ message: "[HTTP 500] quota exceeded while generating" }, "none"],
    [{ message: "[HTTP 500] insufficient_quota" }, "none"],
    [{ message: "[HTTP 503] AllocationQuota quota exceeded" }, "none"],
    [{ message: "[HTTP 502] upstream failed" }, "non_quota"],
    [{ message: "[HTTP 500] upstream proxy error" }, "non_quota"],
    [{ message: "[HTTP 403] AccessDenied.Unpurchased" }, "non_quota"],
    // Complete hard-quota prose patterns from authority.
    [{ message: "monthly usage limit has been reached" }, "quota_exhausted"],
    [{ message: "daily usage limit exceeded" }, "quota_exhausted"],
    [{ message: "weekly usage limit exhausted" }, "quota_exhausted"],
    [{ message: "out of credits" }, "quota_exhausted"],
    [{ message: "credit balance is too low" }, "quota_exhausted"],
    [{ message: "credit balance has been exhausted" }, "quota_exhausted"],
    [{ message: "credit balance is zero" }, "quota_exhausted"],
    [{ message: "no remaining quota" }, "quota_exhausted"],
    [{ message: "quota depleted" }, "quota_exhausted"],
    [{ message: "insufficient credit balance" }, "quota_exhausted"],
    [{ message: "quota exceeded while generating" }, "quota_exhausted"],
    // Explicit negations → none.
    [{ message: "quota is not exhausted" }, "none"],
    [{ message: "not a quota error" }, "none"],
    [{ message: "并非额度耗尽" }, "none"],
    // Burst/network/403 stay non_quota (no hard-quota prose).
    [{ code: "429" }, "non_quota"],
    [{ message: "429 Too Many Requests" }, "non_quota"],
    [{ message: "rate limit exceeded" }, "non_quota"],
    [{ message: "Throttling.RateQuota" }, "non_quota"],
    [{ message: "Throttling.AllocationQuota" }, "quota_exhausted"],
    [{ code: "403" }, "non_quota"],
    [{ message: "403 Forbidden" }, "non_quota"],
    [{ message: "AccessDenied.Unpurchased: model not purchased" }, "non_quota"],
    [{ code: "502" }, "non_quota"],
    [{ code: "503" }, "non_quota"],
    [{ message: "request timed out after 60s" }, "non_quota"],
    [{ message: "TLS handshake failed" }, "non_quota"],
    [{ message: "socket hang up" }, "non_quota"],
    [{ message: "read ECONNRESET" }, "non_quota"],
    [{ message: "连接中断" }, "non_quota"],
    [{ message: "服务超时" }, "non_quota"],
    [{ message: "Provider request failed" }, "none"],
  ];
  const mismatches = [];
  for (const [input, expected] of cases) {
    const actual = classifyDshSupplierFailure(input);
    if (actual !== expected) mismatches.push({ input, expected, actual });
  }
  assert.deepEqual(mismatches, [], `classifier divergences: ${JSON.stringify(mismatches)}`);
});

/* --------------------------------------------------------------------------------------------- */
/* B-04 controller hub pull + root turn + periodic timer                                          */
/* --------------------------------------------------------------------------------------------- */

test("R200-R2-04 B-04 cross-host A failure + B AG child: controller root turn.after / 10s timer pulls dedicated facts, correlates and broadcasts; dispose clears timer", async () => {
  const server = await loadServer();
  const shared = await loadShared().catch(() => null);
  const now = 1_980_000_000_000;
  const fetchCalls = [];
  const pushes = [];
  const intervals = [];
  const cleared = [];
  const factsByHost = new Map([
    ["workerA", {
      dshPolicyRevision: 0,
      dshRecentFailures: [{ eventId: "fail-cross-a", supplier: "OpenRouter", kind: "non_quota", parentAgentId: "parent-cross", failedAt: now - 2_000 }],
      dshRecentAgChildren: [],
    }],
    ["workerB", {
      dshPolicyRevision: 0,
      dshRecentFailures: [],
      dshRecentAgChildren: [{ eventId: "ag-cross-b", parentAgentId: "parent-cross", createdAt: now - 1_000 }],
    }],
  ]);
  const service = server.createDshSupplierPolicyService({
    dataDir: null,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["workerA", "workerB"],
    invokeRemote: async (serverId, doc) => {
      pushes.push({ serverId, revision: doc.revision, entries: JSON.parse(JSON.stringify(doc.entries)) });
      return { accepted: true, revision: doc.revision };
    },
    fetchRemoteFacts: async (serverId) => {
      fetchCalls.push(serverId);
      return factsByHost.get(serverId);
    },
    syncIntervalMs: 10_000,
    setIntervalFn: (fn, ms) => {
      intervals.push({ fn, ms });
      return `timer-${intervals.length}`;
    },
    clearIntervalFn: (handle) => { cleared.push(handle); },
  });
  assert.equal(typeof service.syncDshFactsFromTargets, "function", "controller needs public bounded facts-pull trigger");
  assert.equal(typeof shared.getDshSupplierFactsRpc?.name, "string", "dedicated facts RPC must be exported from shared");
  const h = hooksHarness();
  server.registerDshSupplierPolicyHooks(h.server, service);
  let rootCloseHandler;
  try {
    assert.equal(intervals.length, 0, "no active controller root yet: periodic timer must not spin");
    const turnAfter = h.hooks.get("agent.turn.after");
    const paseo = {
      hosts: {
        list: async () => ({
          self: { serverId: "srv-controller" },
          hosts: [
            { serverId: "workerA", status: "online", enabled: true },
            { serverId: "workerB", status: "online", enabled: true },
          ],
        }),
      },
    };
    const ctx = { paseo, signal: new AbortController().signal };
    // Child/non-root turn must not trigger the controller-root hub pull.
    await turnAfter({
      agent: { id: "child-turn", workspaceId: null, parentAgentId: "some-parent", provider: "claude", cwd: "/x", title: null, background: false, metadata: {} },
      turnId: "child-t1",
      outcome: { kind: "completed" },
    }, ctx);
    assert.deepEqual(fetchCalls, []);
    assert.equal(intervals.length, 0);
    // Any controller root turn.after triggers one bounded pull immediately.
    await turnAfter({
      agent: { id: "controller-root", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/x", title: "主控", background: false, metadata: {} },
      turnId: "root-t1",
      outcome: { kind: "completed" },
    }, ctx);
    assert.deepEqual([...fetchCalls].sort(), ["workerA", "workerB"]);
    assert.equal(service.getRevision(), 1);
    const cooling = service.getSupplierViews();
    assert.equal(cooling.length, 1);
    assert.equal(cooling[0].supplier, "OpenRouter");
    assert.equal(cooling[0].state, "cooldown");
    assert.equal(cooling[0].cooldownUntil, now + 299_000);
    assert.deepEqual(pushes.map((p) => [p.serverId, p.revision]).sort(), [["workerA", 1], ["workerB", 1]]);
    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].ms, 10_000);

    // Periodic callback performs the same pull/correlate/broadcast when new facts arrive.
    factsByHost.set("workerA", {
      dshPolicyRevision: 1,
      dshRecentFailures: [{ eventId: "fail-periodic", supplier: "DeepSeek Direct", kind: "quota_exhausted", parentAgentId: null, failedAt: now }],
      dshRecentAgChildren: [],
    });
    const beforePeriodicFetch = fetchCalls.length;
    intervals[0].fn();
    await service.flushPendingSync();
    assert.ok(fetchCalls.length >= beforePeriodicFetch + 2, "periodic tick must pull all online targets");
    assert.ok(service.getSupplierViews().some((view) => view.supplier === "DeepSeek Direct" && view.state === "retired"));
    assert.equal(service.getRevision(), 2);
    assert.ok(pushes.some((push) => push.revision === 2));

    // Close/archive of the last root stops the timer; dispose is also thorough.
    rootCloseHandler = h.hooks.get("agent.close.after") ?? h.hooks.get("agent.archive.after");
    assert.equal(typeof rootCloseHandler, "function", "policy hooks must end root activity on close/archive");
    await rootCloseHandler({ agent: { id: "controller-root" } }, ctx);
    assert.ok(cleared.length >= 1, "last root close must clear the periodic timer");
    service.dispose();
    assert.ok(cleared.includes("timer-1"));
  } finally {
    h.cleanup();
    service.dispose();
  }
});

/* --------------------------------------------------------------------------------------------- */
/* B-05 list_host_load awaits fresh hub sync before snapshotting supplier views                    */
/* --------------------------------------------------------------------------------------------- */

test("R200-R2-05 B-05 list_host_load awaits snapshot + syncDshFactsFromTargets before final summary/structuredContent; same call shows new cooling/retired", async () => {
  const { createListHostLoadTool } = await import("../server/host-load-tool.ts");
  const server = await loadServer();
  const now = 1_990_000_000_000;
  const order = [];
  const factsByHost = new Map([
    ["workerA", {
      dshPolicyRevision: 0,
      dshRecentFailures: [
        { eventId: "fresh-quota-a", supplier: "DeepSeek Direct", kind: "quota_exhausted", parentAgentId: "parent-q", failedAt: now },
        { eventId: "fresh-fb-a", supplier: "OpenRouter", kind: "non_quota", parentAgentId: "parent-cross-fresh", failedAt: now },
      ],
      dshRecentAgChildren: [],
    }],
    ["workerB", {
      dshPolicyRevision: 0,
      dshRecentFailures: [],
      dshRecentAgChildren: [{ eventId: "fresh-ag-b", parentAgentId: "parent-cross-fresh", createdAt: now }],
    }],
  ]);
  const service = server.createDshSupplierPolicyService({
    dataDir: null,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["workerA", "workerB"],
    invokeRemote: async (_serverId, doc) => ({ accepted: true, revision: doc.revision }),
    fetchRemoteFacts: async (serverId) => {
      order.push(`facts:${serverId}`);
      return factsByHost.get(serverId);
    },
  });
  const fakeLoad = {
    async getSnapshot() {
      order.push("snapshot");
      return minimalToolSnapshot(now);
    },
  };
  const tool = createListHostLoadTool({ service: fakeLoad, dshPolicy: service });
  const ctx = { agent: { id: "controller-1" }, paseo: {}, signal: new AbortController().signal };
  const result = await tool.execute({}, ctx);
  assert.notEqual(result.isError, true, result.text);
  assert.equal(order[0], "snapshot", "snapshot must be requested before final policy state is captured");
  assert.ok(order.indexOf("snapshot") < order.indexOf("facts:workerA"), "facts pull must happen during the same tool call after snapshot");
  assert.ok(order.includes("facts:workerB"));
  assert.equal(result.structuredContent.dshSuppliers.length, 2, `same call must return both fresh suppliers, got ${JSON.stringify(result.structuredContent.dshSuppliers)}`);
  const retired = result.structuredContent.dshSuppliers.find((item) => item.supplier === "DeepSeek Direct");
  const cooled = result.structuredContent.dshSuppliers.find((item) => item.supplier === "OpenRouter");
  assert.equal(retired?.state, "retired");
  assert.equal(cooled?.state, "cooldown");
  assert.equal(cooled?.remainingSeconds, 300);
  assert.match(result.text, /DSH 供应商策略/);
  assert.match(result.text, /DeepSeek Direct/);
  assert.match(result.text, /已退役/);
  assert.match(result.text, /OpenRouter/);
  assert.match(result.text, /冷却中/);
  assert.match(result.text, /剩余/);
  assert.equal(result.text.includes("当前无冷却或退役供应商"), false, "must never return stale all-available summary after fresh ingestion");
});

/* --------------------------------------------------------------------------------------------- */
/* R-01 old strict get-host-resources stays byte-shape compatible                                 */
/* --------------------------------------------------------------------------------------------- */

const BASELINE_HOST_RESOURCES_SNAPSHOT_SCHEMA = z.object({
  serverId: z.string().trim().min(1).max(200),
  hostname: z.string().trim().min(1).max(255),
  platform: z.string().trim().min(1).max(32),
  cpuCores: z.number().finite().min(0.1).max(4096),
  cpuUsageRatio: z.number().finite().min(0).max(1).nullable(),
  cpuUsedCores: z.number().finite().min(0).max(4096).nullable(),
  cpuPercent: z.number().int().min(0).max(100).nullable(),
  cpuReady: z.boolean(),
  cpuAvg60s: z.number().finite().min(0).max(1).nullable().optional(),
  cpuAvg60sSpanMs: z.number().finite().min(0).max(60_000).nullable().optional(),
  totalMemMB: z.number().finite().min(0).max(1_000_000_000),
  availMemMB: z.number().finite().min(0).max(1_000_000_000),
  usedMemMB: z.number().finite().min(0).max(1_000_000_000),
  memUsageRatio: z.number().finite().min(0).max(1),
  memPercent: z.number().int().min(0).max(100),
  containerCapped: z.boolean(),
  capacityState: z.enum(["open", "cruise", "full", "paused", "controller", "unknown"]),
  hostRole: z.enum(["interactive", "worker"]).optional(),
  runningCount: z.number().int().min(0).max(1_000_000).nullable().optional(),
  dshRunningCount: z.number().int().min(0).max(1_000_000).nullable().optional(),
  sampledAt: z.number().finite().min(0),
}).strict();

test("R200-R2-06 R-01 v0.12.6 strict get-host-resources output stays 100% accepted; DSH facts live only on dedicated get-dsh-supplier-facts RPC", async (t) => {
  const shared = await loadShared();
  const hostServer = await loadHostResourcesServer();
  assert.equal(typeof shared.getDshSupplierFactsRpc?.name, "string", "dedicated facts RPC must exist");
  assert.equal(shared.getDshSupplierFactsRpc.name, "cross-host-orchestrator.get-dsh-supplier-facts");
  const files = async (path) => {
    if (path === "/proc/meminfo") return "MemTotal:       8388608 kB\nMemFree:        5000000 kB\nMemAvailable:   6291456 kB\n";
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  let tick = 0;
  const service = hostServer.createHostResourcesService({
    serverId: "srv-r2-old-strict",
    hostname: "r2-host",
    platform: "linux",
    cpuCount: 2,
    cpuTimes: () => [{ times: { user: tick++, nice: 0, sys: 0, irq: 0, idle: 100 } }],
    now: () => 1_900_000_000_000,
    readFileText: files,
    totalmemBytes: () => 8 * 1024 ** 3,
    freememBytes: () => 6 * 1024 ** 3,
    getScheduling: () => ({ paused: false, role: "interactive", controller: false }),
    autoSample: false,
    // Deliberately pass the old R200-only option: the restored v0.12.6 shape must ignore it.
    getDshPolicyState: () => ({
      dshPolicyRevision: 3,
      dshRecentFailures: [{ eventId: "should-not-leak", supplier: "OpenRouter", kind: "non_quota", parentAgentId: "p", failedAt: 1 }],
      dshRecentAgChildren: [{ eventId: "ag", parentAgentId: "p", createdAt: 2 }],
    }),
  });
  try {
    const snap = await service.getSnapshot();
    const parsed = BASELINE_HOST_RESOURCES_SNAPSHOT_SCHEMA.safeParse(snap);
    assert.equal(parsed.success, true, `v0.12.6 strict snapshot must accept new target output: ${JSON.stringify(parsed.error?.issues ?? [])}; output keys=${Object.keys(snap).join(",")}`);
    for (const forbidden of ["dshPolicyRevision", "dshRecentFailures", "dshRecentAgChildren"]) {
      assert.equal(Object.prototype.hasOwnProperty.call(snap, forbidden), false, `get-host-resources must not carry ${forbidden}`);
    }
    const facts = {
      dshPolicyRevision: 3,
      dshRecentFailures: [{ eventId: "e1", supplier: "OpenRouter", kind: "non_quota", parentAgentId: "p", failedAt: 1 }],
      dshRecentAgChildren: [{ eventId: "ag1", parentAgentId: "p", createdAt: 2 }],
    };
    assert.equal(shared.getDshSupplierFactsRpc.input.safeParse({}).success, true);
    assert.equal(shared.getDshSupplierFactsRpc.output.safeParse(facts).success, true);
    assert.equal(shared.getDshSupplierFactsRpc.output.safeParse({ ...facts, extra: true }).success, false);
  } finally {
    service.dispose();
  }
});

/* --------------------------------------------------------------------------------------------- */
/* R-02 old strict orchestrator view + dedicated policy-view/restore RPCs                         */
/* --------------------------------------------------------------------------------------------- */

const BASELINE_ORCHESTRATOR_VIEW_SCHEMA = z.object({
  version: z.literal(1),
  role: z.enum(["controller", "worker"]),
  generatedAt: z.string().min(1),
  doorbellPaused: z.boolean(),
  summaryLine: z.string().min(1),
  hosts: z.array(z.record(z.string(), z.unknown())),
  doorbells: z.array(z.record(z.string(), z.unknown())),
}).strict();

test("R200-R2-07 R-02 v0.12.6 strict orchestrator view stays unchanged; new policy-view/restore RPCs work independently and old pause/doorbell control stays strict", async (t) => {
  const shared = await loadShared();
  const schedulerShared = await import("../shared/scheduler.ts");
  assert.equal(typeof shared.getDshSupplierPolicyViewRpc?.name, "string");
  assert.equal(typeof shared.restoreDshSupplierRpc?.name, "string");
  assert.equal(shared.getDshSupplierPolicyViewRpc.name, "cross-host-orchestrator.get-dsh-supplier-policy-view");
  assert.equal(shared.restoreDshSupplierRpc.name, "cross-host-orchestrator.restore-dsh-supplier");
  assert.equal(typeof schedulerShared.setSchedulerControlInputSchema.safeParse({ action: "restore_dsh_supplier", supplier: "OpenRouter" }).success, "boolean");
  assert.equal(schedulerShared.setSchedulerControlInputSchema.safeParse({ action: "restore_dsh_supplier", supplier: "OpenRouter" }).success, false, "old strict scheduler control must not be widened");

  // Real production index wiring: register RPCs/hooks in a mock host server, then exercise them.
  const dir = await tempDir(t);
  const previousPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const { default: contribute } = await import("../index.server.ts");
  const { crossHostOrchestratorSettingsSchema } = await import("../shared/settings.ts");
  const hooks = [];
  const handlers = new Map();
  const values = crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "主控", targetHosts: [] });
  const settings = { read: async () => ({ status: "ready", revision: "1", values }), subscribe: () => () => {} };
  const mockServer = {
    registerSettings: () => settings,
    addHook: (name, handler) => {
      hooks.push({ name, handler });
      return () => {
        const index = hooks.findIndex((hook) => hook.name === name && hook.handler === handler);
        if (index >= 0) hooks.splice(index, 1);
      };
    },
    handle: (contract, handler) => { handlers.set(contract.name, handler); },
  };
  const cleanup = contribute(mockServer);
  const now = Date.now();
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "srv-self" }, hosts: [] }) },
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { id, provider: "dsh-managed", model: '["OpenRouter","deepseek-v4"]', lastError: null, labels: {} } }),
        current: () => null,
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  };
  try {
    assert.equal(typeof handlers.get("cross-host-orchestrator.get-dsh-supplier-policy-view"), "function");
    assert.equal(typeof handlers.get("cross-host-orchestrator.restore-dsh-supplier"), "function");
    assert.equal(typeof handlers.get("cross-host-orchestrator.get-dsh-supplier-facts"), "function");
    // Trigger a quota retirement through the real policy hook registered by index.
    const turnHooks = hooks.filter((hook) => hook.name === "agent.turn.after");
    for (const hook of turnHooks) {
      try {
        await hook.handler({
          agent: { id: "idx-agent", workspaceId: null, parentAgentId: "idx-parent", provider: "dsh-managed", cwd: "/x", title: null, background: false, metadata: {} },
          turnId: "idx-turn",
          outcome: { kind: "failed", error: { code: "dsh_quota_exhausted", message: "request aborted" } },
        }, { paseo, signal: new AbortController().signal });
      } catch { /* unrelated notification hooks may not accept a synthetic DSH agent */ }
    }
    const policyView = await handlers.get("cross-host-orchestrator.get-dsh-supplier-policy-view")({}, { paseo });
    assert.equal(shared.dshSupplierPolicyViewSchema.safeParse(policyView).success, true);
    assert.equal(policyView.dshSuppliers.length, 1);
    assert.equal(policyView.dshSuppliers[0].supplier, "OpenRouter");
    assert.equal(policyView.dshSuppliers[0].state, "retired");
    assert.ok(now > 0);
    // Old orchestrator view remains the exact v0.12.6 strict shape (no dshSuppliers).
    const oldView = await handlers.get("cross-host-orchestrator.get-orchestrator-view")({}, { paseo });
    assert.equal(Object.prototype.hasOwnProperty.call(oldView, "dshSuppliers"), false, "old get-orchestrator-view must not carry new fields");
    const oldParsed = BASELINE_ORCHESTRATOR_VIEW_SCHEMA.safeParse(oldView);
    assert.equal(oldParsed.success, true, `v0.12.6 strict orchestrator view must accept new controller output: ${JSON.stringify(oldParsed.error?.issues ?? [])}`);
    assert.equal(schedulerShared.orchestratorViewSchema.safeParse(oldView).success, true);
    // New restore RPC is independent and returns the fresh policy view list without altering old view shape.
    const restored = await handlers.get("cross-host-orchestrator.restore-dsh-supplier")({ supplier: "OpenRouter" }, { paseo });
    assert.equal(shared.dshSupplierPolicyViewSchema.safeParse(restored).success, true);
    assert.deepEqual(restored.dshSuppliers, []);
    const oldViewAfter = await handlers.get("cross-host-orchestrator.get-orchestrator-view")({}, { paseo });
    assert.equal(BASELINE_ORCHESTRATOR_VIEW_SCHEMA.safeParse(oldViewAfter).success, true);
    // Old pause control still works on its original RPC.
    const pausedView = await handlers.get("cross-host-orchestrator.set-scheduler-control")({ action: "set_paused", paused: true }, { paseo });
    assert.equal(pausedView.doorbellPaused, true);
    assert.equal(BASELINE_ORCHESTRATOR_VIEW_SCHEMA.safeParse(pausedView).success, true);
    // Facts RPC returns dedicated fields.
    const facts = await handlers.get("cross-host-orchestrator.get-dsh-supplier-facts")({}, { paseo });
    assert.equal(shared.getDshSupplierFactsRpc.output.safeParse(facts).success, true);
    assert.equal(facts.dshPolicyRevision, 2);
  } finally {
    cleanup();
    if (previousPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousPaseoHome;
  }
});

/* --------------------------------------------------------------------------------------------- */
/* S-01 bounded seen caches                                                                       */
/* --------------------------------------------------------------------------------------------- */

test("R200-R2-08 S-01 seen failure/AG/correlation caches are TTL-pruned and capacity-capped", async () => {
  const server = await loadServer();
  const shared = await loadShared();
  let now = 2_000_000_000_000;
  const service = server.createDshSupplierPolicyService({ dataDir: null, now: () => now, isController: () => true, getTargetHosts: () => [] });
  assert.equal(typeof service.getSeenCacheSizes, "function");
  const limit = shared.DSH_SUPPLIER_SEEN_CACHE_LIMIT;
  assert.ok(Number.isInteger(limit) && limit > 0 && limit <= 4096, "a finite seen-cache capacity constant must be exported");
  for (let i = 0; i < limit + 40; i += 1) {
    await service.observeAgentCreated({ agentId: `ag-cap-${i}`, provider: "antigravity/gemini-4-neon", parentAgentId: `parent-cap-${i}` });
  }
  let sizes = service.getSeenCacheSizes();
  assert.ok(sizes.seenAgIds <= limit, `seenAgIds=${sizes.seenAgIds} must be capped at ${limit}`);
  for (let i = 0; i < limit + 40; i += 1) {
    await service.observeTurnFailure({
      eventId: `fail-cap-${i}`,
      supplier: `Supplier-${i % 3}`,
      error: { code: "503", message: "service_unavailable" },
      parentAgentId: `parent-f-${i}`,
    });
  }
  sizes = service.getSeenCacheSizes();
  assert.ok(sizes.seenFailureIds <= limit, `seenFailureIds=${sizes.seenFailureIds} must be capped at ${limit}`);
  // Produce more than `limit` unmatched-pair correlations across small waves (queues stay bounded).
  const batch = 20;
  const waves = Math.ceil((limit + 30) / batch);
  for (let w = 0; w < waves; w += 1) {
    for (let i = 0; i < batch; i += 1) {
      const idx = w * batch + i;
      await service.observeTurnFailure({
        eventId: `pair-f-${idx}`,
        supplier: "OpenRouter",
        error: { code: "503", message: "service_unavailable" },
        parentAgentId: `pair-parent-${idx}`,
        failedAt: now + idx,
      });
    }
    for (let i = 0; i < batch; i += 1) {
      const idx = w * batch + i;
      await service.observeAgentCreated({
        agentId: `pair-ag-${idx}`,
        provider: "antigravity/gemini-4-neon",
        parentAgentId: `pair-parent-${idx}`,
        createdAt: now + idx,
      });
    }
  }
  sizes = service.getSeenCacheSizes();
  assert.ok(sizes.correlatedPairs <= limit, `correlatedPairs=${sizes.correlatedPairs} must be capped at ${limit}`);
  assert.ok(sizes.seenFailureIds <= limit);
  assert.ok(sizes.seenAgIds <= limit);
  // TTL cleanup happens with pruneRecent/getSnapshotFields: all entries expire after 10 minutes of silence.
  now += shared.DSH_SUPPLIER_FAILURE_RETENTION_MS + 60_000;
  service.getSnapshotFields();
  sizes = service.getSeenCacheSizes();
  assert.deepEqual(sizes, { seenFailureIds: 0, seenAgIds: 0, correlatedPairs: 0 });
});

/* --------------------------------------------------------------------------------------------- */
/* S-02 worker optimistic overlay survives unrelated controller broadcast                          */
/* --------------------------------------------------------------------------------------------- */

test("R200-R2-09 S-02 worker keeps unsynced optimistic entries separate and merges by supplier across authoritative sync for another supplier", async () => {
  const server = await loadServer();
  let now = 2_010_000_000_000;
  const worker = server.createDshSupplierPolicyService({ dataDir: null, now: () => now, isController: () => false });
  await worker.observeTurnFailure({
    eventId: "worker-local-y",
    supplier: "LocalY",
    error: { code: "dsh_quota_exhausted", message: "quota exhausted" },
    parentAgentId: "p-y",
  });
  assert.equal(worker.getSupplierViews().find((view) => view.supplier === "LocalY")?.state, "retired");
  assert.equal(worker.getRevision(), 0);
  const remoteEntry = {
    supplier: "RemoteX",
    key: "remotex",
    status: "cooldown",
    cooldownUntil: now + 300_000,
    retiredAt: null,
    reason: "remote cooldown",
    updatedAt: now,
  };
  // Controller broadcast about supplier X at a higher revision must not wipe local optimistic Y.
  const appliedX = worker.applySyncedPolicy({
    version: 1,
    revision: 1,
    entries: [remoteEntry],
    updatedAt: now,
  });
  assert.equal(appliedX.accepted, true);
  assert.equal(appliedX.revision, 1);
  let views = worker.getSupplierViews();
  assert.equal(views.find((view) => view.supplier === "RemoteX")?.state, "cooldown");
  assert.equal(views.find((view) => view.supplier === "LocalY")?.state, "retired", "local optimistic Y must survive unrelated higher-revision broadcast");
  // Another sync restoring X at higher revision keeps optimistic Y too.
  const appliedRestore = worker.applySyncedPolicy({ version: 1, revision: 2, entries: [], updatedAt: now + 1 });
  assert.equal(appliedRestore.revision, 2);
  views = worker.getSupplierViews();
  assert.equal(views.some((view) => view.supplier === "RemoteX"), false);
  assert.equal(views.find((view) => view.supplier === "LocalY")?.state, "retired");
  // When the controller later converges Y into the authoritative document, the overlay is absorbed.
  const authoritativeY = {
    supplier: "LocalY",
    key: "localy",
    status: "retired",
    cooldownUntil: null,
    retiredAt: now + 2,
    reason: "额度耗尽",
    updatedAt: now + 2,
  };
  const appliedY = worker.applySyncedPolicy({ version: 1, revision: 3, entries: [authoritativeY], updatedAt: now + 2 });
  assert.equal(appliedY.revision, 3);
  views = worker.getSupplierViews();
  assert.equal(views.length, 1);
  assert.equal(views[0].supplier, "LocalY");
  assert.equal(views[0].state, "retired");
  assert.equal(views[0].retiredAt, now + 2);
});

/* --------------------------------------------------------------------------------------------- */
/* S-03 restore of naturally expired residue is a silent no-op                                    */
/* --------------------------------------------------------------------------------------------- */

test("R200-R2-10 S-03 restore on naturally expired cooldown residue prunes silently: changed false, no revision bump, no persist, no broadcast", async (t) => {
  const server = await loadServer();
  const shared = await loadShared();
  const dir = await tempDir(t);
  const file = join(dir, shared.DSH_SUPPLIER_POLICY_FILE);
  let now = 2_020_000_000_000;
  const pushes = [];
  const service = server.createDshSupplierPolicyService({
    dataDir: dir,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["srv-a"],
    invokeRemote: async (serverId, doc) => {
      pushes.push({ serverId, revision: doc.revision });
      return { accepted: true, revision: doc.revision };
    },
  });
  await service.applySupplierEvent({ action: "record_fallback", supplier: "OpenRouter", errorText: "503 service unavailable" });
  assert.equal(service.getRevision(), 1);
  assert.equal(pushes.length, 1);
  const fileBefore = await readFile(file, "utf8");
  now += shared.DSH_SUPPLIER_COOLDOWN_MS; // natural expiry; residue remains in the stored doc
  const restored = await service.restoreSupplier("OpenRouter");
  assert.equal(restored.changed, false, "expired residue restore must not report a state change");
  assert.equal(restored.revision, 1);
  assert.equal(restored.broadcast.attempted, 0);
  assert.equal(restored.broadcast.delivered, 0);
  assert.equal(pushes.length, 1, "no redundant broadcast");
  assert.deepEqual(restored.views, []);
  assert.equal(await readFile(file, "utf8"), fileBefore, "no redundant disk write");
  // Pure transition also reports changed:false while pruning the residue in the returned document.
  const doc = shared.createEmptyDshSupplierPolicyDocument(0);
  const cooled = shared.applyDshSupplierPolicyEvent(doc, { action: "record_fallback", supplier: "OpenRouter", now: 1_000 }).document;
  const pureRestore = shared.applyDshSupplierPolicyEvent(cooled, { action: "restore", supplier: "OpenRouter", now: 1_000 + shared.DSH_SUPPLIER_COOLDOWN_MS });
  assert.equal(pureRestore.changed, false);
  assert.equal(pureRestore.document.revision, 1);
  assert.deepEqual(pureRestore.document.entries, []);
});
