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
async function harness({ clock: ck = clock(), dir = mkdtempSync(join(tmpdir(), "cho-r1-")), kit = paseo(), handlers = {}, options = {}, role = "controller", targets = [], authorityId = "ctrl-home" } = {}) {
  const { createDshPolicyService } = await loadService();
  const deliveries = []; const logs = [];
  const r = reader(handlers);
  const service = createDshPolicyService({ getSettings: () => ({ targetHosts: targets }), getRole: () => role, hostFactsReader: r, delivery: { async sendQueuedNotice(a, t) { deliveries.push({ a, t }); return true; } }, now: () => ck.now(), dataDir: dir, authorityServerId: authorityId, autoStart: false, log: (l) => logs.push(l), ...options });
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

test("R1-A1 offline worker misses soft→hard retirement, receives retired on reconnect; fresh worker and controller restart catch up", async () => {
  const ck = clock();
  const workerDir = mkdtempSync(join(tmpdir(), "cho-r1-w-"));
  const w = await harness({ role: "worker", dir: workerDir, clock: ck });
  const online = { value: true };
  const ctrlKit = { api: {
    hosts: { list: async () => ({ self: { serverId: "ctrl-home" }, hosts: [{ serverId: "win-1", label: "公司-pc", enabled: true, status: online.value ? "online" : "offline" }, { serverId: "win-2", label: "新工作机", enabled: true, status: "online" }] }), client: async () => { throw new Error("unused"); } },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  } };
  let localFacts = facts([row("tokenplan", failure("e1", "supplier_unavailable", T0 - 10))]);
  const handlers = {
    [FACT]: ({ serverId }) => serverId === "win-1" ? facts([]) : localFacts,
    [PROBE]: () => { throw new Error("probe not expected"); },
    ["cross-host-orchestrator.sync-dsh-policy"]: ({ serverId, input }) => { if (serverId !== "win-1" || !online.value) throw new Error("offline timeout"); return w.service.applySyncedPolicy(input); },
  };
  const c = await harness({ clock: ck, kit: ctrlKit, handlers, targets: [{ serverId: "win-1", label: "公司-pc" }] });
  const w2Dir = mkdtempSync(join(tmpdir(), "cho-r1-w2-"));
  const w2 = await harness({ role: "worker", dir: w2Dir, clock: ck });
  try {
    await c.service.refreshFacts();
    assert.equal(w.service.getView().revision, 1);
    assert.equal(w.service.getView().suppliers[0].state, "cooldown");
    online.value = false;
    localFacts = facts([row("tokenplan", failure("e2", "quota_exhausted", T0 + 1))]);
    ck.set(T0 + 30_000);
    await c.service.tick();
    assert.equal(c.service.getView().suppliers[0].state, "retired");
    assert.equal(c.service.getView().revision, 2);
    assert.equal(w.service.getView().suppliers[0].state, "cooldown", "offline worker missed retirement");
    online.value = true;
    ck.advance(1_000);
    await c.service.tick();
    assert.equal(w.service.getView().suppliers[0].state, "retired", "reconnected worker converges to retired");
    assert.equal(w.service.getView().revision, 2);
    assert.equal(c.r.count(PROBE), 0);
    // A brand-new worker cold-starts with no mirror; it receives the current retired policy without a new policy event.
    handlers["cross-host-orchestrator.sync-dsh-policy"] = ({ serverId, input }) => serverId === "win-2" ? w2.service.applySyncedPolicy(input) : w.service.applySyncedPolicy(input);
    const targets2 = [{ serverId: "win-1", label: "公司-pc" }, { serverId: "win-2", label: "新工作机" }];
    c.dispose();
    ck.advance(1_000);
    const restarted = await harness({ clock: ck, kit: ctrlKit, handlers, targets: targets2 });
    try {
      assert.equal(w2.service.getView().revision, 0);
      await restarted.service.tick();
      assert.equal(w2.service.getView().suppliers[0]?.state, "retired", "new worker converges within background reconcile ticks");
      assert.equal(w2.service.getView().revision, restarted.service.getView().revision);
    } finally { restarted.dispose(); }
  } finally { c.dispose(); w.dispose(); w2.dispose(); try { rmSync(workerDir, { recursive: true, force: true }); rmSync(w2Dir, { recursive: true, force: true }); } catch {} }
});

test("R1-A1 sync timeout retries with exponential backoff; accepted:false epoch conflict elevates epoch and converges", async () => {
  const ck = clock();
  const dir = mkdtempSync(join(tmpdir(), "cho-r1-flaky-"));
  let mode = "timeout"; let syncCalls = 0;
  let stored = { authorityServerId: "old-install", authorityEpoch: T0 + 100, revision: 9 };
  const ctrlKit = { api: {
    hosts: { list: async () => ({ self: { serverId: "ctrl-home" }, hosts: [{ serverId: "win-1", label: "w", enabled: true, status: "online" }] }), client: async () => { throw new Error("unused"); } },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  } };
  const handlers = {
    [FACT]: ({ serverId }) => serverId === "win-1" ? facts([]) : facts([row("tokenplan", failure("e1", "supplier_unavailable", T0 - 10))]),
    ["cross-host-orchestrator.sync-dsh-policy"]: ({ input }) => {
      syncCalls += 1;
      if (mode === "timeout") throw new Error("sync timed out");
      if (mode === "reject-old") {
        if (input.authorityEpoch > stored.authorityEpoch) { stored = { authorityServerId: input.authorityServerId, authorityEpoch: input.authorityEpoch, revision: input.revision }; return { accepted: true, ...stored }; }
        return { accepted: false, ...stored };
      }
      const incoming = { authorityServerId: input.authorityServerId, authorityEpoch: input.authorityEpoch, revision: input.revision };
      if (incoming.authorityEpoch > stored.authorityEpoch || (incoming.authorityEpoch === stored.authorityEpoch && incoming.revision > stored.revision)) {
        stored = incoming;
        return { accepted: true, ...stored };
      }
      return { accepted: false, ...stored };
    },
  };
  const h = await harness({ clock: ck, dir, kit: ctrlKit, handlers, targets: [{ serverId: "win-1", label: "w" }] });
  try {
    await h.service.refreshFacts();
    // First sync timed out; a same-moment tick must not hammer again.
    const afterFail = syncCalls;
    assert.ok(afterFail >= 1);
    await h.service.tick();
    assert.equal(syncCalls, afterFail, "not due during backoff");
    ck.advance(1_000);
    mode = "reject-old";
    await h.service.tick();
    // Worker reports a higher epoch/rev. Controller durably raises epoch, bumps revision, and resends in the same reconcile.
    assert.ok(stored.authorityEpoch > T0 + 100, "controller epoch elevated above worker");
    assert.ok(syncCalls >= afterFail + 2, "conflict was resent immediately after elevation");
    const view = h.service.getView();
    assert.equal(view.authorityEpoch, stored.authorityEpoch);
    assert.equal(view.revision, stored.revision);
    assert.equal(view.revision, 2);
    const disk = JSON.parse(readFileSync(join(dir, "dsh-policy-authority.json"), "utf8"));
    assert.equal(disk.authorityEpoch, stored.authorityEpoch);
    // Already acked: next cycle sends nothing.
    const ackedCalls = syncCalls;
    ck.advance(1_000); await h.service.tick();
    assert.equal(syncCalls, ackedCalls);
  } finally { h.dispose(); }
});

test("R1-S9 persistence failure never advances revision/state nor claims mirror acceptance; retry after recovery succeeds", async () => {
  const ck = clock();
  const dir = mkdtempSync(join(tmpdir(), "cho-r1-s9-"));
  const blocked = join(dir, "dsh-policy-authority.json");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(blocked); // target path is a directory -> atomic rename must fail
  const h = await harness({ clock: ck, dir, handlers: { [FACT]: () => facts([row("tokenplan", failure("e1", "supplier_unavailable", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    assert.equal(h.service.getView().revision, 0, "failed authority persist must not bump revision");
    assert.equal(h.service.getView().suppliers.find((s) => s.canonicalSupplierId === "tokenplan")?.state, "available");
    rmSync(blocked, { recursive: true, force: true });
    await h.service.refreshFacts();
    assert.equal(h.service.getView().revision, 1);
    assert.equal(h.service.getView().suppliers[0].state, "cooldown");
    assert.equal(JSON.parse(readFileSync(blocked, "utf8")).revision, 1);
  } finally { h.dispose(); }
  const wdir = mkdtempSync(join(tmpdir(), "cho-r1-s9w-"));
  const mirrorBlocked = join(wdir, "dsh-policy-mirror.json");
  mkdirSync(mirrorBlocked);
  const w = await harness({ role: "worker", dir: wdir, clock: ck });
  try {
    const doc = { version: 1, authorityServerId: "ctrl", authorityEpoch: 1, revision: 1, updatedAt: T0, suppliers: {} };
    const rejected = w.service.applySyncedPolicy(doc);
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.revision, 0);
    assert.equal(w.service.getView().revision, 0, "memory mirror unchanged on persistence failure");
    rmSync(mirrorBlocked, { recursive: true, force: true });
    assert.equal(w.service.applySyncedPolicy(doc).accepted, true);
    assert.equal(w.service.getView().revision, 1);
  } finally { w.dispose(); try { rmSync(wdir, { recursive: true, force: true }); } catch {} }
});

test("R1-M9 partial scans report failed/truncated hosts, never release naturally on partial evidence, and retry next cycle", async () => {
  const ck = clock();
  const dir = mkdtempSync(join(tmpdir(), "cho-r1-m9-"));
  let scanOk = false; let scans = 0;
  const options = { scanAgents: async () => { scans += 1; return scanOk ? { ok: true, scannedAt: ck.now(), sessions: [], failedHosts: [], truncatedHosts: [] } : { ok: false, scannedAt: ck.now(), sessions: [], failedHosts: ["win-1"], truncatedHosts: ["win-2"] }; } };
  const h = await harness({ clock: ck, dir, options, handlers: { [FACT]: () => facts([row("tokenplan", failure("e1", "supplier_unavailable", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    ck.set(T0 + COOLDOWN);
    await h.service.tick();
    assert.ok(scans >= 1);
    let view = h.service.getView();
    assert.equal(view.suppliers[0].state, "cooldown", "partial scan cannot trigger natural release");
    assert.equal(view.suppliers[0].holding, true);
    assert.equal(view.degradedAgCount, null);
    const revAfterPartial = view.revision;
    // Repeated tick with the same partial evidence retries scan but must not keep bumping/broadcasting the lease.
    await h.service.tick();
    assert.equal(h.service.getView().revision, revAfterPartial, "idempotent hold while lease is fresh");
    assert.ok(scans >= 2, "next cycle retries scan");
    scanOk = true;
    await h.service.tick();
    view = h.service.getView();
    assert.equal(view.suppliers[0].state, "available");
    assert.ok(view.revision > revAfterPartial);
  } finally { h.dispose(); }
  // Default scanner: one client failure and one truncated pagination still discover local AG, report ok:false + hosts.
  const kit = { api: {
    hosts: { list: async () => ({ self: { serverId: "home", label: "家-pc" }, hosts: [{ serverId: "win-1", enabled: true, status: "online" }, { serverId: "win-2", enabled: true, status: "online" }] }), client: async (id) => {
      if (id === "win-1") throw new Error("remote unreachable");
      return { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "same" } }) }, dispose: async () => {} };
    } },
    agents: { list: async () => ({ entries: [{ agent: ag("local-ag", "root-1") }], pageInfo: { hasMore: false } }) },
  } };
  const d = await harness({ clock: clock(), dir: mkdtempSync(join(tmpdir(), "cho-r1-m9b-")), kit, targets: [{ serverId: "win-1", label: "w1" }, { serverId: "win-2", label: "w2" }] });
  try {
    const inv = await d.service.refreshAgInventory();
    assert.equal(inv.ok, false);
    assert.deepEqual(inv.failedHosts, ["win-1"]);
    assert.deepEqual(inv.truncatedHosts, ["win-2"]);
    assert.deepEqual(inv.sessions.map((s) => s.agentId), ["local-ag"]);
  } finally { d.dispose(); }
});

test("R1-M9 wake and 90s reminder are idempotent and retry after partial scan until complete", async () => {
  const ck = clock();
  const dir = mkdtempSync(join(tmpdir(), "cho-r1-wake-"));
  const session = { agentId: "ag-1", serverId: "home", ownerAgentId: "root-1", requirement: "R1" };
  let inventory = { ok: false, scannedAt: T0, sessions: [session], failedHosts: ["win-1"], truncatedHosts: [] };
  const h = await harness({ clock: ck, dir, kit: paseo([session]), options: { scanAgents: async () => ({ ...inventory, scannedAt: ck.now() }) }, handlers: { [FACT]: () => facts([row("tokenplan", failure("e1", "supplier_unavailable", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    ck.set(T0 + COOLDOWN);
    const restored = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(restored.suppliers[0].state, "available");
    assert.equal(h.deliveries.length, 1, "known running AG woken once even though scan is partial");
    assert.equal(restored.pendingReminders, 1);
    // Repeated ordinary work while part of the inventory is missing cannot duplicate the wake.
    await h.service.tick(); await h.service.refreshHotPath();
    assert.equal(h.deliveries.length, 1);
    ck.advance(90_000);
    inventory = { ok: false, scannedAt: ck.now(), sessions: [session], failedHosts: ["win-1"], truncatedHosts: [] };
    await h.service.tick();
    assert.equal(h.deliveries.length, 1, "partial scan does not send reminder; reminder remains pending for retry");
    assert.equal(h.service.getView().pendingReminders, 1);
    inventory = { ok: true, scannedAt: ck.now(), sessions: [session], failedHosts: [], truncatedHosts: [] };
    await h.service.tick();
    assert.equal(h.deliveries.length, 2, "reminder sent exactly once after inventory becomes complete");
    assert.match(h.deliveries[1].t, /DSH 恢复提醒/);
    await h.service.tick(); ck.advance(1_000); await h.service.tick();
    assert.equal(h.deliveries.length, 2, "reminder never repeats");
    assert.equal(h.service.getView().pendingReminders, 0);
  } finally { h.dispose(); }
});

test("R1-A3 breaker clear probes capability, targets only online ever-reported hosts with {supplierId}, skips legacy/false with view marker+log, caches and invalidates on directory change", async () => {
  const ck = clock();
  const kit = paseo();
  const dirState = { oldLabel: "旧节点A" };
  const hosts = [
    { serverId: "win-reported", label: "曾上报主机", enabled: true, status: "online" },
    { serverId: "win-never", label: "没上报过", enabled: true, status: "online" },
    { serverId: "win-old", label: "旧版主机", enabled: true, status: "online" },
    { serverId: "win-false", label: "能力为假主机", enabled: true, status: "online" },
  ];
  kit.api.hosts.list = async () => ({ self: { serverId: "home", label: "家-pc" }, hosts: hosts.map((h) => ({ ...h, label: h.serverId === "win-old" ? dirState.oldLabel : h.label })) });
  let active = failure("q1", "quota_exhausted", T0 - 1);
  const capCalls = [];
  const clearCalls = [];
  const handlers = {
    [FACT]: ({ serverId }) => serverId === "win-never" || serverId === "win-new" ? facts([]) : facts([row("tokenplan", active)]),
    ["dsh-orchestrator.get-capabilities"]: ({ serverId, input }) => {
      assert.deepEqual(input, {});
      capCalls.push(serverId);
      if (serverId === "win-old") throw new Error("unknown rpc get-capabilities");
      if (serverId === "win-false") return { clearBreakerBySupplier: false };
      return { clearBreakerBySupplier: true };
    },
    ["dsh-orchestrator.clear-breaker"]: ({ serverId, input }) => { clearCalls.push({ serverId, input }); return { ok: true }; },
  };
  const targets = hosts.map((h) => ({ serverId: h.serverId, label: h.label }));
  const h = await harness({ clock: ck, kit, handlers, targets });
  try {
    await h.service.refreshFacts();
    let view = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    // Only capable online hosts that ever reported tokenplan receive the targeted request.
    assert.deepEqual(clearCalls.map((c) => c.serverId).sort(), ["home", "win-reported"]);
    for (const call of clearCalls) assert.deepEqual(call.input, { supplierId: "tokenplan" });
    assert.equal(capCalls.includes("win-never"), false, "never-reported host gets neither capability probe nor clear");
    assert.deepEqual([...capCalls].sort(), ["home", "win-false", "win-old", "win-reported"]);
    // Legacy (no RPC) and explicit false never receive {} or any clear payload.
    assert.equal(capCalls.includes("win-old"), true);
    assert.equal(capCalls.includes("win-false"), true);
    assert.deepEqual(view.manualClearHosts, [
      { serverId: "win-false", label: "能力为假主机", suppliers: ["tokenplan"] },
      { serverId: "win-old", label: "旧版主机", suppliers: ["tokenplan"] },
    ]);
    assert.equal(h.logs.filter((line) => /requires manual clearing/.test(line)).length, 2);
    assert.equal(h.logs.some((line) => /"\{\}"/.test(line)), false);
    // Capabilities are cached per host: a second recovery without directory changes reuses them.
    ck.advance(1_000);
    active = failure("q2", "quota_exhausted", ck.now());
    await h.service.refreshFacts();
    view = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.deepEqual(clearCalls.map((c) => c.serverId).sort(), ["home", "home", "win-reported", "win-reported"]);
    assert.equal(capCalls.length, 4, "no new capability probes while directory is unchanged");
    assert.equal(view.manualClearHosts.length, 2);
    // Directory change (label change here) invalidates cached capabilities; next recovery re-probes once per eligible host.
    // Real directory change: a new host joins the Paseo directory (and target list). It never reported facts yet.
    hosts.push({ serverId: "win-new", label: "新加入主机", enabled: true, status: "online" });
    targets.push({ serverId: "win-new", label: "新加入主机" });
    await h.service.tick();
    ck.advance(1_000);
    active = failure("q3", "quota_exhausted", ck.now());
    await h.service.refreshFacts();
    view = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(capCalls.length, 8, "directory change invalidated capability cache");
    assert.equal(capCalls.filter((id) => id === "win-old").length, 2);
    assert.equal(clearCalls.at(-1).input.supplierId, "tokenplan");
    assert.deepEqual(view.manualClearHosts.find((x) => x.serverId === "win-old"), { serverId: "win-old", label: "旧版主机", suppliers: ["tokenplan"] });
  } finally { h.dispose(); }
});

test("R1-M9 follow-up: reachability recovery wakes only newly discovered AG sessions once and merges them into the same batch reminder", async () => {
  const ck = clock();
  const known = { agentId: "ag-known", serverId: "home", ownerAgentId: "root-known", requirement: "R1" };
  const late = { agentId: "ag-late", serverId: "win-late", ownerAgentId: "root-late", requirement: "R1" };
  let reachable = false;
  const scanCalls = [];
  const options = {
    scanAgents: async () => ({ ok: reachable, scannedAt: ck.now(), sessions: reachable ? [known, late] : [known], failedHosts: reachable ? [] : ["win-late"], truncatedHosts: [] }),
    scanAgHosts: async (_api, hostIds) => {
      scanCalls.push([...hostIds]);
      return reachable
        ? { ok: true, scannedAt: ck.now(), sessions: [late], failedHosts: [], truncatedHosts: [] }
        : { ok: false, scannedAt: ck.now(), sessions: [], failedHosts: [...hostIds], truncatedHosts: [] };
    },
  };
  const h = await harness({ clock: ck, options, handlers: { [FACT]: () => facts([row("tokenplan", failure("q1", "quota_exhausted", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    ck.set(T0 + 1_000);
    const view = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(view.suppliers[0].state, "available");
    assert.equal(h.deliveries.length, 1, "known partial-result AG woken immediately once");
    assert.equal(h.deliveries[0].a, "root-known");
    assert.equal(view.pendingReminders, 1);
    // Repeated cycles while the missing host is unreachable: bounded task retried, no duplicate sends.
    ck.advance(1_000); await h.service.tick();
    ck.advance(1_000); await h.service.tick();
    assert.ok(scanCalls.length >= 2);
    assert.ok(scanCalls.every((hosts) => hosts.length === 1 && hosts[0] === "win-late"), "only unfinished hosts are rescanned");
    assert.equal(h.deliveries.length, 1);
    // Host becomes reachable before the 90s reminder: late session gets its first wakeup exactly once.
    reachable = true;
    ck.advance(1_000); await h.service.tick();
    assert.equal(h.deliveries.length, 2);
    assert.equal(h.deliveries[1].a, "root-late");
    assert.match(h.deliveries[1].t, /^\[DSH 恢复可用\]/);
    assert.match(h.deliveries[1].t, /ag-late/);
    ck.advance(1_000); await h.service.tick();
    ck.advance(1_000); await h.service.tick();
    assert.equal(h.deliveries.length, 2, "already-woken agentId is not sent again on later scans");
    // R2-03: each session has its own 90s clock from its successful recovered notification.
    // root-known was notified at T0+1000 → due at T0+91000; root-late at T0+4000 → due at T0+94000.
    ck.set(T0 + 1_000 + 90_000); await h.service.tick();
    assert.equal(h.deliveries.length, 3, "at T0+91000 only the initial session is due");
    assert.equal(h.deliveries[2].a, "root-known");
    assert.match(h.deliveries[2].t, /^\[DSH 恢复提醒\][\s\S]*ag-known/);
    assert.doesNotMatch(h.deliveries[2].t, /ag-late/, "late session is not on its own reminder early");
    ck.set(T0 + 93_999); await h.service.tick();
    assert.equal(h.deliveries.length, 3, "late session not reminded before notifiedAt+90s");
    ck.set(T0 + 94_000); await h.service.tick();
    assert.equal(h.deliveries.length, 4, "late session gets one independent reminder at its own notifiedAt+90s");
    assert.equal(h.deliveries[3].a, "root-late");
    assert.match(h.deliveries[3].t, /^\[DSH 恢复提醒\][\s\S]*ag-late/);
    assert.doesNotMatch(h.deliveries[3].t, /ag-known/);
    ck.advance(1_000); await h.service.tick();
    assert.equal(h.deliveries.length, 4, "each session reminder is never repeated");
  } finally { h.dispose(); }
});

test("R1-M9 follow-up: pending recovery expires after 15 minutes, logs unscanned hosts without sending, and later recovery batches stay independent", async () => {
  const ck = clock();
  let reachedOld = false; let reachedNew = false;
  const oldAg = { agentId: "ag-old", serverId: "old-host", ownerAgentId: "root-old", requirement: "R1" };
  const newAg = { agentId: "ag-new", serverId: "new-host", ownerAgentId: "root-new", requirement: "R2" };
  let fullMode = "old-only";
  const options = {
    scanAgents: async () => {
      if (fullMode === "old-only") return { ok: false, scannedAt: ck.now(), sessions: [], failedHosts: ["old-host"], truncatedHosts: [] };
      if (fullMode === "new-only") return { ok: false, scannedAt: ck.now(), sessions: [], failedHosts: ["new-host"], truncatedHosts: [] };
      return { ok: true, scannedAt: ck.now(), sessions: [oldAg, newAg], failedHosts: [], truncatedHosts: [] };
    },
    scanAgHosts: async (_api, hostIds) => {
      if (hostIds.includes("old-host")) {
        return reachedOld ? { ok: true, scannedAt: ck.now(), sessions: [oldAg], failedHosts: [], truncatedHosts: [] } : { ok: false, scannedAt: ck.now(), sessions: [], failedHosts: ["old-host"], truncatedHosts: [] };
      }
      return reachedNew ? { ok: true, scannedAt: ck.now(), sessions: [newAg], failedHosts: [], truncatedHosts: [] } : { ok: false, scannedAt: ck.now(), sessions: [], failedHosts: ["new-host"], truncatedHosts: [] };
    },
  };
  const h = await harness({ clock: ck, options, handlers: { [FACT]: () => facts([row("tokenplan", failure("q1", "quota_exhausted", T0 - 1)), row("deepseek", failure("q2", "quota_exhausted", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    ck.set(T0);
    await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    fullMode = "new-only";
    ck.set(T0 + 1_000);
    await h.service.handleAction({ action: "restore", supplier: "deepseek" });
    assert.equal(h.deliveries.length, 0);
    assert.equal(h.service.getView().pendingReminders, 2);
    // Old batch host recovers: only its session is woken and appended to batch 1.
    reachedOld = true;
    ck.set(T0 + 2_000); await h.service.tick();
    assert.equal(h.deliveries.length, 1);
    assert.equal(h.deliveries[0].a, "root-old");
    assert.match(h.deliveries[0].t, /ag-old/);
    // New batch host still down: old batch cleared independently, new one keeps retrying.
    ck.set(T0 + 3_000); await h.service.tick();
    assert.equal(h.deliveries.length, 1);
    reachedNew = true;
    fullMode = "all";
    ck.set(T0 + 4_000); await h.service.tick();
    assert.equal(h.deliveries.length, 2);
    assert.equal(h.deliveries[1].a, "root-new");
    assert.match(h.deliveries[1].t, /ag-new/);
    // R2-03 per-session clocks: old notified at T0+2000 → due T0+92000; new at T0+4000 → due T0+94000.
    ck.set(T0 + 90_000); await h.service.tick();
    assert.equal(h.deliveries.length, 2, "old batch recoveredAt+90s alone no longer triggers reminders");
    ck.set(T0 + 92_000); await h.service.tick();
    assert.equal(h.deliveries.length, 3);
    assert.equal(h.deliveries[2].a, "root-old");
    assert.match(h.deliveries[2].t, /^\[DSH 恢复提醒\][\s\S]*ag-old/);
    assert.doesNotMatch(h.deliveries[2].t, /ag-new/);
    ck.set(T0 + 94_000); await h.service.tick();
    assert.equal(h.deliveries.length, 4);
    assert.equal(h.deliveries[3].a, "root-new");
    assert.match(h.deliveries[3].t, /^\[DSH 恢复提醒\][\s\S]*ag-new/);
    assert.doesNotMatch(h.deliveries[3].t, /ag-old/);
  } finally { h.dispose(); }

  // Expiry: a host that never becomes reachable is dropped at 15m with one sanitized log; no wakeup is emitted.
  const ck2 = clock(T0 + 20_000_000);
  let targetedCalls = 0;
  const expiring = await harness({ clock: ck2, options: {
    scanAgents: async () => ({ ok: false, scannedAt: ck2.now(), sessions: [], failedHosts: ["win-dead"], truncatedHosts: [] }),
    scanAgHosts: async (_api, hostIds) => { targetedCalls += 1; return { ok: false, scannedAt: ck2.now(), sessions: [], failedHosts: [...hostIds], truncatedHosts: [] }; },
  }, handlers: { [FACT]: () => facts([row("tokenplan", failure("q9", "quota_exhausted", clockStart()) )]) }, });
  try {
    await expiring.service.refreshFacts();
    ck2.advance(1_000);
    const start = ck2.now();
    await expiring.service.handleAction({ action: "restore", supplier: "tokenplan" });
    ck2.set(start + 1_000); await expiring.service.tick();
    assert.equal(targetedCalls, 1);
    ck2.set(start + 15 * 60_000 - 1); await expiring.service.tick();
    assert.equal(targetedCalls, 2, "still retried just before deadline");
    const logsBefore = expiring.logs.length;
    ck2.set(start + 15 * 60_000); await expiring.service.tick();
    const expiryLogs = expiring.logs.slice(logsBefore).filter((line) => /recovery catch-up batch .* expired after 15m; hosts never fully scanned: win-dead/.test(line));
    assert.equal(expiryLogs.length, 1, "expired task logged once with batch/supplier/unscanned hosts");
    assert.match(expiryLogs[0], /supplier tokenplan/);
    ck2.advance(1_000); await expiring.service.tick();
    assert.equal(targetedCalls, 2, "expired task is gone and never rescanned");
    assert.equal(expiring.deliveries.length, 0, "expired pending recovery never sends wakeups or reminders");
  } finally { expiring.dispose(); }
});

function clockStart() { return T0 + 19_999_000; }

test("R1-S7 probe result cross-checks ok, canonicalSupplierId and supplierId; mismatched or inconsistent results are inconclusive and never restore or retire", async () => {
  const baseProbe = (classification, at) => probe(classification, at);
  const cases = [
    { name: "ok=false with classification=available", mutate: (p) => ({ ...p, ok: false }) },
    { name: "ok=true with classification=quota_exhausted", mutate: (p) => ({ ...baseProbe("quota_exhausted", p.probedAt), ok: true }) },
    { name: "canonicalSupplierId belongs to another supplier", mutate: (p) => ({ ...p, canonicalSupplierId: "other-provider" }) },
    { name: "supplierId belongs to another supplier", mutate: (p) => ({ ...p, supplierId: "other-provider" }) },
  ];
  for (const item of cases) {
    const ck = clock(T0);
    const h = await harness({ clock: ck, handlers: {
      [FACT]: () => facts([row("tokenplan", failure("e-s7", "supplier_unavailable", T0 - 1))]),
      [PROBE]: () => item.mutate(baseProbe("available", ck.now())),
    } });
    try {
      await h.service.refreshFacts();
      ck.set(T0 + 50_000);
      const view = await h.service.handleAction({ action: "probe", supplier: "tokenplan" });
      const supplier = view.suppliers.find((s) => s.canonicalSupplierId === "tokenplan");
      assert.equal(h.r.count(PROBE), 1, item.name);
      assert.equal(supplier.state, "cooldown", `${item.name}: must stay cooldown, never available/retired`);
      assert.equal(supplier.probing, false, `${item.name}: probing flag released`);
      assert.ok(h.logs.some((line) => /inconsistent probe result.*ignored as inconclusive/.test(line)), `${item.name}: rejection logged`);
      assert.equal(supplier.lastProbeClassification, null, `${item.name}: invalid classification not recorded as fact`);
      assert.ok(supplier.until >= T0 + COOLDOWN, `${item.name}: original natural cooldown window preserved`);
    } finally { h.dispose(); }
  }
  // Trimmed/case-insensitive matching is canonicalisation, not a mismatch: a consistent result restores normally.
  const ck = clock(T0);
  const h = await harness({ clock: ck, handlers: {
    [FACT]: () => facts([row("tokenplan", failure("e-s7-ok", "supplier_unavailable", T0 - 1))]),
    [PROBE]: () => ({ ...baseProbe("available", ck.now()), canonicalSupplierId: " tokenplan ", supplierId: "TokenPlan" }),
  } });
  try {
    await h.service.refreshFacts();
    ck.set(T0 + 50_000);
    const view = await h.service.handleAction({ action: "probe", supplier: "tokenplan" });
    assert.equal(view.suppliers.find((s) => s.canonicalSupplierId === "tokenplan").state, "available");
    assert.equal(h.logs.some((line) => /inconsistent probe result/.test(line)), false);
  } finally { h.dispose(); }
});

test("R1-S10 supplier count is capped at 64 during real facts aggregation while existing suppliers stay maintainable", async () => {
  const ck = clock(T0);
  const rows = Array.from({ length: 70 }, (_, index) => row(`supplier-${String(index).padStart(2, "0")}`, failure(`soft-cap-${index}`, "supplier_unavailable", T0 - 1)));
  const h = await harness({ clock: ck, handlers: { [FACT]: () => facts(rows) } });
  try {
    await h.service.refreshFacts();
    const view = h.service.getView();
    assert.equal(view.suppliers.length, 64, "view/authority never exceeds 64 suppliers");
    const ids = view.suppliers.map((s) => s.canonicalSupplierId).sort();
    assert.deepEqual(ids, rows.slice(0, 64).map((r) => r.canonicalSupplierId).sort());
    const disk = JSON.parse(readFileSync(join(h.dir, "dsh-policy-authority.json"), "utf8"));
    assert.equal(Object.keys(disk.suppliers).length, 64);
    assert.ok(h.logs.some((line) => /supplier limit 64 reached; ignoring additional DSH supplier facts/.test(line)), "overflow logged once");
    // At the cap, facts for an already-known supplier are still applied: severity can escalate to retired.
    h.r.calls.length = 0;
    const nextRows = [...rows.slice(0, 64)];
    nextRows[0] = row("supplier-00", failure("quota-cap", "quota_exhausted", T0 + 10));
    const h2 = await harness({ clock: ck, handlers: { [FACT]: () => facts(nextRows) } });
    try {
      await h2.service.refreshFacts();
      assert.equal(h2.service.getView().suppliers.length, 64);
      assert.equal(h2.service.getView().suppliers.find((s) => s.canonicalSupplierId === "supplier-00").state, "retired");
    } finally { h2.dispose(); }
  } finally { h.dispose(); }
});

test("R1-S10 create gate internal errors fail open for I1 with a throttled sanitized log and never leak the raw exception", async () => {
  const ck = clock(T0);
  const h = await harness({ clock: ck, handlers: { [FACT]: () => facts([row("tokenplan", failure("e-s10", "quota_exhausted", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    const DSH = 'dsh-managed/["tokenplan","deepseek-v4.1-flash-1214"]';
    assert.ok(h.service.getCreateBlockedMessage(DSH, { requirement: "R200-S10" }), "normal dispatched path still blocked");
    const boom = new Proxy({}, { get() { throw new Error("SECRET_RAW_GATE_DETAIL"); } });
    assert.equal(h.service.getCreateBlockedMessage(DSH, boom), null, "internal error must fail open, not throw or block manual/top-level");
    const gateLogs = h.logs.filter((line) => /create gate failed open/.test(line));
    assert.equal(gateLogs.length, 1, "I1 fail-open logged");
    assert.match(gateLogs[0], /I1/);
    assert.match(gateLogs[0], /manual\/top-level/);
    assert.doesNotMatch(gateLogs[0], /SECRET_RAW_GATE_DETAIL|boom|Error:/);
    for (let i = 0; i < 5; i += 1) assert.equal(h.service.getCreateBlockedMessage(DSH, boom), null);
    assert.equal(h.logs.filter((line) => /create gate failed open/.test(line)).length, 1, "repeated failures throttled to one line");
  } finally { h.dispose(); }
});
