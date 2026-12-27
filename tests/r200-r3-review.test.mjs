import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * R200 r3 — final independent re-review closure:
 *  B2-01 cooldown starts at real takeoverAt=child.createdAt and expired windows create no active cooling;
 *  B2-R1 production syncDshFactsFromTargets backfills stale target revisions (no dead observeHostFacts path);
 *  S2-01 controller restore timestamps bounded in synced doc; worker clears stale optimistic overlay;
 *  S2-02 worker optimistic overlay + pending sanitized failure/AG queues survive restart in the same
 *        atomic local JSON as separate fields, while old R2 files still load.
 */

const loadShared = async () => await import("../shared/dsh-supplier-policy.ts");
const loadServer = async () => await import("../server/dsh-supplier-policy.ts");

async function tempDir(t, prefix = "cho-r200-r3-") {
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

const REAL_OPEN_REQUEST = (supplier) => ({
  agentId: "r3-dispatched-child",
  workspaceId: "w-r3",
  provider: "dsh-managed",
  cwd: "E:\\ai-workspace\\proj",
  reason: "create",
  purpose: "interactive",
  title: null,
  background: false,
  labels: { requirement: "R200-R3" },
  metadata: { "cross-host-orchestrator.dshSupplier": supplier },
});

test("R200-R3-01 B2-01 pure state machine: eventAt anchors cooldownUntil, future eventAt clamps to now, already-expired takeover creates no active cooldown", async () => {
  const shared = await loadShared();
  const t0 = 2_100_000_000_000;
  const empty = shared.createEmptyDshSupplierPolicyDocument(t0);
  const drifted = shared.applyDshSupplierPolicyEvent(empty, {
    action: "record_fallback",
    supplier: "OpenRouter",
    eventAt: t0 + 1_000,
    now: t0 + 10_000,
  });
  assert.equal(drifted.changed, true);
  assert.equal(drifted.document.revision, 1);
  assert.equal(drifted.document.entries[0].cooldownUntil, t0 + 1_000 + shared.DSH_SUPPLIER_COOLDOWN_MS);
  assert.equal(drifted.state, "cooldown");

  const futureEvent = shared.applyDshSupplierPolicyEvent(empty, {
    action: "record_fallback",
    supplier: "OpenRouter",
    eventAt: t0 + 60_000,
    now: t0 + 10_000,
  });
  assert.equal(futureEvent.changed, true);
  assert.equal(futureEvent.document.entries[0].cooldownUntil, t0 + 10_000 + shared.DSH_SUPPLIER_COOLDOWN_MS, "target clock ahead must be clamped to now");

  const expired = shared.applyDshSupplierPolicyEvent(empty, {
    action: "record_fallback",
    supplier: "OpenRouter",
    eventAt: t0 + 1_000,
    now: t0 + 1_000 + shared.DSH_SUPPLIER_COOLDOWN_MS,
  });
  assert.equal(expired.changed, false, "already-expired takeover window must not create an active cooldown");
  assert.equal(expired.document.revision, 0);
  assert.deepEqual(expired.document.entries, []);
  assert.equal(expired.state, "available");
});

test("R200-R3-02 B2-01 production cross-host sync uses child.createdAt as takeoverAt: delayed pull lands exact deadline; pull after expiry creates no cooldown and no broadcast", async () => {
  const server = await loadServer();
  const t0 = 2_110_000_000_000;
  const makeFacts = () => new Map([
    ["workerA", {
      dshPolicyRevision: 0,
      dshRecentFailures: [{ eventId: "r3-fail-a", supplier: "OpenRouter", kind: "non_quota", parentAgentId: "parent-r3", failedAt: t0 }],
      dshRecentAgChildren: [],
    }],
    ["workerB", {
      dshPolicyRevision: 0,
      dshRecentFailures: [],
      dshRecentAgChildren: [{ eventId: "r3-ag-b", parentAgentId: "parent-r3", createdAt: t0 + 1_000 }],
    }],
  ]);
  // Controller pulls 9s after AG takeover: deadline must be t0+1s+5min, not pull time t0+10s+5min.
  let now = t0 + 10_000;
  const pushesDelayed = [];
  const delayed = server.createDshSupplierPolicyService({
    dataDir: null,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["workerA", "workerB"],
    fetchRemoteFacts: async (serverId) => makeFacts().get(serverId),
    invokeRemote: async (serverId, doc) => {
      pushesDelayed.push({ serverId, revision: doc.revision, entries: JSON.parse(JSON.stringify(doc.entries)) });
      return { accepted: true, revision: doc.revision };
    },
  });
  const delayedResult = await delayed.syncDshFactsFromTargets();
  assert.equal(delayedResult.changed, true);
  assert.equal(delayed.getRevision(), 1);
  const cooled = delayed.getSupplierViews()[0];
  assert.equal(cooled.supplier, "OpenRouter");
  assert.equal(cooled.state, "cooldown");
  assert.equal(cooled.cooldownUntil, t0 + 1_000 + 300_000, "cooldownUntil must equal child.createdAt + 300000");
  assert.equal(cooled.cooldownUntil, t0 + 301_000);
  assert.deepEqual(pushesDelayed.map((push) => [push.serverId, push.revision]).sort(), [["workerA", 1], ["workerB", 1]]);

  // Controller reconnects 6 minutes after takeover: window already expired -> no active cooling, no broadcast.
  now = t0 + 360_000;
  const pushesExpired = [];
  const expired = server.createDshSupplierPolicyService({
    dataDir: null,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["workerA", "workerB"],
    fetchRemoteFacts: async (serverId) => makeFacts().get(serverId),
    invokeRemote: async (serverId, doc) => {
      pushesExpired.push({ serverId, revision: doc.revision, entries: JSON.parse(JSON.stringify(doc.entries)) });
      return { accepted: true, revision: doc.revision };
    },
  });
  const expiredResult = await expired.syncDshFactsFromTargets();
  assert.equal(expiredResult.changed, false);
  assert.equal(expired.getRevision(), 0);
  assert.deepEqual(expired.getSupplierViews(), []);
  assert.deepEqual(pushesExpired, [], "expired takeover must not emit a cooldown broadcast");

  // Target clock ahead of controller is clamped to controller now.
  now = t0 + 10_000;
  const aheadFacts = new Map([
    ["workerA", {
      dshPolicyRevision: 0,
      dshRecentFailures: [{ eventId: "r3-fail-ahead", supplier: "OpenRouter", kind: "non_quota", parentAgentId: "parent-ahead", failedAt: t0 }],
      dshRecentAgChildren: [],
    }],
    ["workerB", {
      dshPolicyRevision: 0,
      dshRecentFailures: [],
      dshRecentAgChildren: [{ eventId: "r3-ag-ahead", parentAgentId: "parent-ahead", createdAt: t0 + 60_000 }],
    }],
  ]);
  const ahead = server.createDshSupplierPolicyService({
    dataDir: null,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["workerA", "workerB"],
    fetchRemoteFacts: async (serverId) => aheadFacts.get(serverId),
    invokeRemote: async (_serverId, doc) => ({ accepted: true, revision: doc.revision }),
  });
  await ahead.syncDshFactsFromTargets();
  assert.equal(ahead.getSupplierViews()[0]?.cooldownUntil, now + 300_000, "future child.createdAt must be clamped to controller now");
});

test("R200-R3-03 B2-R1 production syncDshFactsFromTargets backfills rev1 retirement to recovered stale target; target open.before blocks; no spam at equal revision; dead observeHostFacts path removed", async () => {
  const server = await loadServer();
  const t0 = 2_120_000_000_000;
  let online = false;
  const pushes = [];
  const controller = server.createDshSupplierPolicyService({
    dataDir: null,
    now: () => t0,
    isController: () => true,
    getTargetHosts: () => (online ? ["workerA"] : []),
    fetchRemoteFacts: async (serverId) => {
      assert.equal(serverId, "workerA");
      return { dshPolicyRevision: 0, dshRecentFailures: [], dshRecentAgChildren: [] };
    },
    invokeRemote: async (serverId, doc) => {
      pushes.push({ serverId, revision: doc.revision, document: JSON.parse(JSON.stringify(doc)) });
      return { accepted: true, revision: doc.revision };
    },
  });
  const retired = await controller.applySupplierEvent({ action: "retire", supplier: "OpenRouter", errorText: "insufficient_quota" });
  assert.equal(retired.revision, 1);
  assert.deepEqual(pushes, [], "target offline during rev1 broadcast");

  // Target recovers online with facts revision 0: production sync pulls facts and must targeted-backfill rev1.
  online = true;
  const result = await controller.syncDshFactsFromTargets();
  assert.equal(result.fetched, 1);
  assert.equal(result.revision, 1);
  assert.equal(pushes.length, 1, "stale target must receive an authoritative backfill even though no new policy action changed");
  assert.equal(pushes[0].serverId, "workerA");
  assert.equal(pushes[0].revision, 1);
  assert.equal(pushes[0].document.revision, 1);
  assert.equal(pushes[0].document.entries[0].status, "retired");
  assert.equal(pushes[0].document.entries[0].supplier, "OpenRouter");

  // Apply the backfilled document to a real worker and confirm real open.before immediately blocks a dispatched create.
  const worker = server.createDshSupplierPolicyService({ dataDir: null, now: () => t0, isController: () => false });
  const applied = worker.applySyncedPolicy(pushes[0].document);
  assert.equal(applied.accepted, true);
  assert.equal(applied.revision, 1);
  const h = hooksHarness();
  server.registerDshSupplierPolicyHooks(h.server, worker);
  try {
    const openBefore = h.hooks.get("agent.open.before");
    assert.equal(typeof openBefore, "function");
    await assert.rejects(
      async () => await openBefore({ request: REAL_OPEN_REQUEST("OpenRouter") }, { paseo: {}, signal: new AbortController().signal }),
      (error) => {
        assert.match(error.message, /OpenRouter/);
        assert.match(error.message, /额度耗尽/);
        assert.match(error.message, /已退役/);
        return true;
      },
    );
  } finally {
    h.cleanup();
  }

  // At equal revision facts cause no extra push spam.
  const controller2 = server.createDshSupplierPolicyService({
    dataDir: null,
    now: () => t0,
    isController: () => true,
    getTargetHosts: () => ["workerA"],
    fetchRemoteFacts: async () => ({ dshPolicyRevision: 1, dshRecentFailures: [], dshRecentAgChildren: [] }),
    invokeRemote: async () => { throw new Error("should not push at equal revision"); },
  });
  await controller2.applySupplierEvent({ action: "retire", supplier: "OpenRouter", errorText: "insufficient_quota" });
  const noop = await controller2.syncDshFactsFromTargets();
  assert.equal(noop.changed, false);
  assert.equal(noop.fetched, 1);

  // Dead observeHostFacts path must be removed / unified into the production sync path.
  assert.equal(Object.prototype.hasOwnProperty.call(controller, "observeHostFacts"), false, "dead observeHostFacts must not remain exported");
});

test("R200-R3-04 S2-01 controller restore records bounded sanitized restoredAtBySupplier in synced doc; worker clears stale optimistic overlay when restore is newer, but keeps genuinely newer local failure", async () => {
  const server = await loadServer();
  const shared = await loadShared();
  const t0 = 2_130_000_000_000;
  assert.ok(Number.isInteger(shared.DSH_SUPPLIER_RESTORED_AT_LIMIT) && shared.DSH_SUPPLIER_RESTORED_AT_LIMIT > 0 && shared.DSH_SUPPLIER_RESTORED_AT_LIMIT <= 512);
  assert.ok(Number.isFinite(shared.DSH_SUPPLIER_RESTORED_AT_RETENTION_MS) && shared.DSH_SUPPLIER_RESTORED_AT_RETENTION_MS > 300_000);
  const limit = shared.DSH_SUPPLIER_RESTORED_AT_LIMIT;
  const retention = shared.DSH_SUPPLIER_RESTORED_AT_RETENTION_MS;

  // Pure bounded record: only recent normalized keys -> numeric timestamps, capacity capped.
  let doc = shared.createEmptyDshSupplierPolicyDocument(t0);
  for (let i = 0; i < limit + 12; i += 1) {
    const supplier = `供应商-${i}`;
    doc = shared.applyDshSupplierPolicyEvent(doc, { action: "retire", supplier, now: t0 + i }).document;
    doc = shared.applyDshSupplierPolicyEvent(doc, { action: "restore", supplier, now: t0 + i }).document;
  }
  const restoredMap = doc.restoredAtBySupplier ?? {};
  const keys = Object.keys(restoredMap);
  assert.ok(keys.length <= limit, `restoredAtBySupplier=${keys.length} must be capped at ${limit}`);
  assert.equal(keys.includes(shared.normalizeDshSupplierKey(`供应商-${limit + 11}`)), true, "latest restore timestamp retained");
  assert.equal(keys.includes(shared.normalizeDshSupplierKey("供应商-0")), false, "oldest restore timestamp trimmed by capacity");
  for (const value of Object.values(restoredMap)) assert.equal(typeof value, "number");
  for (const key of keys) assert.equal(typeof key, "string");
  assert.equal(shared.dshSupplierPolicyDocumentSchema.safeParse(doc).success, true);
  assert.equal(shared.syncDshSupplierPolicyRpc.input.safeParse(doc).success, true);

  // Old restore timestamps are pruned once outside retention.
  doc = shared.applyDshSupplierPolicyEvent(doc, { action: "retire", supplier: "OpenRouter", now: t0 + retention + 1_000 }).document;
  doc = shared.applyDshSupplierPolicyEvent(doc, { action: "restore", supplier: "OpenRouter", now: t0 + retention + 2_000 }).document;
  assert.equal(doc.restoredAtBySupplier?.[shared.normalizeDshSupplierKey("OpenRouter")], t0 + retention + 2_000);
  assert.equal(Object.keys(doc.restoredAtBySupplier ?? {}).length, 1, "timestamps outside retention are pruned");

  // Controller restore includes restoredAtBySupplier in the synced broadcast document.
  let now = t0;
  const pushes = [];
  const controller = server.createDshSupplierPolicyService({
    dataDir: null,
    now: () => now,
    isController: () => true,
    getTargetHosts: () => ["workerA"],
    invokeRemote: async (_serverId, broadcastDoc) => {
      pushes.push(JSON.parse(JSON.stringify(broadcastDoc)));
      return { accepted: true, revision: broadcastDoc.revision };
    },
  });
  await controller.applySupplierEvent({ action: "retire", supplier: "OpenRouter", errorText: "insufficient_quota" });
  now = t0 + 5_000;
  const restored = await controller.restoreSupplier("OpenRouter");
  assert.equal(restored.revision, 2);
  assert.deepEqual(restored.views, []);
  assert.equal(controller.getDocument().restoredAtBySupplier?.openrouter, t0 + 5_000);
  const broadcastRestore = pushes.at(-1);
  assert.equal(broadcastRestore?.revision, 2);
  assert.equal(broadcastRestore?.restoredAtBySupplier?.openrouter, t0 + 5_000);
  assert.equal(shared.syncDshSupplierPolicyRpc.input.safeParse(broadcastRestore).success, true);
  const authorityRestoredDoc = { version: 1, revision: 2, entries: [], updatedAt: t0 + 5_000, restoredAtBySupplier: { openrouter: t0 + 5_000 } };

  // Worker missed rev1 retirement + rev2 restore; its local optimistic retirement updatedAt<=restoredAt must clear on sync.
  const worker = server.createDshSupplierPolicyService({ dataDir: null, now: () => t0, isController: () => false });
  await worker.observeTurnFailure({
    eventId: "r3-worker-local-stale",
    providerOrModel: '["OpenRouter","deepseek-v4"]',
    error: { code: "dsh_quota_exhausted" },
    parentAgentId: "p-stale",
  });
  assert.equal(worker.getSupplierViews()[0]?.state, "retired");
  const appliedStale = worker.applySyncedPolicy(authorityRestoredDoc);
  assert.equal(appliedStale.accepted, true, "strict sync doc with restoredAtBySupplier must be accepted");
  assert.equal(appliedStale.revision, 2);
  assert.deepEqual(worker.getSupplierViews(), [], "local optimistic retired older than authoritative restore must be cleared");

  // Genuinely newer local optimistic failure (updatedAt>restoredAt) survives the same restore document.
  const workerNewer = server.createDshSupplierPolicyService({ dataDir: null, now: () => t0 + 10_000, isController: () => false });
  await workerNewer.observeTurnFailure({
    eventId: "r3-worker-local-newer",
    providerOrModel: '["OpenRouter","deepseek-v4"]',
    error: { code: "dsh_quota_exhausted" },
    parentAgentId: "p-newer",
  });
  assert.equal(workerNewer.applySyncedPolicy(authorityRestoredDoc).accepted, true);
  assert.equal(workerNewer.getSupplierViews()[0]?.state, "retired", "local optimistic observation newer than restoredAt must survive until controller converges it");
});

test("R200-R3-05 S2-02 worker optimistic overlay + pending sanitized failure/AG queues persist atomically as separate fields in local policy JSON and restore across restart; old R2 file still loads", async (t) => {
  const server = await loadServer();
  const shared = await loadShared();
  const dir = await tempDir(t);
  const t0 = 2_140_000_000_000;
  let now = t0;
  const worker = server.createDshSupplierPolicyService({ dataDir: dir, now: () => now, isController: () => false });
  // Pending non-quota failure without AG child yet: queue-only observation, no optimistic policy entry yet.
  await worker.observeTurnFailure({
    eventId: "r3-persist-fail-openrouter",
    providerOrModel: '["OpenRouter","deepseek-v4"]',
    error: { code: "503", message: "service_unavailable" },
    parentAgentId: "r3-persist-parent",
    failedAt: t0,
  });
  assert.equal(worker.getRevision(), 0);
  assert.deepEqual(worker.getSupplierViews(), []);
  // Local quota observation produces optimistic retired overlay.
  now = t0 + 100;
  await worker.observeTurnFailure({
    eventId: "r3-persist-fail-deepseek",
    providerOrModel: '["DeepSeek Direct","deepseek-v4"]',
    error: { code: "dsh_quota_exhausted" },
    parentAgentId: null,
    failedAt: t0 + 100,
  });
  // Matching AG child produces optimistic cooldown anchored at child.createdAt.
  now = t0 + 1_000;
  await worker.observeAgentCreated({
    agentId: "r3-persist-ag-1",
    provider: "antigravity/gemini-4-neon",
    parentAgentId: "r3-persist-parent",
    createdAt: t0 + 1_000,
  });
  assert.equal(worker.getRevision(), 0, "worker never invents controller revision");
  let views = worker.getSupplierViews();
  assert.equal(views.find((view) => view.supplier === "OpenRouter")?.state, "cooldown");
  assert.equal(views.find((view) => view.supplier === "OpenRouter")?.cooldownUntil, t0 + 1_000 + 300_000);
  assert.equal(views.find((view) => view.supplier === "DeepSeek Direct")?.state, "retired");

  const files = await readdir(dir);
  assert.deepEqual(files, [shared.DSH_SUPPLIER_POLICY_FILE], "only the one official atomic file, no temp leftovers");
  const filePath = join(dir, shared.DSH_SUPPLIER_POLICY_FILE);
  const saved = JSON.parse(await readFile(filePath, "utf8"));
  assert.ok(Array.isArray(saved.optimisticEntries), "optimistic overlay stored in its own top-level field");
  assert.equal(saved.optimisticEntries.length, 2);
  assert.ok(Array.isArray(saved.recentFailures));
  assert.equal(saved.recentFailures.length, 2);
  assert.ok(Array.isArray(saved.recentAgChildren));
  assert.equal(saved.recentAgChildren.length, 1);
  assert.equal(saved.revision, 0);
  assert.deepEqual(saved.entries, [], "authoritative baseline document.entries stays separate and untouched by worker optimism");
  assert.equal(shared.dshSupplierPolicyPersistedFileSchema.safeParse(saved).success, true);

  // Restart worker from disk: optimistic overlay + pending observations are restored.
  now = t0 + 2_000;
  const reloaded = server.createDshSupplierPolicyService({ dataDir: dir, now: () => now, isController: () => false });
  assert.equal(reloaded.getRevision(), 0);
  views = reloaded.getSupplierViews();
  assert.equal(views.find((view) => view.supplier === "OpenRouter")?.state, "cooldown");
  assert.equal(views.find((view) => view.supplier === "OpenRouter")?.cooldownUntil, t0 + 301_000);
  assert.equal(views.find((view) => view.supplier === "DeepSeek Direct")?.state, "retired");
  const reloadedFields = reloaded.getSnapshotFields();
  assert.deepEqual(reloadedFields.dshRecentFailures.map((event) => event.eventId), ["r3-persist-fail-openrouter", "r3-persist-fail-deepseek"]);
  assert.deepEqual(reloadedFields.dshRecentAgChildren.map((child) => child.eventId), ["agc:r3-persist-ag-1"]);
  assert.equal(reloadedFields.dshPolicyRevision, 0);
  const openBlockCooling = reloaded.getOpenBlockMessage(REAL_OPEN_REQUEST("OpenRouter"));
  assert.match(openBlockCooling ?? "", /冷却中/);
  const openBlockRetired = reloaded.getOpenBlockMessage(REAL_OPEN_REQUEST("DeepSeek Direct"));
  assert.match(openBlockRetired ?? "", /已退役/);

  // Higher authoritative sync (restore newer than both local observations) converges overlays and persists the result.
  const authority = { version: 1, revision: 5, entries: [], updatedAt: t0 + 5_000, restoredAtBySupplier: { openrouter: t0 + 5_000, "deepseek direct": t0 + 5_000 } };
  assert.equal(reloaded.applySyncedPolicy(authority).accepted, true);
  assert.deepEqual(reloaded.getSupplierViews(), []);
  const reloadedAgain = server.createDshSupplierPolicyService({ dataDir: dir, now: () => now, isController: () => false });
  assert.equal(reloadedAgain.getRevision(), 5);
  assert.deepEqual(reloadedAgain.getSupplierViews(), []);
  const savedAfterSync = JSON.parse(await readFile(filePath, "utf8"));
  assert.deepEqual(savedAfterSync.optimisticEntries, []);

  // Backward compatibility: a legacy v0.12.6/R2 file with only base document fields still loads cleanly.
  const legacyDir = await tempDir(t, "cho-r200-r3-legacy-");
  const legacyDoc = {
    version: 1,
    revision: 4,
    entries: [{
      supplier: "OpenRouter",
      key: "openrouter",
      status: "retired",
      cooldownUntil: null,
      retiredAt: t0,
      reason: "额度耗尽",
      updatedAt: t0,
    }],
    updatedAt: t0,
  };
  await writeFile(join(legacyDir, shared.DSH_SUPPLIER_POLICY_FILE), `${JSON.stringify(legacyDoc, null, 2)}\n`, "utf8");
  const legacyWorker = server.createDshSupplierPolicyService({ dataDir: legacyDir, now: () => t0 + 1_000, isController: () => false });
  assert.equal(legacyWorker.getRevision(), 4);
  assert.equal(legacyWorker.getSupplierViews()[0]?.state, "retired");
  assert.deepEqual(legacyWorker.getSnapshotFields().dshRecentFailures, []);
  assert.deepEqual(legacyWorker.getSnapshotFields().dshRecentAgChildren, []);
});
