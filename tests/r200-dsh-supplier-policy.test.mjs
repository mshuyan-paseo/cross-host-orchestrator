import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * R200 — DSH supplier 5-minute cooldown / quota-exhaustion retirement policy.
 *
 * Every test dynamically imports the production modules it exercises so that, on the untouched
 * v0.12.6 baseline before R200 exists, each new case fails independently with a real missing-module
 * or missing-behaviour failure instead of one import crash hiding the rest of the red baseline.
 */

const loadShared = async () => await import("../shared/dsh-supplier-policy.ts");
const loadServer = async () => await import("../server/dsh-supplier-policy.ts");

async function tempDir(t, prefix = "cho-r200-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  return dir;
}

function validSnapshot(extra = {}) {
  return {
    serverId: "srv-test",
    hostname: "test-host",
    platform: "linux",
    cpuCores: 4,
    cpuUsageRatio: 0.1,
    cpuUsedCores: 0.4,
    cpuPercent: 10,
    cpuReady: true,
    cpuAvg60s: 0.1,
    cpuAvg60sSpanMs: 60_000,
    totalMemMB: 8192,
    availMemMB: 6144,
    usedMemMB: 2048,
    memUsageRatio: 0.25,
    memPercent: 25,
    containerCapped: false,
    capacityState: "open",
    hostRole: "interactive",
    runningCount: 0,
    dshRunningCount: 0,
    sampledAt: 1_900_000_000_000,
    ...extra,
  };
}

/* --------------------------------------------------------------------------------------------- */
/* Pure parser + classifier                                                                       */
/* --------------------------------------------------------------------------------------------- */

test("R200-01 parseDshSupplier accepts dsh-managed/model, raw JSON array and pure supplier names with lowercase key and display name", async () => {
  const { parseDshSupplier } = await loadShared();
  assert.deepEqual(parseDshSupplier('dsh-managed/["OpenRouter","deepseek-v4.1"]'), {
    supplier: "OpenRouter",
    key: "openrouter",
    model: "deepseek-v4.1",
  });
  assert.deepEqual(parseDshSupplier('["  DeepSeek Direct  ","deepseek-v4"]'), {
    supplier: "DeepSeek Direct",
    key: "deepseek direct",
    model: "deepseek-v4",
  });
  assert.deepEqual(parseDshSupplier("  OpenRouter  "), {
    supplier: "OpenRouter",
    key: "openrouter",
    model: null,
  });
  assert.deepEqual(parseDshSupplier(["Qwen Cloud", "qwen4-max"]), {
    supplier: "Qwen Cloud",
    key: "qwen cloud",
    model: "qwen4-max",
  });
  for (const invalid of ["", "   ", null, undefined, "dsh-managed", "dsh-managed/not-json", '["OnlySupplier"]', "[broken"]) {
    assert.equal(parseDshSupplier(invalid), null, `invalid supplier input ${JSON.stringify(invalid)} must return null`);
  }
});

test("R200-02 classifyDshSupplierFailure: every hard-quota token and Chinese balance/arrears wording retires", async () => {
  const { classifyDshSupplierFailure } = await loadShared();
  const cases = [
    { code: "402" },
    { code: 402 },
    { message: "HTTP 402 Payment Required" },
    { code: "dsh_quota_exhausted" },
    { code: "quota_exceeded" },
    { message: "quota_exhausted" },
    { message: "insufficient_quota" },
    { message: "insufficient_balance" },
    { message: "billing_hard_limit_reached" },
    { message: "billing_not_active" },
    { message: "account_quota" },
    { message: "usage_limit_exceeded" },
    { message: "arrearage" },
    { message: "allocation_quota" },
    { message: "AllocationQuota" },
    { message: "AllocationQuota.FreeTierOnly" },
    { message: "Throttling.AllocationQuota" },
    { message: "throttling_allocationquota" },
    { message: "FreeTierOnly" },
    { code: "429", message: "insufficient_quota" },
    { message: "429 quota exceeded for this account" },
    { message: "额度已用尽" },
    { message: "配额耗尽" },
    { message: "用量超限" },
    { message: "余额不足" },
    { message: "token包耗尽" },
    { message: "资源包用尽" },
    { message: "套餐已用完" },
    { message: "免费额度达到上限" },
    { message: "账号欠费" },
    { message: "账户欠费" },
    { message: "欠费停机" },
  ];
  for (const input of cases) {
    assert.equal(classifyDshSupplierFailure(input), "quota_exhausted", `${JSON.stringify(input)} must be quota_exhausted`);
  }
});

test("R200-03 classifyDshSupplierFailure: bare 429 burst, 403/AccessDenied.Unpurchased, 5xx-529, timeout/TLS/socket are non_quota supplier faults", async () => {
  const { classifyDshSupplierFailure } = await loadShared();
  const cases = [
    { code: "429" },
    { code: 429 },
    { message: "429 Too Many Requests" },
    { message: "429 rate limit exceeded, please retry after 5s" },
    { code: "403" },
    { message: "403 Forbidden" },
    { message: "AccessDenied.Unpurchased: this model is not purchased" },
    { code: "502" },
    { message: "502 Bad Gateway" },
    { code: "503" },
    { message: "503 service unavailable" },
    { code: "504" },
    { message: "504 gateway timeout" },
    { code: "529" },
    { message: "overloaded" },
    { message: "request timed out after 60s" },
    { message: "TLS handshake failed" },
    { message: "socket hang up" },
    { message: "read ECONNRESET" },
    { message: "连接中断" },
    { message: "服务超时" },
    { message: "service_unavailable" },
  ];
  for (const input of cases) {
    assert.equal(classifyDshSupplierFailure(input), "non_quota", `${JSON.stringify(input)} must be non_quota`);
  }
});

test("R200-04 classifyDshSupplierFailure: task-level errors and explicit quota negation are none, never cooldown or retirement", async () => {
  const { classifyDshSupplierFailure } = await loadShared();
  const cases = [
    { code: "context_length_exceeded" },
    { message: "context_length_exceeded: maximum context length is 131072 tokens" },
    { code: "content_filter" },
    { message: "content_filter rejected the output" },
    { code: "DataInspectionFailed" },
    { message: "DataInspectionFailed" },
    { code: "aborted" },
    { message: "Request aborted by caller" },
    { message: "canceled" },
    { message: "not a quota error: 429 rate limited" },
    { message: "This is not a quota issue" },
    { message: "并非额度耗尽，只是网络波动" },
    { message: "" },
    {},
    null,
  ];
  for (const input of cases) {
    assert.equal(classifyDshSupplierFailure(input), "none", `${JSON.stringify(input)} must be none`);
  }
  assert.equal(classifyDshSupplierFailure({ message: "not a quota error, but insufficient_quota appears in logs" }), "none");
});

/* --------------------------------------------------------------------------------------------- */
/* Deterministic state machine                                                                    */
/* --------------------------------------------------------------------------------------------- */

