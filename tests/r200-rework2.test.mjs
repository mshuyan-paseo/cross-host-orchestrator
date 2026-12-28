import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";

/** R200 rework #2 — CHO mandatory M9 offline/late reminders + S8 DSH gate + A3 failure/TTL + dead-import hygiene. */
const loadService = () => import("../server/dsh-policy-service.ts");
const T0 = 1_800_000_000_000;
const COOLDOWN = 5 * 60_000;
const FACT = "dsh-orchestrator.get-supplier-failure-facts";
const CAP = "dsh-orchestrator.get-capabilities";
const CLEAR = "dsh-orchestrator.clear-breaker";
const DSH = 'dsh-managed/["tokenplan","deepseek-v4.1-flash-1214"]';

function clock(start = T0) { let v = start; return { now: () => v, set: (n) => { v = n; }, advance: (n) => { v += n; } }; }
function failure(eventId, kind, occurredAt) { return { eventId, kind, occurredAt, httpStatus: null, code: null, sanitizedError: `${kind} from supplier` }; }
function facts(rows) { return { generatedAt: T0, suppliers: rows }; }
function row(id, activeFailure = null) { return { canonicalSupplierId: id, supplierId: id, lastSuccessAt: null, activeFailure }; }
function ag(id, parent, serverId = "home") { return { agentId: id, serverId, ownerAgentId: parent, requirement: "R2" }; }
function paseo(local = []) { const state = { local, hosts: [] }; return { state, api: { hosts: { list: async () => ({ self: { serverId: "home", label: "家-pc" }, hosts: [] }), client: async () => { throw new Error("no remote"); } }, agents: { list: async () => ({ entries: state.local.map((agent) => ({ agent })), pageInfo: { hasMore: false } }) } } }; }
function reader(handlers) { const calls = []; return { calls, count: (m) => calls.filter((c) => c.method === m).length, async invoke(serverId, pluginId, method, input = {}, options = {}) { calls.push({ serverId, pluginId, method, input: JSON.parse(JSON.stringify(input ?? {})), options }); const h = handlers[method]; if (!h) throw new Error(`no handler ${method}`); return h({ serverId, input, options }); } }; }
async function harness({ clock: ck = clock(), dir = mkdtempSync(join(tmpdir(), "cho-r2-")), kit = paseo(), handlers = {}, options = {}, role = "controller", targets = [], authorityId = "ctrl-home", deliver = null } = {}) {
  const { createDshPolicyService } = await loadService();
  const deliveries = []; const logs = [];
  const r = reader(handlers);
  const delivery = { async sendQueuedNotice(a, t) { const ok = deliver ? await deliver(a, t) : true; deliveries.push({ a, t, at: ck.now(), ok }); return ok; } };
  const service = createDshPolicyService({ getSettings: () => ({ targetHosts: targets }), getRole: () => role, hostFactsReader: r, delivery, now: () => ck.now(), dataDir: dir, authorityServerId: authorityId, autoStart: false, log: (l) => logs.push(l), ...options });
  service.attachPaseo(kit.api);
  return { service, r, clock: ck, dir, kit, deliveries, logs, dispose() { service.dispose(); try { rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

/** Production default scanner fixture: worker-1 is registered/enabled in the real directory but offline at recovery. */
function offlineWorkerKit() {
  const state = { online: false, remoteEntries: [] };
  return {
    state,
    api: {
      hosts: {
        list: async () => ({ self: { serverId: "home", label: "家-pc" }, hosts: [{ serverId: "worker-1", label: "公司-pc", enabled: true, status: state.online ? "online" : "offline" }] }),
        client: async (id) => {
          if (id !== "worker-1" || !state.online) throw new Error("worker-1 offline");
          return { agents: { list: async () => ({ entries: state.remoteEntries.map((agent) => ({ agent })), pageInfo: { hasMore: false } }) }, dispose: async () => {} };
        },
      },
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
    },
  };
}

test("R2-02 M9: registered offline host is included in pending recovery; when it returns online its running dispatched AG gets one catch-up wakeup and its own per-session reminder", async () => {
  const ck = clock();
  const kit = offlineWorkerKit();
  const h = await harness({ clock: ck, kit, targets: [{ serverId: "worker-1", label: "公司-pc" }], handlers: { [FACT]: () => facts([row("tokenplan", failure("q-offline", "quota_exhausted", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    const restored = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(restored.suppliers.find((s) => s.canonicalSupplierId === "tokenplan").state, "available");
    assert.equal(h.deliveries.length, 0);
    assert.equal(h.service.getView().pendingReminders, 1, "empty batch is held open for the offline host");
    assert.equal(restored.lastRecovery.woken, 0);
    assert.equal(restored.lastRecovery.reminderScheduled, true);
    // Still offline over repeated cycles: task is retained (not falsely complete because zero online targets were scanned).
    for (let i = 0; i < 3; i += 1) { ck.advance(1_000); await h.service.tick(); }
    assert.equal(h.deliveries.length, 0);
    assert.equal(h.service.getView().pendingReminders, 1, "pending reminder/task survives while host is offline");
    // Host reconnects with a running dispatched AG. The very next cycle performs targeted catch-up.
    kit.state.online = true;
    kit.state.remoteEntries = [{ id: "ag-on-worker", provider: "antigravity/gemini-4-neon", status: "running", labels: { "paseo.parent-agent-id": "root-1", requirement: "R2" } }];
    ck.advance(1_000);
    const notifiedAt = ck.now();
    await h.service.tick();
    assert.equal(h.deliveries.length, 1, "online return delivers first wakeup immediately");
    assert.equal(h.deliveries[0].a, "root-1");
    assert.match(h.deliveries[0].t, /^\[DSH 恢复可用\]/);
    assert.match(h.deliveries[0].t, /ag-on-worker/);
    assert.equal(h.service.getView().lastRecovery.woken, 1);
    assert.equal(h.service.getView().pendingReminders, 1, "late session has its own reminder pending from notifiedAt, not sent in the wake tick");
    ck.advance(1_000); await h.service.tick();
    ck.advance(1_000); await h.service.tick();
    assert.equal(h.deliveries.length, 1, "no duplicate wakeups while host stays online");
    ck.set(notifiedAt + 90_000 - 1); await h.service.tick();
    assert.equal(h.deliveries.length, 1, "no reminder before notifiedAt+90s");
    ck.set(notifiedAt + 90_000); await h.service.tick();
    assert.equal(h.deliveries.length, 2, "exactly one reminder at notifiedAt+90s");
    assert.match(h.deliveries[1].t, /^\[DSH 恢复提醒\]/);
    assert.match(h.deliveries[1].t, /ag-on-worker/);
    ck.advance(1_000); await h.service.tick();
    assert.equal(h.deliveries.length, 2);
    assert.equal(h.service.getView().pendingReminders, 0);
  } finally { h.dispose(); }
});

test("R2-03 M9: a session first discovered after the old batch deadline receives only its [DSH 恢复可用] wake, then at most one reminder 90s after its own notifiedAt — never two messages in one tick", async () => {
  const ck = clock();
  let reachable = false;
  const late = ag("ag-late", "root-late", "win-late");
  const lateSessions = () => [late];
  const options = {
    scanAgents: async () => reachable
      ? { ok: true, scannedAt: ck.now(), sessions: lateSessions(), failedHosts: [], truncatedHosts: [] }
      : { ok: false, scannedAt: ck.now(), sessions: [], failedHosts: ["win-late"], truncatedHosts: [], offlineHosts: [] },
    scanAgHosts: async (_api, hostIds) => reachable
      ? { ok: true, scannedAt: ck.now(), sessions: hostIds.includes("win-late") ? lateSessions() : [], failedHosts: [], truncatedHosts: [], offlineHosts: [] }
      : { ok: false, scannedAt: ck.now(), sessions: [], failedHosts: [...hostIds], truncatedHosts: [], offlineHosts: [] },
  };
  const h = await harness({ clock: ck, options, handlers: { [FACT]: () => facts([row("tokenplan", failure("q-late", "quota_exhausted", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    const restoredAt = T0;
    await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(h.deliveries.length, 0);
    assert.equal(h.service.getView().pendingReminders, 1);
    ck.set(restoredAt + 90_000);
    await h.service.tick();
    assert.equal(h.deliveries.length, 0, "partial inventory at old batch deadline sends nothing and keeps pending");
    assert.equal(h.service.getView().pendingReminders, 1);
    reachable = true;
    ck.set(restoredAt + 120_000);
    const notifiedAt = ck.now();
    await h.service.tick();
    assert.equal(h.deliveries.length, 1, "same tick sends ONLY the first recovered wakeup, never recovered+reminder");
    assert.match(h.deliveries[0].t, /^\[DSH 恢复可用\]/);
    assert.match(h.deliveries[0].t, /ag-late/);
    assert.equal(h.deliveries.some((d) => /DSH 恢复提醒/.test(d.t)), false);
    assert.equal(h.service.getView().pendingReminders, 1, "late session reminder starts its own 90s clock");
    ck.advance(1_000); await h.service.tick();
    assert.equal(h.deliveries.length, 1, "no repeat recovered wakeup or early reminder");
    ck.set(notifiedAt + 89_999); await h.service.tick();
    assert.equal(h.deliveries.length, 1, "89.999s after notifiedAt still no reminder");
    ck.set(notifiedAt + 90_000); await h.service.tick();
    assert.equal(h.deliveries.length, 2);
    assert.match(h.deliveries[1].t, /^\[DSH 恢复提醒\]/);
    assert.match(h.deliveries[1].t, /ag-late/);
    assert.equal(h.deliveries[1].at - notifiedAt, 90_000, "reminder timing is measured from notifiedAt");
    ck.advance(60_000); await h.service.tick();
    assert.equal(h.deliveries.length, 2, "at most one reminder per session");
    assert.equal(h.service.getView().pendingReminders, 0);
  } finally { h.dispose(); }
});

test("R2-03 M9 receipts: notifiedAt and the session reminder clock start only for the owner whose queue actually accepted the wakeup; a rejected owner is never told 'already notified 90s ago'", async () => {
  const ck = clock();
  const okSession = ag("ag-ok", "root-ok");
  const failedSession = ag("ag-fail", "root-fail");
  const options = { scanAgents: async () => ({ ok: true, scannedAt: ck.now(), sessions: [okSession, failedSession], failedHosts: [], truncatedHosts: [], offlineHosts: [] }) };
  const h = await harness({ clock: ck, options, deliver: async (owner) => owner === "root-ok", handlers: { [FACT]: () => facts([row("tokenplan", failure("q-receipts", "quota_exhausted", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    const restoredAt = T0;
    await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(h.deliveries.length, 2, "one attempt per owning controller");
    assert.equal(h.deliveries.find((d) => d.a === "root-ok").ok, true);
    assert.equal(h.deliveries.find((d) => d.a === "root-fail").ok, false);
    assert.equal(h.service.getView().lastRecovery.woken, 1);
    assert.equal(h.service.getView().pendingReminders, 1);
    ck.set(restoredAt + 89_999); await h.service.tick();
    assert.equal(h.deliveries.length, 2, "no reminder before 90s from successful receipt");
    ck.set(restoredAt + 90_000); await h.service.tick();
    const reminders = h.deliveries.filter((d) => /^\[DSH 恢复提醒\]/.test(d.t));
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].a, "root-ok");
    assert.match(reminders[0].t, /ag-ok/);
    assert.doesNotMatch(reminders[0].t, /ag-fail/);
    assert.equal(h.deliveries.some((d) => d.a === "root-fail" && /DSH 恢复提醒/.test(d.t)), false, "failed owner never receives a false already-notified reminder");
    assert.equal(h.service.getView().pendingReminders, 0);
  } finally { h.dispose(); }
});

test("R2-S1 S8 closure: DSH create hook reads only explicit labels/config.labels; arbitrary metadata.requirement/metadata.labels never blocks a manual dsh-managed create, authoritative labels still block during cooldown", async () => {
  const ck = clock();
  const hooks = new Map();
  const options = { addHook: (name, handler) => { hooks.set(name, handler); return () => hooks.delete(name); } };
  const h = await harness({ clock: ck, options, handlers: { [FACT]: () => facts([row("tokenplan", failure("soft-s8", "supplier_unavailable", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    const create = hooks.get("agent.create.before");
    assert.equal(typeof create, "function");
    const manualLookalike = { config: { provider: DSH }, metadata: { requirement: "R200", labels: { requirement: "R200", "paseo.parent-agent-id": "root-fake" }, "paseo.parent-agent-id": "root-fake" }, workspaceId: null, env: {} };
    await assert.doesNotReject(() => create({ request: manualLookalike }), "metadata is plugin-owned data, not dispatch authority");
    // Explicit authoritative labels (request.labels or config.labels) are still hard-blocked while cooling.
    await assert.rejects(() => create({ request: { ...manualLookalike, labels: { requirement: "R200" } } }), /R200-DSH/);
    await assert.rejects(() => create({ request: { ...manualLookalike, config: { provider: DSH, labels: { "paseo.parent-agent-id": "root-1" } } } }), /R200-DSH/);
    // Genuine manual no-label request without metadata also passes.
    await assert.doesNotReject(() => create({ request: { config: { provider: DSH }, metadata: {}, workspaceId: null, env: {} } }));
  } finally { h.dispose(); }
});

test("R2-S2 A3: supported-host clear failure enters manualClearHosts and invalidates its capability; capability cache expires by TTL so an in-place upgrade self-heals", async () => {
  const ck = clock();
  const kit = paseo();
  const directory = [
    { serverId: "win-fail", label: "清除失败主机", enabled: true, status: "online" },
    { serverId: "win-upgrade", label: "原地升级主机", enabled: true, status: "online" },
  ];
  kit.api.hosts.list = async () => ({ self: { serverId: "home", label: "家-pc" }, hosts: directory.map((h) => ({ ...h })) });
  let active = failure("q-a3-1", "quota_exhausted", T0 - 1);
  const capCalls = { home: 0, "win-fail": 0, "win-upgrade": 0 };
  const clearCalls = [];
  let failFirstClear = true; let upgraded = false;
  const handlers = {
    [FACT]: () => facts([row("tokenplan", active)]),
    [CAP]: ({ serverId, input }) => {
      assert.deepEqual(input, {});
      capCalls[serverId] = (capCalls[serverId] ?? 0) + 1;
      if (serverId === "win-upgrade" && !upgraded) throw new Error("legacy without get-capabilities");
      return { clearBreakerBySupplier: true };
    },
    [CLEAR]: ({ serverId, input }) => {
      clearCalls.push({ serverId, input });
      assert.deepEqual(input, { supplierId: "tokenplan" });
      if (serverId === "win-fail" && failFirstClear) { failFirstClear = false; throw new Error("transient persistent breaker write failure"); }
      return { ok: true };
    },
  };
  const targets = directory.map((h) => ({ serverId: h.serverId, label: h.label }));
  const h = await harness({ clock: ck, kit, handlers, targets });
  try {
    await h.service.refreshFacts();
    let view = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.deepEqual(view.manualClearHosts.map((x) => x.serverId), ["win-fail", "win-upgrade"]);
    assert.deepEqual(view.manualClearHosts.find((x) => x.serverId === "win-fail"), { serverId: "win-fail", label: "清除失败主机", suppliers: ["tokenplan"], failedAt: T0, attempts: 1, nextRetryAt: T0 + 30_000 });
    assert.ok(h.logs.some((line) => /targeted breaker clear failed/.test(line)));
    assert.ok(h.logs.some((line) => /entered manual-clear fallback/.test(line)));
    assert.deepEqual(clearCalls.map((c) => c.serverId).sort(), ["home", "win-fail"]);
    assert.deepEqual([...Object.keys(capCalls)].filter((id) => capCalls[id] > 0).sort(), ["home", "win-fail", "win-upgrade"]);
    ck.advance(1_000);
    active = failure("q-a3-2", "quota_exhausted", ck.now());
    await h.service.refreshFacts();
    view = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(capCalls["win-fail"], 2, "failed targeted clear invalidated its cached capability → re-probed");
    assert.equal(capCalls["win-upgrade"], 1, "within TTL still cached false, no unnecessary probe");
    assert.deepEqual(clearCalls.filter((c) => c.serverId === "win-fail").length, 2, "re-probed supported host was retried and succeeded");
    assert.deepEqual(view.manualClearHosts.map((x) => x.serverId), ["win-upgrade"], "only still-legacy host remains marked");

    // TTL expiry while the host stays online with identical id/label: in-place upgrade is detected and clears automatically.
    upgraded = true;
    ck.set(T0 + 5 * 60_000 + 10_000);
    active = failure("q-a3-3", "quota_exhausted", ck.now());
    await h.service.refreshFacts();
    view = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(capCalls["win-upgrade"], 2, "false capability entry expired after 5 minutes and was re-probed");
    assert.ok(clearCalls.some((c) => c.serverId === "win-upgrade"), "in-place upgraded host now receives supported clear");
    assert.deepEqual(view.manualClearHosts, [], "manual-clear marker removed after successful automatic clear");
    assert.equal(h.logs.some((line) => /"\{\}"/.test(line)), false, "never falls back to legacy empty payload");
  } finally { h.dispose(); }
});

test("R2-S2 A3 reconnect: an offline→online host with identical serverId and label has its cached negative capability invalidated, re-probes the upgraded plugin and self-heals with a targeted clear", async () => {
  const ck = clock();
  const kit = paseo();
  const directory = [{ serverId: "win-reconnect", label: "重连升级主机", enabled: true, status: "online" }];
  kit.api.hosts.list = async () => ({ self: { serverId: "home", label: "家-pc" }, hosts: directory.map((h) => ({ ...h })) });
  let active = failure("q-reconnect-1", "quota_exhausted", T0 - 1);
  let capCount = 0; let reconnected = false; const clearCalls = [];
  const handlers = {
    [FACT]: () => facts([row("tokenplan", active)]),
    [CAP]: ({ serverId }) => { if (serverId !== "win-reconnect") return { clearBreakerBySupplier: true }; capCount += 1; return { clearBreakerBySupplier: reconnected }; },
    [CLEAR]: ({ serverId, input }) => { clearCalls.push({ serverId, input }); return { ok: true }; },
  };
  const h = await harness({ clock: ck, kit, handlers, targets: [{ serverId: "win-reconnect", label: "重连升级主机" }] });
  try {
    await h.service.refreshFacts();
    let view = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(capCount, 1);
    assert.deepEqual(clearCalls.filter((c) => c.serverId === "win-reconnect"), [], "negative capability caches: no clear or {} fallback for legacy host");
    assert.deepEqual(view.manualClearHosts, [{ serverId: "win-reconnect", label: "重连升级主机", suppliers: ["tokenplan"] }]);
    // Same id + label reconnect. Only online status changes; normal directory signature changes too.
    directory[0].status = "offline";
    ck.advance(500); await h.service.tick();
    reconnected = true;
    directory[0].status = "online";
    ck.advance(500); await h.service.tick();
    assert.equal(capCount, 1, "reconnect itself does not eagerly call capability RPC");
    ck.advance(1_000);
    active = failure("q-reconnect-2", "quota_exhausted", ck.now());
    await h.service.refreshFacts();
    view = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(capCount, 2, "reconnected host re-probed instead of trusting stale cached false");
    assert.deepEqual(clearCalls.filter((c) => c.serverId === "win-reconnect"), [{ serverId: "win-reconnect", input: { supplierId: "tokenplan" } }]);
    assert.deepEqual(view.manualClearHosts, [], "successful targeted clear removes manual-clear hint");
    assert.equal(h.logs.some((line) => /"\{\}"/.test(line)), false);
  } finally { h.dispose(); }
});

function unusedSharedImports(relativePath) {
  const file = new URL(`../${relativePath}`, import.meta.url);
  const source = ts.createSourceFile(relativePath, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imported = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.moduleSpecifier.text !== "../shared/dsh-policy.ts") continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) imported.push(element.name.text);
  }
  const used = new Set();
  const walk = (node, insideImport) => {
    const inImport = insideImport || ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node);
    if (!inImport && ts.isIdentifier(node)) used.add(node.text);
    ts.forEachChild(node, (child) => walk(child, inImport));
  };
  walk(source, false);
  return imported.filter((name) => !used.has(name));
}

test("R2-S3 dead-import hygiene: the seven extracted policy modules have zero unused imports from shared/dsh-policy.ts", () => {
  const modules = ["server/dsh-policy-facts.ts", "server/dsh-policy-probe.ts", "server/dsh-policy-mirror.ts", "server/dsh-policy-recovery.ts", "server/dsh-policy-breaker.ts", "server/dsh-policy-ag-scan.ts", "server/dsh-policy-view.ts"];
  const report = Object.fromEntries(modules.map((module) => [module, unusedSharedImports(module)]));
  const total = Object.values(report).reduce((sum, names) => sum + names.length, 0);
  assert.equal(total, 0, `unused shared imports remain: ${JSON.stringify(report)}`);
});
