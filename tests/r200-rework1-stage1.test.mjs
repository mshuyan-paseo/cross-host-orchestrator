import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** R200 rework #1 stage 1 — M1/M2/M3/M8/A2. Lazy imports keep the suite runnable RED on 5f521ad. */
const loadPolicy = () => import("../shared/dsh-policy.ts");
const loadService = () => import("../server/dsh-policy-service.ts");
const T0 = 1_800_000_000_000;
const COOLDOWN = 5 * 60_000;
const FACT = "dsh-orchestrator.get-supplier-failure-facts";
const PROBE = "dsh-orchestrator.probe-supplier-health";
const DSH = 'dsh-managed/["tokenplan","deepseek-v4.1-flash-1214"]';

function clock(start = T0) { let v = start; return { now: () => v, set: (n) => { v = n; }, advance: (n) => { v += n; } }; }
function failure(eventId, kind, occurredAt) { return { eventId, kind, occurredAt, httpStatus: null, code: null, sanitizedError: `${kind} from supplier` }; }
function facts(rows) { return { generatedAt: T0, suppliers: rows }; }
function row(id, activeFailure = null) { return { canonicalSupplierId: id, supplierId: id, lastSuccessAt: null, activeFailure }; }
function probe(classification, probedAt) { return { ok: classification === "available", canonicalSupplierId: "tokenplan", supplierId: "tokenplan", testedModel: "m", classification, httpStatus: classification === "available" ? 200 : 503, code: null, sanitizedReason: classification === "available" ? null : `${classification} verdict`, latencyMs: 1, probedAt }; }
function ag(id, parent) { return { id, provider: "antigravity/gemini-4-neon", status: "running", labels: { "paseo.parent-agent-id": parent } }; }
function reader(handlers) { const calls = []; return { calls, count: (m) => calls.filter((c) => c.method === m).length, async invoke(serverId, pluginId, method, input = {}, options = {}) { calls.push({ serverId, pluginId, method, input: JSON.parse(JSON.stringify(input ?? {})), options }); const h = handlers[method]; if (!h) throw new Error(`no handler ${method}`); return h({ serverId, input, options }); } }; }
function paseo(local = []) { const state = { local, hosts: [] }; return { state, api: { hosts: { list: async () => ({ self: { serverId: "home", label: "家-pc" }, hosts: [] }), client: async () => { throw new Error("no remote"); } }, agents: { list: async () => ({ entries: state.local.map((agent) => ({ agent })), pageInfo: { hasMore: false } }) } } }; }
async function harness({ clock: ck = clock(), dir = mkdtempSync(join(tmpdir(), "cho-r1-")), kit = paseo(), handlers = {}, options = {}, role = "controller" } = {}) {
  const { createDshPolicyService } = await loadService();
  const deliveries = []; const logs = [];
  const r = reader(handlers);
  const service = createDshPolicyService({ getSettings: () => ({ targetHosts: [] }), getRole: () => role, hostFactsReader: r, delivery: { async sendQueuedNotice(a, t) { deliveries.push({ a, t }); return true; } }, now: () => ck.now(), dataDir: dir, authorityServerId: "ctrl-home", autoStart: false, log: (l) => logs.push(l), ...options });
  service.attachPaseo(kit.api);
  return { service, r, clock: ck, dir, kit, deliveries, logs, dispose() { service.dispose(); try { rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

test("R1-M1 natural cooldown expiry is an explicit durable migration: disk+revision advance, no per-second scan, unrelated AG cannot re-hold", async () => {
  const ck = clock();
  const kit = paseo([]);
  let listCalls = 0;
  const originalList = kit.api.agents.list;
  kit.api.agents.list = async () => { listCalls += 1; return originalList(); };
  const h = await harness({ kit, clock: ck, handlers: { [FACT]: () => facts([row("tokenplan", failure("e1", "supplier_unavailable", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    assert.equal(h.service.getView().revision, 1);
    ck.set(T0 + COOLDOWN);
    await h.service.tick();
    const view = h.service.getView();
    assert.equal(view.suppliers[0].state, "available");
    assert.equal(view.revision, 2, "natural expiry must bump revision");
    const disk = JSON.parse(readFileSync(join(h.dir, "dsh-policy-authority.json"), "utf8"));
    assert.equal(disk.revision, 2);
    assert.equal(disk.suppliers.tokenplan.state, "available");
    assert.equal(disk.suppliers.tokenplan.until, null);
    assert.equal(disk.suppliers.tokenplan.restoredAt, T0 + COOLDOWN);
    // Once materialized available there is no zombie cooldown and no repeated all-host scan per second.
    const scansAfterExpiry = listCalls;
    kit.state.local = [ag("late-ag", "root-late")];
    ck.advance(1_000); await h.service.tick();
    ck.advance(1_000); await h.service.tick();
    assert.equal(h.service.getView().suppliers[0].state, "available");
    assert.equal(h.service.getView().revision, 2);
    assert.equal(listCalls, scansAfterExpiry, "available supplier must not trigger background scans");
  } finally { h.dispose(); }
});

test("R1-M2 late probe result is discarded after manual restore; transition generation logs and never revives/retires over the newer state", async () => {
  const ck = clock();
  let resolveProbe;
  const deferred = new Promise((resolve) => { resolveProbe = resolve; });
  const h = await harness({ clock: ck, handlers: { [FACT]: () => facts([row("tokenplan", failure("e1", "supplier_unavailable", T0 - 1))]), [PROBE]: async () => deferred } });
  try {
    await h.service.refreshFacts();
    ck.set(T0 + COOLDOWN);
    const pending = h.service.handleAction({ action: "probe", supplier: "tokenplan" });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(h.r.count(PROBE), 1);
    const started = h.service.getView();
    assert.equal(started.suppliers[0].holding, true, "probing lease active");
    assert.ok(started.suppliers[0].holdUntil >= h.clock.now() + 72_000 - 1_000);
    const diskStart = JSON.parse(readFileSync(join(h.dir, "dsh-policy-authority.json"), "utf8"));
    assert.equal(typeof diskStart.suppliers.tokenplan.holdUntil, "number");
    assert.equal("holding" in diskStart.suppliers.tokenplan, false, "persisted record uses holdUntil only");
    // Human restore happens while the probe RPC is still in flight.
    const restored = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(restored.suppliers[0].state, "available");
    const restoredRev = restored.revision;
    resolveProbe(probe("quota_exhausted", h.clock.now()));
    await pending;
    const after = h.service.getView();
    assert.equal(after.suppliers[0].state, "available", "late hard-quota result must not override manual restore");
    assert.equal(after.revision, restoredRev);
    assert.ok(h.logs.some((line) => /discarded stale probe result.*transition generation/.test(line)));
  } finally { h.dispose(); }
});

test("R1-M8 probe single-flight flags are set synchronously before the first await: concurrent manual probes issue exactly one RPC", async () => {
  const ck = clock();
  let resolveProbe;
  const deferred = new Promise((resolve) => { resolveProbe = resolve; });
  const h = await harness({ clock: ck, options: { manualProbeThrottleMs: 0 }, handlers: { [FACT]: () => facts([row("tokenplan", failure("e1", "supplier_unavailable", T0 - 1))]), [PROBE]: async () => deferred } });
  try {
    await h.service.refreshFacts();
    ck.set(T0 + COOLDOWN);
    const p1 = h.service.handleAction({ action: "probe", supplier: "tokenplan" });
    const p2 = h.service.handleAction({ action: "probe", supplier: "tokenplan" });
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(h.r.count(PROBE), 1, "second concurrent probe must be rejected before pickProbeHost await");
    resolveProbe(probe("available", h.clock.now()));
    await Promise.all([p1, p2]);
    assert.equal(h.service.getView().suppliers[0].state, "available");
  } finally { h.dispose(); }
});

test("R1-M3 dedup is per (host,eventId); a cross-host quota_exhausted retires regardless of arrival/occurredAt order", async () => {
  const policy = await loadPolicy();
  const base = policy.createAvailableSupplierRecord("tokenplan");
  const soft = policy.reduceSupplierFactsObservation(base, { hostKey: "home", canonicalSupplierId: "tokenplan", supplierId: "tokenplan", lastSuccessAt: null, activeFailure: failure("e-soft", "supplier_unavailable", T0 + 500) }, T0 + 600);
  assert.equal(soft.record.state, "cooldown");
  // Same eventId from another host is NOT a replay: key is (host,eventId).
  const quotaOlder = policy.reduceSupplierFactsObservation(soft.record, { hostKey: "worker-1", canonicalSupplierId: "tokenplan", supplierId: "tokenplan", lastSuccessAt: null, activeFailure: failure("e-soft", "quota_exhausted", T0 + 100) }, T0 + 700);
  assert.equal(quotaOlder.record.state, "retired", "older wall-clock quota from another host must still win");
  assert.equal(quotaOlder.policyChanged, true);
  assert.equal("lastFailureAt" in quotaOlder.record, false, "global single watermark removed");
  assert.equal(quotaOlder.record.lastEventIdsByHost.home, "e-soft");
  assert.equal(quotaOlder.record.lastEventIdsByHost["worker-1"], "e-soft");
  // Exact replay from the same host after retirement is ignored (no revision/state churn).
  const replay = policy.reduceSupplierFactsObservation(quotaOlder.record, { hostKey: "worker-1", canonicalSupplierId: "tokenplan", supplierId: "tokenplan", lastSuccessAt: null, activeFailure: failure("e-soft", "quota_exhausted", T0 + 100) }, T0 + 800);
  assert.equal(replay.dirty, false);
  assert.equal(replay.policyChanged, false);
});

test("R1-A2 worker mirror uses bounded holdUntil lease, falls back to cooldown until, retires unaffected; renew extends lease", async () => {
  const ck = clock(T0);
  const policy = await loadPolicy();
  const mk = (id, until, holdUntil) => ({ ...policy.createAvailableSupplierRecord(id), state: "cooldown", reason: "503", startedAt: T0 - 10, until, nextProbeAt: until, holdUntil });
  const workerDir = mkdtempSync(join(tmpdir(), "cho-r1-worker-"));
  const w = await harness({ role: "worker", dir: workerDir, clock: ck });
  try {
    const doc = { version: 1, authorityServerId: "ctrl", authorityEpoch: 1, revision: 1, updatedAt: T0, suppliers: { tokenplan: mk("tokenplan", T0 + 3_000, T0 + 10_000), b: mk("b", T0 + 20_000, T0 + 5_000) } };
    const synced = w.service.applySyncedPolicy(doc);
    assert.equal(synced.accepted, true);
    ck.set(T0 + 4_000);
    let view = w.service.getView();
    let a = view.suppliers.find((s) => s.canonicalSupplierId === "tokenplan");
    let b = view.suppliers.find((s) => s.canonicalSupplierId === "b");
    assert.equal(a.state, "cooldown"); assert.equal(a.holding, true); assert.equal(a.holdUntil, T0 + 10_000);
    assert.ok(w.service.getCreateBlockedMessage(DSH, { requirement: "R1" }));
    assert.equal(b.holding, true, "lease active although until shorter");
    ck.set(T0 + 6_000);
    view = w.service.getView();
    b = view.suppliers.find((s) => s.canonicalSupplierId === "b");
    assert.equal(b.holding, false, "lease expired");
    assert.equal(b.state, "cooldown", "fallback to still-active cooldownUntil");
    ck.set(T0 + 10_000);
    a = w.service.getView().suppliers.find((s) => s.canonicalSupplierId === "tokenplan");
    assert.equal(a.state, "available", "after lease expiry and expired cooldownUntil, worker releases without authority");
    assert.equal(w.service.getCreateBlockedMessage(DSH, { requirement: "R1" }), null);
    assert.equal(w.r.count(FACT), 0, "worker never polls facts");
  } finally { w.dispose(); }

  // Authority: while a probe is genuinely in flight every background cycle renews the persisted lease.
  const ck2 = clock(T0);
  let resolveProbe; const deferred = new Promise((r) => { resolveProbe = r; });
  const a = await harness({ clock: ck2, kit: paseo([ag("ag-a", "root-1")]), handlers: { [FACT]: () => facts([row("tokenplan", failure("e1", "supplier_unavailable", T0 - 1))]), [PROBE]: async () => deferred } });
  try {
    await a.service.refreshFacts();
    ck2.set(T0 + COOLDOWN);
    const pending = a.service.handleAction({ action: "probe", supplier: "tokenplan" });
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    const firstLease = a.service.getView().suppliers[0].holdUntil;
    ck2.set(ck2.now() + 30_000);
    await a.service.tick();
    const renewed = a.service.getView().suppliers[0].holdUntil;
    assert.ok(renewed > firstLease, "in-flight probe lease extended on reconcile cycle");
    const disk = JSON.parse(readFileSync(join(a.dir, "dsh-policy-authority.json"), "utf8"));
    assert.equal(disk.suppliers.tokenplan.holdUntil, renewed);
    resolveProbe(probe("available", ck2.now()));
    await pending;
  } finally { a.dispose(); }
});