test("R200-05 state machine: exact 5-minute cooldown — 4m59s still blocks, 5m00s auto-recovers, repeated failures never renew", async () => {
  const {
    DSH_SUPPLIER_COOLDOWN_MS,
    applyDshSupplierPolicyEvent,
    createEmptyDshSupplierPolicyDocument,
    dshSupplierBlockMessage,
    effectiveDshSupplierState,
    formatDshSupplierRemaining,
    listDshSupplierViews,
  } = await loadShared();
  assert.equal(DSH_SUPPLIER_COOLDOWN_MS, 300_000);
  const t0 = 1_800_000_000_000;
  let doc = createEmptyDshSupplierPolicyDocument(t0);
  assert.equal(doc.revision, 0);
  assert.equal(effectiveDshSupplierState(doc, "OpenRouter", t0), "available");

  const first = applyDshSupplierPolicyEvent(doc, { action: "record_fallback", supplier: "OpenRouter", now: t0 });
  assert.equal(first.changed, true);
  assert.equal(first.classification, "non_quota");
  doc = first.document;
  assert.equal(doc.revision, 1);
  assert.equal(doc.entries.length, 1);
  assert.equal(doc.entries[0].supplier, "OpenRouter");
  assert.equal(doc.entries[0].key, "openrouter");
  assert.equal(doc.entries[0].status, "cooldown");
  assert.equal(doc.entries[0].cooldownUntil, t0 + 300_000);

  // Remaining time at one second after the trigger is 4m59s (299s).
  const atOneSecond = listDshSupplierViews(doc, t0 + 1_000);
  assert.equal(atOneSecond.length, 1);
  assert.equal(atOneSecond[0].state, "cooldown");
  assert.equal(atOneSecond[0].remainingSeconds, 299);
  assert.equal(atOneSecond[0].remainingMs, 299_000);
  assert.equal(formatDshSupplierRemaining(atOneSecond[0].remainingMs), "4 分 59 秒");
  assert.match(dshSupplierBlockMessage(atOneSecond[0], t0 + 1_000), /OpenRouter/);
  assert.match(dshSupplierBlockMessage(atOneSecond[0], t0 + 1_000), /4 分 59 秒/);
  assert.match(dshSupplierBlockMessage(atOneSecond[0], t0 + 1_000), /自动恢复/);

  // Same-wave / late concurrent failures during the active window must not extend cooldownUntil.
  const renewed1 = applyDshSupplierPolicyEvent(doc, { action: "record_fallback", supplier: "openrouter", errorText: "502 Bad Gateway", now: t0 + 60_000 });
  assert.equal(renewed1.changed, false);
  assert.equal(renewed1.document.revision, 1);
  assert.equal(renewed1.document.entries[0].cooldownUntil, t0 + 300_000);
  assert.equal(renewed1.document.entries[0].supplier, "OpenRouter", "display name remains the first observed casing");
  const renewed2 = applyDshSupplierPolicyEvent(renewed1.document, { action: "record_fallback", supplier: "OpenRouter", now: t0 + 240_000 });
  assert.equal(renewed2.changed, false);
  assert.equal(renewed2.document.entries[0].cooldownUntil, t0 + 300_000);

  // 4m59s elapsed (1s remaining) still blocks every dispatch session.
  const at299 = t0 + 299_000;
  assert.equal(effectiveDshSupplierState(doc, "openrouter", at299), "cooldown");
  const views299 = listDshSupplierViews(doc, at299);
  assert.equal(views299.length, 1);
  assert.equal(views299[0].remainingSeconds, 1);
  assert.equal(formatDshSupplierRemaining(views299[0].remainingMs), "0 分 1 秒");
  assert.match(dshSupplierBlockMessage(views299[0], at299), /0 分 1 秒/);

  // Exactly 5m00s (now >= cooldownUntil): automatically available again, zero stale views/messages.
  const at300 = t0 + 300_000;
  assert.equal(effectiveDshSupplierState(doc, "openrouter", at300), "available");
  assert.deepEqual(listDshSupplierViews(doc, at300), []);
  const oldView = atOneSecond[0];
  assert.equal(dshSupplierBlockMessage(oldView, at300), null);

  // A fresh non-quota failure after expiry starts a brand-new 5-minute window from that event.
  const afterExpiry = applyDshSupplierPolicyEvent(doc, { action: "record_fallback", supplier: "OpenRouter", now: at300 });
  assert.equal(afterExpiry.changed, true);
  assert.equal(afterExpiry.document.revision, 2);
  assert.equal(afterExpiry.document.entries[0].cooldownUntil, at300 + 300_000);
});

test("R200-06 state machine: retired is terminal/downgrade-proof; cooldown or fallback hitting quota upgrades immediately to retired; restore clears it", async () => {
  const {
    applyDshSupplierPolicyEvent,
    createEmptyDshSupplierPolicyDocument,
    dshSupplierBlockMessage,
    effectiveDshSupplierState,
    listDshSupplierViews,
  } = await loadShared();
  const t0 = 1_810_000_000_000;
  const empty = createEmptyDshSupplierPolicyDocument(t0);

  // A record_fallback with a hard-quota errorText automatically upgrades to retirement (even from available).
  const upgradedFromAvailable = applyDshSupplierPolicyEvent(empty, {
    action: "record_fallback",
    supplier: "OpenRouter",
    errorText: "HTTP 402 insufficient_quota",
    now: t0,
  });
  assert.equal(upgradedFromAvailable.classification, "quota_exhausted");
  assert.equal(upgradedFromAvailable.document.revision, 1);
  assert.equal(effectiveDshSupplierState(upgradedFromAvailable.document, "OpenRouter", t0), "retired");
  assert.equal(upgradedFromAvailable.document.entries[0].status, "retired");
  assert.equal(upgradedFromAvailable.document.entries[0].cooldownUntil, null);
  assert.equal(upgradedFromAvailable.document.entries[0].retiredAt, t0);

  // Start with a cooldown, then a quota event immediately escalates it to retired and clears expiry.
  const cooled = applyDshSupplierPolicyEvent(empty, { action: "record_fallback", supplier: "OpenRouter", errorText: "503", now: t0 });
  const upgradedFromCooldown = applyDshSupplierPolicyEvent(cooled.document, {
    action: "record_fallback",
    supplier: "OpenRouter",
    errorText: "AllocationQuota.FreeTierOnly",
    now: t0 + 30_000,
  });
  assert.equal(upgradedFromCooldown.changed, true);
  assert.equal(upgradedFromCooldown.classification, "quota_exhausted");
  assert.equal(upgradedFromCooldown.document.revision, 2);
  assert.equal(effectiveDshSupplierState(upgradedFromCooldown.document, "openrouter", t0 + 30_000), "retired");
  assert.equal(upgradedFromCooldown.document.entries[0].cooldownUntil, null);
  assert.equal(upgradedFromCooldown.document.entries[0].retiredAt, t0 + 30_000);
  const retiredView = listDshSupplierViews(upgradedFromCooldown.document, t0 + 30_000)[0];
  assert.equal(retiredView.state, "retired");
  assert.equal(retiredView.remainingMs, 0);

  // Late non-quota events and fallback can never downgrade retired back into a 5-minute cooldown.
  const lateFallback = applyDshSupplierPolicyEvent(upgradedFromCooldown.document, {
    action: "record_fallback",
    supplier: "OpenRouter",
    errorText: "502 Bad Gateway",
    now: t0 + 60_000,
  });
  assert.equal(lateFallback.changed, false);
  assert.equal(lateFallback.document.revision, 2);
  assert.equal(lateFallback.document.entries[0].status, "retired");
  assert.equal(lateFallback.document.entries[0].cooldownUntil, null);
  assert.equal(effectiveDshSupplierState(lateFallback.document, "OpenRouter", t0 + 999_999_999), "retired");
  const retiredMessage = dshSupplierBlockMessage(retiredView, t0 + 999_999_999);
  assert.match(retiredMessage, /OpenRouter/);
  assert.match(retiredMessage, /额度耗尽/);
  assert.match(retiredMessage, /已退役/);
  assert.match(retiredMessage, /恢复可用/);
  assert.match(retiredMessage, /设置|详情/);

  // Explicit retire action always retires; task-level none errorText does not create cooldown or retire.
  const explicitRetire = applyDshSupplierPolicyEvent(empty, { action: "retire", supplier: "DeepSeek Direct", errorText: "余额不足", now: t0 });
  assert.equal(effectiveDshSupplierState(explicitRetire.document, "DeepSeek Direct", t0), "retired");
  const taskLevel = applyDshSupplierPolicyEvent(empty, {
    action: "record_fallback",
    supplier: "OpenRouter",
    errorText: "context_length_exceeded",
    now: t0,
  });
  assert.equal(taskLevel.changed, false);
  assert.equal(taskLevel.classification, "none");
  assert.equal(taskLevel.document.revision, 0);
  assert.equal(effectiveDshSupplierState(taskLevel.document, "OpenRouter", t0), "available");

  // restore clears retired OR cooldown, returns available and increments revision; restoring available is a no-op.
  const restoredRetired = applyDshSupplierPolicyEvent(upgradedFromCooldown.document, { action: "restore", supplier: "openrouter", now: t0 + 120_000 });
  assert.equal(restoredRetired.changed, true);
  assert.equal(restoredRetired.document.revision, 3);
  assert.equal(effectiveDshSupplierState(restoredRetired.document, "OpenRouter", t0 + 120_000), "available");
  assert.deepEqual(restoredRetired.document.entries, []);
  const restoreAgain = applyDshSupplierPolicyEvent(restoredRetired.document, { action: "restore", supplier: "OpenRouter", now: t0 + 121_000 });
  assert.equal(restoreAgain.changed, false);
  assert.equal(restoreAgain.document.revision, 3);

  const restoredCooldown = applyDshSupplierPolicyEvent(cooled.document, { action: "restore", supplier: "OpenRouter", now: t0 + 60_000 });
  assert.equal(restoredCooldown.document.revision, 2);
  assert.equal(effectiveDshSupplierState(restoredCooldown.document, "OpenRouter", t0 + 60_000), "available");
});

/* --------------------------------------------------------------------------------------------- */
/* Service: persistence, sanitization, revision, broadcast                                        */
/* --------------------------------------------------------------------------------------------- */

test("R200-07 server persistence: atomic file under PASEO_HOME/plugin-data, sanitized reason, active cooldown & retired survive reload, restore persists", async (t) => {
  const shared = await loadShared();
  const server = await loadServer();
  const dir = await tempDir(t);
  const paseoHome = join(dir, "paseo-home");
  const homeDir = join(dir, "home");
  const env = { PASEO_HOME: paseoHome };
  const expectedFile = join(paseoHome, "plugin-data", "cross-host-orchestrator", shared.DSH_SUPPLIER_POLICY_FILE);
  assert.equal(server.resolveDshSupplierPolicyFilePath(env, homeDir), expectedFile);
  assert.equal(
    server.resolveDshSupplierPolicyFilePath({}, homeDir),
    join(homeDir, ".paseo", "plugin-data", "cross-host-orchestrator", shared.DSH_SUPPLIER_POLICY_FILE),
  );

  let now = 1_820_000_000_000;
  const pushes = [];
  const options = {
    env,
    homeDir,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["srv-a"],
    invokeRemote: async (serverId, doc) => {
      pushes.push({ serverId, revision: doc.revision, entries: JSON.parse(JSON.stringify(doc.entries)) });
      return { accepted: true, revision: doc.revision };
    },
  };
  const svc = server.createDshSupplierPolicyService(options);
  const out = await svc.applySupplierEvent({
    action: "record_fallback",
    supplier: "OpenRouter",
    errorText: "502 upstream failed at C:\\Users\\Alice\\secret-file.txt mailed alice@example.com",
  });
  assert.equal(out.changed, true);
  assert.equal(out.revision, 1);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].serverId, "srv-a");
  assert.equal(pushes[0].revision, 1);
  assert.equal(pushes[0].entries[0].status, "cooldown");
  assert.equal(out.broadcast.delivered, 1);
  assert.equal(out.broadcast.failed, 0);

  // Atomic persistence: only the official file exists (no leftover temp file), reason is sanitized+bounded.
  const entries = await readdir(join(paseoHome, "plugin-data", "cross-host-orchestrator"));
  assert.deepEqual(entries, [shared.DSH_SUPPLIER_POLICY_FILE]);
  const raw = await readFile(expectedFile, "utf8");
  assert.equal(raw.includes("Alice"), false, "absolute path must be redacted before persistence");
  assert.equal(raw.includes("secret-file.txt"), false);
  assert.equal(raw.includes("alice@example.com"), false, "e-mail must be redacted before persistence");
  const saved = JSON.parse(raw);
  assert.equal(shared.dshSupplierPolicyDocumentSchema.safeParse(saved).success, true);
  assert.equal(saved.version, 1);
  assert.equal(saved.revision, 1);
  assert.equal(saved.entries[0].reason.length <= 200, true);
  assert.match(saved.entries[0].reason, /路径已隐藏/);

  // Reload preserves the active cooldown and its original absolute deadline.
  now += 60_000;
  const reloaded = server.createDshSupplierPolicyService(options);
  assert.equal(reloaded.getRevision(), 1);
  let views = reloaded.getSupplierViews();
  assert.equal(views.length, 1);
  assert.equal(views[0].state, "cooldown");
  assert.equal(views[0].remainingSeconds, 240);
  assert.equal(views[0].cooldownUntil, 1_820_000_000_000 + 300_000);

  // After reload, exact expiry still auto-recovers without any write.
  now = 1_820_000_000_000 + 300_000;
  assert.deepEqual(reloaded.getSupplierViews(), []);
  assert.equal(reloaded.getCreateBlockMessage({ config: { provider: "dsh-managed", model: '["OpenRouter","deepseek-v4"]', labels: { requirement: "R200" } } }), null);

  // Retirement survives another reload; restore from a reloaded service increments revision and persists empty state.
  now = 1_820_000_000_000 + 310_000;
  const retiredOut = await reloaded.applySupplierEvent({ action: "retire", supplier: "OpenRouter", errorText: "insufficient_quota" });
  assert.equal(retiredOut.revision, 2);
  const reloadedRetired = server.createDshSupplierPolicyService(options);
  assert.equal(reloadedRetired.getSupplierViews()[0].state, "retired");
  now += 999_999_999;
  const restored = await reloadedRetired.restoreSupplier("OpenRouter");
  assert.equal(restored.changed, true);
  assert.equal(restored.revision, 3);
  assert.deepEqual(reloadedRetired.getSupplierViews(), []);
  const reloadedAfterRestore = server.createDshSupplierPolicyService(options);
  assert.equal(reloadedAfterRestore.getRevision(), 3);
  assert.deepEqual(reloadedAfterRestore.getSupplierViews(), []);
});

test("R200-08 server manual events broadcast every revision to all targets, isolate bounded failures, and restore via RPC contract", async (t) => {
  const server = await loadServer();
  const shared = await loadShared();
  const schedulerShared = await import("../shared/scheduler.ts");
  const dir = await tempDir(t);
  let now = 1_830_000_000_000;
  const calls = [];
  const svc = server.createDshSupplierPolicyService({
    dataDir: dir,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["srv-a", "srv-b"],
    pushTimeoutMs: 40,
    pushOverallTimeoutMs: 300,
    invokeRemote: async (serverId, doc) => {
      calls.push({ serverId, revision: doc.revision, entries: JSON.parse(JSON.stringify(doc.entries)) });
      if (serverId === "srv-b") throw new Error("simulated offline");
      return { accepted: true, revision: doc.revision };
    },
  });
  const fb = await svc.applySupplierEvent({ action: "record_fallback", supplier: "OpenRouter", errorText: "503" });
  assert.equal(fb.revision, 1);
  assert.equal(fb.broadcast.delivered, 1);
  assert.equal(fb.broadcast.failed, 1);
  assert.deepEqual(calls.map((c) => [c.serverId, c.revision]).sort(), [["srv-a", 1], ["srv-b", 1]]);
  const ret = await svc.applySupplierEvent({ action: "retire", supplier: "OpenRouter", errorText: "insufficient_quota" });
  assert.equal(ret.revision, 2);
  assert.equal(ret.views[0].state, "retired");
  assert.equal(calls.filter((c) => c.revision === 2).length, 2);
  const late = await svc.applySupplierEvent({ action: "record_fallback", supplier: "OpenRouter", errorText: "502" });
  assert.equal(late.changed, false);
  assert.equal(late.revision, 2, "late non-quota event never downgrades or bumps revision");
  const restored = await svc.restoreSupplier("OpenRouter");
  assert.equal(restored.changed, true);
  assert.equal(restored.revision, 3);
  assert.deepEqual(restored.views, []);
  assert.equal(calls.filter((c) => c.revision === 3).length, 2);

  // Bounded timeout counts as failure but never blocks other hosts or throws out of the tool event.
  let hangCalls = 0;
  const timedSvc = server.createDshSupplierPolicyService({
    dataDir: null,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["srv-hang"],
    pushTimeoutMs: 25,
    pushOverallTimeoutMs: 80,
    invokeRemote: () => {
      hangCalls += 1;
      return new Promise(() => {});
    },
  });
  const started = Date.now();
  const timed = await timedSvc.applySupplierEvent({ action: "record_fallback", supplier: "Slow", reason: "503" });
  assert.equal(timed.changed, true);
  assert.equal(timed.broadcast.failed, 1);
  assert.equal(timed.broadcast.delivered, 0);
  assert.ok(Date.now() - started < 1000, "bounded push must finish even if a target never responds");
  assert.equal(hangCalls, 1);

  // Strict RPC + view contracts: old scheduler schemas stay v0.12.6-strict; DSH has dedicated RPCs.
  assert.equal(shared.syncDshSupplierPolicyRpc.name, "cross-host-orchestrator.sync-dsh-supplier-policy");
  const doc = svc.getDocument();
  assert.equal(shared.syncDshSupplierPolicyRpc.input.safeParse(doc).success, true);
  assert.equal(shared.syncDshSupplierPolicyRpc.input.safeParse({ ...doc, extra: true }).success, false);
  const legacyView = {
    version: 1,
    role: "controller",
    generatedAt: new Date(now).toISOString(),
    doorbellPaused: false,
    summaryLine: "当前无任务被主机资源卡住 · 暂无运行中会话",
    hosts: [],
    doorbells: [],
  };
  assert.equal(schedulerShared.orchestratorViewSchema.safeParse(legacyView).success, true);
  const newView = { ...legacyView, dshSuppliers: [] };
  assert.equal(schedulerShared.orchestratorViewSchema.safeParse(newView).success, false);
  assert.equal(schedulerShared.setSchedulerControlInputSchema.safeParse({ action: "restore_dsh_supplier", supplier: "OpenRouter" }).success, false);
  assert.equal(shared.getDshSupplierPolicyViewRpc.output.safeParse({ dshSuppliers: svc.getSupplierViews(now) }).success, true);
  assert.equal(shared.getDshSupplierPolicyViewRpc.output.safeParse({ dshSuppliers: [], legacy: true }).success, false);
  assert.equal(shared.restoreDshSupplierRpc.input.safeParse({ supplier: "OpenRouter" }).success, true);
  assert.equal(shared.restoreDshSupplierRpc.input.safeParse({ supplier: "  " }).success, false);
  assert.equal(shared.restoreDshSupplierRpc.input.safeParse({ supplier: "OpenRouter", extra: 1 }).success, false);
});

test("R200-09 dedicated get-dsh-supplier-facts RPC carries strict DSH revision/failure/AG facts while v0.12.6 get-host-resources snapshot stays unchanged", async () => {
  const shared = await loadShared();
  const hostShared = await import("../shared/host-resources.ts");
  const legacy = validSnapshot();
  assert.equal(hostShared.hostResourcesSnapshotSchema.safeParse(legacy).success, true);
  assert.equal(Object.prototype.hasOwnProperty.call(hostShared.hostResourcesSnapshotSchema.parse(legacy), "dshPolicyRevision"), false);
  const fields = {
    dshPolicyRevision: 4,
    dshRecentFailures: [{ eventId: "e1", supplier: "OpenRouter", kind: "non_quota", parentAgentId: "parent-1", failedAt: 1000 }],
    dshRecentAgChildren: [{ eventId: "ag1", parentAgentId: "parent-1", createdAt: 2000 }],
  };
  // Old strict snapshot must reject DSH fields entirely (they are forbidden on get-host-resources).
  assert.equal(hostShared.hostResourcesSnapshotSchema.safeParse({ ...legacy, ...fields }).success, false);
  const facts = shared.getDshSupplierFactsRpc.output.parse(fields);
  assert.equal(facts.dshPolicyRevision, 4);
  assert.equal(facts.dshRecentFailures[0].kind, "non_quota");
  assert.equal(facts.dshRecentAgChildren[0].parentAgentId, "parent-1");
  for (const [field, value] of [
    ["dshPolicyRevision", -1],
    ["dshPolicyRevision", 1.5],
    ["dshRecentFailures", [{ eventId: "e1", supplier: "X", kind: "none", parentAgentId: null, failedAt: 1 }]],
    ["dshRecentFailures", [{ eventId: "e1", supplier: "X", kind: "non_quota", parentAgentId: null, failedAt: 1, reason: "leak" }]],
    ["dshRecentAgChildren", [{ eventId: "ag", parentAgentId: "p", createdAt: 1, extra: true }]],
  ]) {
    assert.equal(shared.getDshSupplierFactsRpc.output.safeParse({ ...fields, [field]: value }).success, false, `${field}=${JSON.stringify(value)} must reject`);
  }
  assert.equal(shared.getDshSupplierFactsRpc.name, "cross-host-orchestrator.get-dsh-supplier-facts");
  assert.equal(shared.getDshSupplierFactsRpc.input.safeParse({}).success, true);
  assert.equal(shared.getDshSupplierFactsRpc.input.safeParse({ extra: true }).success, false);
});

test("R200-10 host-facts-client DaemonClient path exposes invoke(method,input) for sync RPC without changing get-host-resources", async () => {
  const { createHostFactsReader } = await import("../server/host-facts-client.ts");
  const shared = await loadShared();
  const calls = [];
  const origin = {
    invokePluginRpc: async (pluginId, method, input) => {
      calls.push({ pluginId, method, input });
      if (method === "cross-host-orchestrator.get-host-resources") return validSnapshot({ sampledAt: 123 });
      return { accepted: true, revision: 7 };
    },
    getConnectionState: () => ({ status: "connected" }),
    getLastServerInfoMessage: () => ({ serverId: "srv-local" }),
    getFrameCodecs: () => [],
    openHostRoute: async () => { throw new Error("remote route not used for local origin"); },
    closeHostRoute: () => {},
    cancelHostRoute: () => {},
    connect: async () => {},
    close: async () => {},
  };
  const reader = createHostFactsReader({ origin });
  try {
    const doc = { version: 1, revision: 7, entries: [], updatedAt: 1_900_000_000_000 };
    const result = await reader.invoke(shared.syncDshSupplierPolicyRpc.name, doc, { timeoutMs: 500 });
    assert.deepEqual(result, { accepted: true, revision: 7 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].pluginId, "cross-host-orchestrator");
    assert.equal(calls[0].method, "cross-host-orchestrator.sync-dsh-supplier-policy");
    assert.deepEqual(calls[0].input, doc);
    const facts = await reader.read("srv-local");
    assert.equal(facts.serverId, "srv-test");
    assert.equal(calls[1].method, "cross-host-orchestrator.get-host-resources");
  } finally {
    await reader.dispose();
  }
});

/* --------------------------------------------------------------------------------------------- */
/* Automatic observation + cross-host sync                                                       */
/* --------------------------------------------------------------------------------------------- */

test("R200-11 auto observation: quota_exhausted retires automatically, eventId dedupes, fields sanitized and queue bounded to 10 minutes / 20 entries", async (t) => {
  const server = await loadServer();
  const dir = await tempDir(t);
  let now = 1_840_000_000_000;
  const pushes = [];
  const svc = server.createDshSupplierPolicyService({
    dataDir: dir,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["srv-a", "srv-b"],
    invokeRemote: async (serverId, doc) => {
      pushes.push({ serverId, revision: doc.revision });
      return { accepted: true, revision: doc.revision };
    },
  });
  const quotaObs = await svc.observeTurnFailure({
    eventId: "turn-1",
    providerOrModel: '["OpenRouter","deepseek-v4"]',
    error: { code: "402", message: "insufficient_quota" },
    parentAgentId: "parent-1",
  });
  assert.equal(quotaObs.changed, true);
  assert.equal(quotaObs.classification, "quota_exhausted");
  assert.equal(quotaObs.document?.revision ?? svc.getRevision(), 1);
  assert.equal(svc.getSupplierViews()[0].state, "retired");
  assert.deepEqual(pushes.map((p) => [p.serverId, p.revision]).sort(), [["srv-a", 1], ["srv-b", 1]]);
  let fields = svc.getSnapshotFields();
  assert.equal(fields.dshPolicyRevision, 1);
  assert.equal(fields.dshRecentFailures.length, 1);
  assert.deepEqual(Object.keys(fields.dshRecentFailures[0]).sort(), ["eventId", "failedAt", "kind", "parentAgentId", "supplier"]);
  assert.deepEqual(fields.dshRecentFailures[0], {
    eventId: "turn-1",
    supplier: "OpenRouter",
    kind: "quota_exhausted",
    parentAgentId: "parent-1",
    failedAt: now,
  });
  const dup = await svc.observeTurnFailure({
    eventId: "turn-1",
    providerOrModel: '["OpenRouter","deepseek-v4"]',
    error: { code: "402", message: "insufficient_quota" },
    parentAgentId: "parent-1",
  });
  assert.equal(dup.changed, false);
  assert.equal(dup.duplicate, true);
  assert.equal(svc.getRevision(), 1);
  assert.equal(pushes.length, 2, "duplicate eventId must not re-broadcast");
  assert.equal(svc.getSnapshotFields().dshRecentFailures.length, 1);

  // Queue sanitation: sensitive path/e-mail in agent/event ids are redacted; only five whitelisted fields remain.
  await svc.observeTurnFailure({
    eventId: "evt-alice@example.com",
    providerOrModel: "OpenRouter",
    error: { code: "503", message: "upstream unavailable" },
    parentAgentId: "C:\\Users\\Alice\\private-agent",
  });
  fields = svc.getSnapshotFields();
  const serialized = JSON.stringify(fields.dshRecentFailures);
  assert.equal(serialized.includes("Alice"), false);
  assert.equal(serialized.includes("private-agent"), false);
  assert.equal(serialized.includes("alice@example.com"), false);
  for (const item of fields.dshRecentFailures) {
    assert.deepEqual(Object.keys(item).sort(), ["eventId", "failedAt", "kind", "parentAgentId", "supplier"]);
  }

  // Fresh service for queue bounds / retention.
  const queueSvc = server.createDshSupplierPolicyService({ dataDir: null, now: () => now, isController: () => true });
  for (let i = 0; i < 25; i += 1) {
    await queueSvc.observeTurnFailure({
      eventId: `queue-${i}`,
      providerOrModel: `Supplier-${i % 3}`,
      error: { code: "503", message: "overloaded" },
      parentAgentId: `parent-${i}`,
      failedAt: now + i,
    });
  }
  const queued = queueSvc.getSnapshotFields().dshRecentFailures;
  assert.equal(queued.length, 20);
  assert.equal(queued[0].eventId, "queue-5");
  assert.equal(queued[19].eventId, "queue-24");
  now += 10 * 60_000 + 30;
  assert.deepEqual(queueSvc.getSnapshotFields().dshRecentFailures, []);
});

test("R200-12 auto observation: non-quota failure + antigravity child under same parent within 10 minutes triggers 5-minute cooldown; other parents/providers/expired window do not", async (t) => {
  const server = await loadServer();
  const dir = await tempDir(t);
  let now = 1_850_000_000_000;
  const pushes = [];
  const svc = server.createDshSupplierPolicyService({
    dataDir: dir,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["srv-a"],
    invokeRemote: async (serverId, doc) => {
      pushes.push({ serverId, revision: doc.revision });
      return { accepted: true, revision: doc.revision };
    },
  });
  const fail = await svc.observeTurnFailure({
    eventId: "turn-2",
    providerOrModel: 'dsh-managed/["OpenRouter","deepseek-v4"]',
    error: { code: "502", message: "Bad Gateway" },
    parentAgentId: "parent-2",
  });
  assert.equal(fail.changed, false);
  assert.equal(fail.classification, "non_quota");
  assert.equal(svc.getRevision(), 0);
  assert.deepEqual(svc.getSupplierViews(), []);
  assert.equal(pushes.length, 0);

  const otherProvider = await svc.observeAgentCreated({ agentId: "ag-claude", provider: "claude", parentAgentId: "parent-2" });
  assert.equal(otherProvider.changed, false);
  const otherParent = await svc.observeAgentCreated({ agentId: "ag-other", provider: "antigravity/gemini-4-neon", parentAgentId: "parent-other" });
  assert.equal(otherParent.changed, false);
  assert.deepEqual(svc.getSupplierViews(), []);

  now += 30_000;
  const correlated = await svc.observeAgentCreated({ agentId: "ag-1", provider: "antigravity/gemini-4-neon", parentAgentId: "parent-2" });
  assert.equal(correlated.changed, true);
  assert.equal(svc.getRevision(), 1);
  const views = svc.getSupplierViews();
  assert.equal(views.length, 1);
  assert.equal(views[0].supplier, "OpenRouter");
  assert.equal(views[0].state, "cooldown");
  assert.equal(views[0].cooldownUntil, now + 300_000);
  assert.deepEqual(pushes, [{ serverId: "srv-a", revision: 1 }]);

  const dupChild = await svc.observeAgentCreated({ agentId: "ag-1", provider: "antigravity/gemini-4-neon", parentAgentId: "parent-2" });
  assert.equal(dupChild.changed, false);
  assert.equal(svc.getRevision(), 1);
  assert.equal(pushes.length, 1);

  // At 5 minutes exact, cooldown auto-clears and the old child event must not retrigger.
  now += 300_000;
  assert.deepEqual(svc.getSupplierViews(), []);
  const replayOldChild = await svc.observeAgentCreated({ agentId: "ag-1", provider: "antigravity/gemini-4-neon", parentAgentId: "parent-2" });
  assert.equal(replayOldChild.changed, false);
  assert.equal(svc.getRevision(), 1);

  // A failure older than the 10-minute association window must not cool when AG arrives later.
  await svc.observeTurnFailure({
    eventId: "turn-old",
    providerOrModel: "DeepSeek Direct",
    error: { code: "503", message: "service unavailable" },
    parentAgentId: "parent-old",
  });
  now += 10 * 60_000 + 1;
  const lateChild = await svc.observeAgentCreated({ agentId: "ag-late", provider: "antigravity", parentAgentId: "parent-old" });
  assert.equal(lateChild.changed, false);
  assert.deepEqual(svc.getSupplierViews(), []);
});

test("R200-13 cross-host sync: worker records/queues failure without broadcasting, controller ingests snapshot to retire/cooldown and broadcasts, lagging revision gets targeted backfill, stale sync rejected", async (t) => {
  const server = await loadServer();
  const dir = await tempDir(t);
  let now = 1_860_000_000_000;
  const pushes = [];
  const factsByWorker = new Map();
  let controllerTargets = ["srv-worker"];
  const controller = server.createDshSupplierPolicyService({
    dataDir: join(dir, "controller"),
    now: () => now,
    isController: () => true,
    getTargetHosts: () => controllerTargets,
    fetchRemoteFacts: async (serverId) => factsByWorker.get(serverId),
    invokeRemote: async (serverId, doc) => {
      pushes.push({ serverId, revision: doc.revision, document: JSON.parse(JSON.stringify(doc)) });
      return { accepted: true, revision: doc.revision };
    },
  });
  const worker = server.createDshSupplierPolicyService({
    dataDir: join(dir, "worker"),
    now: () => now,
    isController: () => false,
    getTargetHosts: () => ["srv-worker"],
    invokeRemote: async () => { throw new Error("worker must never broadcast"); },
  });

  const workerQuota = await worker.observeTurnFailure({
    eventId: "worker-turn-1",
    providerOrModel: '["OpenRouter","deepseek-v4"]',
    error: { code: "insufficient_quota" },
    parentAgentId: "parent-w",
  });
  assert.equal(workerQuota.changed, true);
  assert.equal(worker.getRevision(), 0, "worker optimistic local state never invents a controller revision");
  assert.equal(worker.getSupplierViews()[0].state, "retired");
  const workerFields = worker.getSnapshotFields();
  assert.equal(workerFields.dshPolicyRevision, 0);
  assert.equal(workerFields.dshRecentFailures[0].eventId, "worker-turn-1");
  assert.equal(pushes.length, 0);

  factsByWorker.set("srv-worker", workerFields);
  const ingested = await controller.syncDshFactsFromTargets();
  assert.equal(ingested.changed, true);
  assert.equal(controller.getRevision(), 1);
  assert.equal(controller.getSupplierViews()[0].supplier, "OpenRouter");
  assert.equal(controller.getSupplierViews()[0].state, "retired");
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].serverId, "srv-worker");
  assert.equal(pushes[0].revision, 1);

  const applied = worker.applySyncedPolicy(pushes[0].document);
  assert.equal(applied.accepted, true);
  assert.equal(applied.revision, 1);
  assert.equal(worker.getRevision(), 1);
  assert.equal(worker.getSupplierViews()[0].state, "retired");
  const workerReloaded = server.createDshSupplierPolicyService({ dataDir: join(dir, "worker"), now: () => now, isController: () => false });
  assert.equal(workerReloaded.getRevision(), 1);
  assert.equal(workerReloaded.getSupplierViews()[0].state, "retired");

  // Restore on controller increments revision, broadcasts, and target applies it.
  const restored = await controller.restoreSupplier("OpenRouter");
  assert.equal(restored.revision, 2);
  assert.equal(pushes.length, 2);
  assert.equal(pushes[1].revision, 2);
  assert.equal(worker.applySyncedPolicy(pushes[1].document).revision, 2);
  assert.deepEqual(worker.getSupplierViews(), []);

  // Stale revision is rejected and cannot roll back newer state.
  const stale = worker.applySyncedPolicy(pushes[0].document);
  assert.equal(stale.accepted, false);
  assert.equal(stale.revision, 2);
  assert.equal(worker.getRevision(), 2);
  assert.deepEqual(worker.getSupplierViews(), []);

  // Controller picks up a lagging target revision from facts and pushes the current authoritative document.
  const pushedBefore = pushes.length;
  factsByWorker.set("srv-worker", { dshPolicyRevision: 1, dshRecentFailures: [], dshRecentAgChildren: [] });
  const backfill = await controller.syncDshFactsFromTargets();
  assert.equal(backfill.changed, false);
  assert.equal(backfill.revision, 2);
  assert.equal(controller.getRevision(), 2);
  assert.equal(pushes.length, pushedBefore + 1);
  assert.equal(pushes.at(-1).revision, 2);
  assert.equal(pushes.at(-1).serverId, "srv-worker");

  // Equal revision does not spam another push.
  factsByWorker.set("srv-worker", { dshPolicyRevision: 2, dshRecentFailures: [], dshRecentAgChildren: [] });
  const noop = await controller.syncDshFactsFromTargets();
  assert.equal(noop.changed, false);
  assert.equal(pushes.length, pushedBefore + 1);

  // AG fallback observed on a worker also propagates through facts and cools on the controller.
  const worker2 = server.createDshSupplierPolicyService({ dataDir: join(dir, "worker2"), now: () => now, isController: () => false });
  await worker2.observeTurnFailure({
    eventId: "worker-turn-2",
    providerOrModel: '["Qwen Cloud","qwen4-max"]',
    error: { code: "429", message: "Too Many Requests" },
    parentAgentId: "parent-w2",
  });
  await worker2.observeAgentCreated({ agentId: "worker-ag-2", provider: "antigravity/gemini-4-neon", parentAgentId: "parent-w2" });
  assert.equal(worker2.getSupplierViews()[0].state, "cooldown");
  const worker2Fields = worker2.getSnapshotFields();
  assert.equal(worker2Fields.dshPolicyRevision, 0);
  const beforePush = pushes.length;
  controllerTargets = ["srv-worker", "srv-worker-2"];
  factsByWorker.set("srv-worker-2", worker2Fields);
  const cooled = await controller.syncDshFactsFromTargets();
  assert.equal(cooled.changed, true);
  assert.equal(controller.getRevision(), 3);
  const qwen = controller.getSupplierViews().find((view) => view.supplier === "Qwen Cloud");
  assert.ok(qwen);
  assert.equal(qwen.state, "cooldown");
  assert.ok(qwen.cooldownUntil <= now + 300_000 && qwen.cooldownUntil >= now + 299_000);
  assert.ok(pushes.slice(beforePush).some((push) => push.serverId === "srv-worker" && push.revision === 3));
});

/* --------------------------------------------------------------------------------------------- */
/* Hooks: turn.after / create.after / create.before                                              */
/* --------------------------------------------------------------------------------------------- */

test("R200-14 hooks: agent.turn.after auto-retires quota failures from snapshot model + timeline evidence, ignores task-level/non-DSH/turn mismatches, dedupes eventId", async (t) => {
  const server = await loadServer();
  const dir = await tempDir(t);
  let now = 1_870_000_000_000;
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
  const hooks = new Map();
  const mockServer = {
    addHook: (name, handler) => {
      hooks.set(name, handler);
      return () => { if (hooks.get(name) === handler) hooks.delete(name); };
    },
  };
  const cleanup = server.registerDshSupplierPolicyHooks(mockServer, service);
  assert.deepEqual([...hooks.keys()].sort(), ["agent.archive.after", "agent.close.after", "agent.create.after", "agent.create.before", "agent.open.before", "agent.turn.after"]);
  const turnAfter = hooks.get("agent.turn.after");
  const ctx = (paseo) => ({ paseo, signal: new AbortController().signal });
  const agentBase = { id: "agent-1", workspaceId: null, parentAgentId: "parent-1", provider: "dsh-managed", cwd: "/x", title: null, background: false, metadata: {} };

  // Quota evidence arrives in timeline (generic outcome error alone looks non-quota).
  let timelineCalls = 0;
  const makePaseo = ({ model = '["OpenRouter","deepseek-v4"]', outcomeText, timelineItems = [] } = {}) => ({
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { id, provider: "dsh-managed", model, lastError: null, labels: {} } }),
        current: () => null,
        timeline: {
          refetch: async () => {
            timelineCalls += 1;
            return { entries: timelineItems };
          },
        },
      }),
    },
  });
  await turnAfter(
    {
      agent: agentBase,
      turnId: "turn-quota",
      outcome: { kind: "failed", error: { code: "provider_error", message: "Provider request failed" } },
    },
    ctx(makePaseo({
      timelineItems: [
        { provider: "dsh", turnId: "other-turn", item: { type: "error", message: "insufficient_quota belongs to another turn" } },
        { provider: "dsh", turnId: "turn-quota", item: { type: "notification", level: "error", message: "quota exhausted on AllocationQuota" } },
      ],
    })),
  );
  assert.equal(timelineCalls, 1);
  assert.equal(service.getRevision(), 1);
  assert.equal(service.getSupplierViews()[0].supplier, "OpenRouter");
  assert.equal(service.getSupplierViews()[0].state, "retired");
  assert.deepEqual(pushes, [{ serverId: "srv-a", revision: 1 }]);
  const recent = service.getSnapshotFields().dshRecentFailures;
  assert.equal(recent.length, 1);
  assert.equal(recent[0].kind, "quota_exhausted");
  assert.equal(recent[0].parentAgentId, "parent-1");

  // Duplicate delivery of the exact same turn eventId is deduped.
  await turnAfter(
    {
      agent: agentBase,
      turnId: "turn-quota",
      outcome: { kind: "failed", error: { code: "provider_error", message: "Provider request failed" } },
    },
    ctx(makePaseo({
      timelineItems: [{ provider: "dsh", turnId: "turn-quota", item: { type: "notification", level: "error", message: "quota exhausted on AllocationQuota" } }],
    })),
  );
  assert.equal(service.getRevision(), 1);
  assert.equal(pushes.length, 1);
  assert.equal(service.getSnapshotFields().dshRecentFailures.length, 1);

  // Timeline evidence from another turnId must NOT be applied: real supplier-unavailable primary stays non_quota (no retire).
  const otherTurnService = server.createDshSupplierPolicyService({ dataDir: null, now: () => now, isController: () => true });
  const otherHooks = new Map();
  server.registerDshSupplierPolicyHooks({ addHook: (name, handler) => { otherHooks.set(name, handler); return () => {}; } }, otherTurnService);
  await otherHooks.get("agent.turn.after")(
    { agent: { ...agentBase, id: "agent-2", parentAgentId: "parent-2" }, turnId: "turn-mismatch", outcome: { kind: "failed", error: { code: "503", message: "service_unavailable" } } },
    ctx(makePaseo({ timelineItems: [{ provider: "dsh", turnId: "different", item: { type: "error", message: "insufficient_quota other turn" } }] })),
  );
  assert.equal(otherTurnService.getRevision(), 0);
  assert.deepEqual(otherTurnService.getSupplierViews(), []);
  assert.equal(otherTurnService.getSnapshotFields().dshRecentFailures.length, 1);
  assert.equal(otherTurnService.getSnapshotFields().dshRecentFailures[0].kind, "non_quota");

  // Task-level failure (context_length_exceeded) is none: no cooldown, no retirement, no queue event, no timeline needed.
  let taskTimelineCalls = 0;
  await otherHooks.get("agent.turn.after")(
    { agent: { ...agentBase, id: "agent-3" }, turnId: "turn-task", outcome: { kind: "failed", error: { code: "context_length_exceeded", message: "context_length_exceeded" } } },
    ctx({
      agents: {
        ref: (id) => ({
          refresh: async () => ({ agent: { id, provider: "dsh-managed", model: '["OpenRouter","deepseek-v4"]', lastError: null, labels: {} } }),
          current: () => null,
          timeline: { refetch: async () => { taskTimelineCalls += 1; return { entries: [] }; } },
        }),
      },
    }),
  );
  assert.equal(taskTimelineCalls, 0);
  assert.equal(otherTurnService.getRevision(), 0);
  assert.deepEqual(otherTurnService.getSupplierViews(), []);
  assert.equal(otherTurnService.getSnapshotFields().dshRecentFailures.some((event) => event.kind === "quota_exhausted"), false);

  // Non-DSH-provider failures and canceled/completed outcomes are ignored.
  await otherHooks.get("agent.turn.after")(
    { agent: { ...agentBase, id: "agent-claude", provider: "claude" }, turnId: "turn-claude", outcome: { kind: "failed", error: { message: "insufficient_quota" } } },
    ctx(makePaseo({})),
  );
  await otherHooks.get("agent.turn.after")(
    { agent: { ...agentBase, id: "agent-cancel" }, turnId: "turn-cancel", outcome: { kind: "canceled", reason: "user" } },
    ctx(makePaseo({})),
  );
  assert.equal(otherTurnService.getRevision(), 0);

  cleanup();
  assert.equal(hooks.size, 0, "cleanup removes all policy hooks");
});

test("R200-15 hooks: non-quota turn failure followed by same-parent antigravity agent.create.after cools for 5 minutes and broadcasts; automatic cooldown never renews", async (t) => {
  const server = await loadServer();
  const dir = await tempDir(t);
  let now = 1_880_000_000_000;
  const pushes = [];
  const service = server.createDshSupplierPolicyService({
    dataDir: dir,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["srv-a", "srv-b"],
    invokeRemote: async (serverId, doc) => {
      pushes.push({ serverId, revision: doc.revision });
      return { accepted: true, revision: doc.revision };
    },
  });
  const hooks = new Map();
  const cleanup = server.registerDshSupplierPolicyHooks({
    addHook: (name, handler) => { hooks.set(name, handler); return () => { hooks.delete(name); }; },
  }, service);
  const paseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { id, provider: "dsh-managed", model: '["OpenRouter","deepseek-v4"]', lastError: null, labels: {} } }),
        current: () => null,
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  };
  const parentAgentId = "controller-parent-9";
  await hooks.get("agent.turn.after")(
    {
      agent: { id: "dsh-child-1", workspaceId: null, parentAgentId, provider: "dsh-managed", cwd: "/x", title: null, background: false, metadata: {} },
      turnId: "turn-nonquota",
      outcome: { kind: "failed", error: { code: "503", message: "service_unavailable: 503 Service Unavailable" } },
    },
    { paseo, signal: new AbortController().signal },
  );
  assert.equal(service.getRevision(), 0);
  assert.deepEqual(service.getSupplierViews(), []);
  assert.equal(pushes.length, 0);
  assert.equal(service.getSnapshotFields().dshRecentFailures[0].kind, "non_quota");

  now += 20_000;
  await hooks.get("agent.create.after")(
    { agent: { id: "ag-child-1", workspaceId: null, parentAgentId, provider: "antigravity/gemini-4-neon", cwd: "/x", title: null, background: false, metadata: {} } },
    { paseo, signal: new AbortController().signal },
  );
  assert.equal(service.getRevision(), 1);
  const view = service.getSupplierViews()[0];
  assert.equal(view.supplier, "OpenRouter");
  assert.equal(view.state, "cooldown");
  assert.equal(view.cooldownUntil, now + 300_000);
  assert.deepEqual(pushes.map((p) => [p.serverId, p.revision]).sort(), [["srv-a", 1], ["srv-b", 1]]);

  // Late duplicate failure/agent events during active cooldown must not extend the window.
  await hooks.get("agent.turn.after")(
    {
      agent: { id: "dsh-child-1", workspaceId: null, parentAgentId, provider: "dsh-managed", cwd: "/x", title: null, background: false, metadata: {} },
      turnId: "turn-nonquota-2",
      outcome: { kind: "failed", error: { code: "502", message: "Bad Gateway" } },
    },
    { paseo, signal: new AbortController().signal },
  );
  await hooks.get("agent.create.after")(
    { agent: { id: "ag-child-2", workspaceId: null, parentAgentId, provider: "antigravity/gemini-4-neon", cwd: "/x", title: null, background: false, metadata: {} } },
    { paseo, signal: new AbortController().signal },
  );
  assert.equal(service.getRevision(), 1);
  assert.equal(service.getSupplierViews()[0].cooldownUntil, now + 300_000);
  assert.equal(pushes.length, 2);

  now += 300_000;
  assert.deepEqual(service.getSupplierViews(), []);
  cleanup();
});

test("R200-16 real two-stage create.before(metadata)+open.before(labels) blocks dispatched DSH sessions in cooldown/retired with clear messages, but never blocks manual UI sessions or non-DSH providers", async (t) => {
  const server = await loadServer();
  const dir = await tempDir(t);
  let now = 1_890_000_000_000;
  const service = server.createDshSupplierPolicyService({ dataDir: dir, now: () => now, isController: () => true, getTargetHosts: () => [] });
  const hooks = new Map();
  server.registerDshSupplierPolicyHooks({
    addHook: (name, handler) => { hooks.set(name, handler); return () => { hooks.delete(name); }; },
  }, service);
  const createBefore = hooks.get("agent.create.before");
  const openBefore = hooks.get("agent.open.before");
  const ctx = { paseo: {}, signal: new AbortController().signal };
  const baseConfig = { provider: "dsh-managed", model: '["OpenRouter","deepseek-v4"]', cwd: "E:\\ai-workspace" };
  const call = async ({ config = baseConfig, labels = {}, reason = "create", agentId = "child-real-shape" }) => {
    const prepared = await createBefore({ request: { config, metadata: { keep: "1" }, workspaceId: "w1" } }, ctx);
    const request = {
      agentId,
      workspaceId: "w1",
      provider: config.provider,
      cwd: config.cwd,
      reason,
      purpose: "interactive",
      title: null,
      background: false,
      labels,
      ...(prepared?.metadata ? { metadata: prepared.metadata } : {}),
    };
    return await openBefore({ request }, ctx);
  };

  await service.applySupplierEvent({ action: "record_fallback", supplier: "OpenRouter", errorText: "503 upstream unavailable" });
  for (const labels of [
    { requirement: "R200" },
    { "paseo.parent-agent-id": "parent-2" },
    { requirement: "R200", "paseo.parent-agent-id": "parent-1" },
  ]) {
    await assert.rejects(
      async () => await call({ labels }),
      (error) => {
        assert.match(error.message, /OpenRouter/);
        assert.match(error.message, /冷却中/);
        assert.match(error.message, /剩余/);
        assert.match(error.message, /\d+ 分 \d+ 秒/);
        assert.match(error.message, /自动恢复/);
        return true;
      },
    );
  }
  // Manual user-created session in the UI (no parent/labels/requirement) is never intercepted.
  assert.equal(await call({}), undefined);
  assert.equal(await call({ labels: { requirement: "  " } }), undefined);
  // Different provider is not touched by DSH policy.
  assert.equal(await call({ config: { provider: "antigravity/gemini-4-neon", model: "gemini-4-neon" }, labels: { requirement: "R200" } }), undefined);

  // At 4m59s still blocked with 1 second remaining; at exactly 5m00s allowed.
  now += 299_000;
  await assert.rejects(async () => await call({ labels: { requirement: "R200" } }), /0 分 1 秒/);
  now += 1_000;
  assert.equal(await call({ labels: { requirement: "R200" } }), undefined);

  // Retired blocks dispatched sessions until manual restore, and manual UI sessions remain allowed.
  await service.applySupplierEvent({ action: "retire", supplier: "OpenRouter", errorText: "insufficient_quota 余额不足" });
  await assert.rejects(
    async () => await call({ labels: { requirement: "R200" } }),
    (error) => {
      assert.match(error.message, /OpenRouter/);
      assert.match(error.message, /额度耗尽/);
      assert.match(error.message, /已退役/);
      assert.match(error.message, /恢复可用/);
      assert.match(error.message, /设置|详情/);
      return true;
    },
  );
  assert.equal(await call({}), undefined);
  await service.restoreSupplier("OpenRouter");
  assert.equal(await call({ labels: { requirement: "R200" } }), undefined);
});

/* --------------------------------------------------------------------------------------------- */
/* Single scheduler tool + orchestrator view/control                                              */
/* --------------------------------------------------------------------------------------------- */

test("R200-17 list_host_load exposes dshSupplierEvent record_fallback/retire/restore and always prints current cooldown/retired suppliers in text + structuredContent.dshSuppliers", async (t) => {
  const { createListHostLoadTool } = await import("../server/host-load-tool.ts");
  const server = await loadServer();
  const shared = await loadShared();
  const dir = await tempDir(t);
  let now = 1_900_000_000_000;
  const pushes = [];
  const dshPolicy = server.createDshSupplierPolicyService({
    dataDir: dir,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["srv-a"],
    invokeRemote: async (serverId, doc) => {
      pushes.push({ serverId, revision: doc.revision });
      return { accepted: true, revision: doc.revision };
    },
  });
  const snapshot = {
    generatedAt: new Date(now).toISOString(),
    source: "live",
    onlineRegisteredCount: 1,
    reachableRegisteredCount: 1,
    hosts: [{
      label: "公司-pc", serverId: "srv-a", isLocal: false, online: true, reachable: true, status: "ok",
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
  const tool = createListHostLoadTool({ service: { getSnapshot: async () => snapshot }, dshPolicy });
  assert.equal(tool.name, "list_host_load");
  const ctx = { agent: { id: "controller-1" }, paseo: {}, signal: new AbortController().signal };

  const initial = await tool.execute({}, ctx);
  assert.notEqual(initial.isError, true);
  assert.deepEqual(initial.structuredContent.dshSuppliers, []);
  assert.match(initial.text, /DSH 供应商策略/);
  assert.match(initial.text, /当前无冷却或退役供应商/);
  assert.ok(initial.text.indexOf("DSH 供应商策略") < initial.text.indexOf("跨主机实时负载"), "supplier summary is printed at the top of the human-readable result");

  const cool = await tool.execute({ dshSupplierEvent: { action: "record_fallback", supplier: "OpenRouter", errorText: "502 Bad Gateway upstream" } }, ctx);
  assert.notEqual(cool.isError, true);
  assert.equal(cool.structuredContent.dshSuppliers.length, 1);
  let view = cool.structuredContent.dshSuppliers[0];
  assert.equal(view.supplier, "OpenRouter");
  assert.equal(view.state, "cooldown");
  assert.equal(view.remainingSeconds, 300);
  assert.match(view.reason, /502 Bad Gateway/);
  assert.match(cool.text, /OpenRouter/);
  assert.match(cool.text, /冷却中/);
  assert.match(cool.text, /300 秒/);
  assert.match(cool.text, /502 Bad Gateway/);
  assert.equal(cool.structuredContent.dshSupplierEvent.revision, 1);
  assert.deepEqual(pushes, [{ serverId: "srv-a", revision: 1 }]);

  now += 1_000;
  const atOneSecond = await tool.execute({}, ctx);
  view = atOneSecond.structuredContent.dshSuppliers[0];
  assert.equal(view.state, "cooldown");
  assert.equal(view.remainingSeconds, 299);
  assert.match(atOneSecond.text, /4 分 59 秒/);
  assert.match(atOneSecond.text, /299 秒/);

  now += 298_000; // 4m59s elapsed => 1 second left, still blocked/listed
  const at299 = await tool.execute({}, ctx);
  assert.equal(at299.structuredContent.dshSuppliers[0].remainingSeconds, 1);
  assert.match(at299.text, /0 分 1 秒/);

  now += 1_000; // exactly 5m00s => auto recovered
  const expired = await tool.execute({}, ctx);
  assert.deepEqual(expired.structuredContent.dshSuppliers, []);
  assert.match(expired.text, /当前无冷却或退役供应商/);

  const retired = await tool.execute({ dshSupplierEvent: { action: "retire", supplier: "DeepSeek Direct", errorText: "insufficient_quota / 余额不足" } }, ctx);
  assert.equal(retired.structuredContent.dshSuppliers.length, 1);
  assert.equal(retired.structuredContent.dshSuppliers[0].state, "retired");
  assert.equal(retired.structuredContent.dshSuppliers[0].remainingSeconds, 0);
  assert.match(retired.text, /DeepSeek Direct/);
  assert.match(retired.text, /已退役/);
  assert.match(retired.text, /insufficient_quota/);

  const late = await tool.execute({ dshSupplierEvent: { action: "record_fallback", supplier: "DeepSeek Direct", errorText: "503" } }, ctx);
  assert.equal(late.structuredContent.dshSuppliers[0].state, "retired", "late non-quota event must not downgrade retired via tool");
  assert.equal(late.structuredContent.dshSupplierEvent.changed, false);

  const restored = await tool.execute({ dshSupplierEvent: { action: "restore", supplier: "DeepSeek Direct" } }, ctx);
  assert.deepEqual(restored.structuredContent.dshSuppliers, []);
  assert.match(restored.text, /当前无冷却或退役供应商/);
  assert.equal(restored.structuredContent.dshSupplierEvent.revision, 3);
  assert.equal(dshPolicy.getRevision(), 3);
  assert.equal(shared.DSH_SUPPLIER_COOLDOWN_MS, 300_000);
});

test("R200-18 v0.12.6 get-orchestrator-view / set-scheduler-control stay strictly unchanged; dedicated policy-view/restore RPC contracts handle suppliers", async () => {
  const { createDoorbellScheduler, applySchedulerControl } = await import("../server/doorbell-scheduler.ts");
  const server = await loadServer();
  const shared = await loadShared();
  const schedulerShared = await import("../shared/scheduler.ts");
  let now = 1_950_000_000_000;
  const service = server.createDshSupplierPolicyService({ dataDir: null, now: () => now, isController: () => true, getTargetHosts: () => [] });
  await service.applySupplierEvent({ action: "record_fallback", supplier: "OpenRouter", errorText: "503" });
  await service.applySupplierEvent({ action: "retire", supplier: "DeepSeek Direct", errorText: "insufficient_quota" });
  const scheduler = createDoorbellScheduler({
    service: { getSnapshot: async () => { throw new Error("not used without attached paseo"); } },
    dataDir: null,
    now: () => now,
    getRole: () => "controller",
  });
  try {
    const view = await scheduler.buildView(null);
    assert.equal(schedulerShared.orchestratorViewSchema.safeParse(view).success, true);
    assert.equal(Object.prototype.hasOwnProperty.call(view, "dshSuppliers"), false, "old scheduler view must not carry DSH fields");
    assert.equal(schedulerShared.setSchedulerControlInputSchema.safeParse({ action: "restore_dsh_supplier", supplier: "OpenRouter" }).success, false);
    const ignored = await applySchedulerControl(scheduler, { action: "restore_dsh_supplier", supplier: "OpenRouter" }, null);
    assert.equal(service.getRevision(), 2, "old scheduler control path must not invoke any restore");
    assert.equal(schedulerShared.orchestratorViewSchema.safeParse(ignored).success, true);
    assert.equal(Object.prototype.hasOwnProperty.call(ignored, "dshSuppliers"), false);
    // Dedicated policy view/restore contracts.
    assert.equal(shared.getDshSupplierPolicyViewRpc.name, "cross-host-orchestrator.get-dsh-supplier-policy-view");
    assert.equal(shared.restoreDshSupplierRpc.name, "cross-host-orchestrator.restore-dsh-supplier");
    const policyView = shared.dshSupplierPolicyViewSchema.parse({ dshSuppliers: service.getSupplierViews(now) });
    assert.deepEqual(policyView.dshSuppliers.map((item) => [item.supplier, item.state]).sort(), [["DeepSeek Direct", "retired"], ["OpenRouter", "cooldown"]]);
    const restored = await service.restoreSupplier("OpenRouter");
    assert.equal(restored.changed, true);
    assert.equal(service.getRevision(), 3);
    assert.deepEqual(restored.views.map((item) => item.supplier), ["DeepSeek Direct"]);
    const restoredRetired = await service.restoreSupplier("DeepSeek Direct");
    assert.equal(restoredRetired.changed, true);
    assert.equal(service.getRevision(), 4);
    assert.deepEqual(restoredRetired.views, []);
  } finally {
    scheduler.dispose();
  }
  // Un-upgraded/legacy controllers remain accepted by the restored strict schema.
  const legacy = {
    version: 1,
    role: "controller",
    generatedAt: new Date(now).toISOString(),
    doorbellPaused: false,
    summaryLine: "当前无任务被主机资源卡住 · 暂无运行中会话",
    hosts: [],
    doorbells: [],
  };
  assert.equal(schedulerShared.orchestratorViewSchema.safeParse(legacy).success, true);
  assert.equal(Object.prototype.hasOwnProperty.call(schedulerShared.orchestratorViewSchema.parse(legacy), "dshSuppliers"), false);
  assert.equal(shared.restoreDshSupplierRpc.input.safeParse({ supplier: "OpenRouter" }).success, true);
  assert.equal(shared.restoreDshSupplierRpc.input.safeParse({ action: "restore_dsh_supplier", supplier: "OpenRouter" }).success, false);
  assert.equal(shared.getDshSupplierPolicyViewRpc.output.safeParse({ dshSuppliers: [], extra: true }).success, false);
});

/* --------------------------------------------------------------------------------------------- */
/* Prompt single authority                                                                        */
/* --------------------------------------------------------------------------------------------- */

test("R200-19 prompt section four syncs 5-minute record_fallback and permanent retire wording, while unmounted opens never name list_host_load/dshSupplierEvent", async () => {
  const { buildCrossHostPrompt } = await import("../shared/prompt.ts");
  const { crossHostOrchestratorSettingsSchema } = await import("../shared/settings.ts");
  const settings = crossHostOrchestratorSettingsSchema.parse({
    enabled: true,
    controllerLabel: "主控",
    targetHosts: [{ label: "公司-pc", serverId: "srv-company", os: "windows" }],
  });
  const mounted = buildCrossHostPrompt(settings, { includeListHostLoadTool: true });
  for (const needle of [
    "供应商容错、降级与返工止损",
    "dshSupplierEvent",
    'action: "record_fallback"',
    'action: "retire"',
    "list_host_load({ dshSupplierEvent: { action: \"record_fallback\", supplier, errorText } })",
    "list_host_load({ dshSupplierEvent: { action: \"retire\", supplier, errorText } })",
    "仅限 5 分钟内",
    "满 5 分钟自动恢复",
    "继续优先派发",
    "额度耗尽",
    "402",
    "insufficient_quota",
    "quota_exhausted",
    "AllocationQuota",
    "余额不足",
    "欠费",
    "永久不再派发",
    "恢复可用",
    "context_length_exceeded",
    "AccessDenied.Unpurchased",
    "not a quota error",
    "5 分钟冷却",
    "agent.create.before",
    "metadata",
    "agent.open.before",
    'labels["paseo.parent-agent-id"]',
  ]) {
    assert.ok(mounted.includes(needle), `mounted prompt must include single-authority R200 wording: ${needle}`);
  }
  const unmounted = buildCrossHostPrompt(settings, { includeListHostLoadTool: false });
  assert.equal(unmounted.includes("list_host_load"), false);
  assert.equal(unmounted.includes("dshSupplierEvent"), false);
  assert.ok(unmounted.includes("5 分钟"), "unmounted prompt still explains the policy without naming the absent tool");
});
