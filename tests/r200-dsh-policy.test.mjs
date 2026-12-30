import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * R200 stage 2 — I1–I6 property / scenario tests for the cross-host DSH policy control plane.
 * Every module under test is imported lazily so the same suite runs RED against v0.12.6.
 */

const loadPolicy = () => import("../shared/dsh-policy.ts");
const loadService = () => import("../server/dsh-policy-service.ts");
const loadGuard = () => import("../server/ag-tier-guard.ts");
const loadTool = () => import("../server/host-load-tool.ts");
const loadDelivery = () => import("../server/notification-delivery.ts");
const loadFactsClient = () => import("../server/host-facts-client.ts");

const T0 = 1_800_000_000_000;
const COOLDOWN = 5 * 60_000;
const PROBE_INTERVAL = 5 * 60_000;
const REMINDER = 90_000;
const DSH_PROVIDER = 'dsh-managed/["tokenplan","deepseek-v4.1-flash-1214"]';
const FACT = "dsh-orchestrator.get-supplier-failure-facts";
const PROBE = "dsh-orchestrator.probe-supplier-health";
const CLEAR = "dsh-orchestrator.clear-breaker";
const CAP = "dsh-orchestrator.get-capabilities";
const SYNC = "cross-host-orchestrator.sync-dsh-policy";

function createClock(start = T0) {
  let value = start;
  return {
    now: () => value,
    set(next) { value = next; },
    advance(ms) { value += ms; },
  };
}

function tempDir(prefix = "cho-r200-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makePaseo(options = {}) {
  const state = {
    selfId: options.selfId ?? "home",
    hosts: (options.hosts ?? []).map((item) => ({ status: "online", enabled: true, label: item.label ?? item.serverId, ...item })),
    localAgents: options.localAgents ?? [],
    remoteAgents: new Map(Object.entries(options.remoteAgents ?? {})),
    disposed: [],
  };
  return {
    state,
    setLocal(agents) { state.localAgents = agents; },
    setRemote(serverId, agents) { state.remoteAgents.set(serverId, agents); },
    setHosts(hosts) { state.hosts = hosts.map((item) => ({ status: "online", enabled: true, label: item.label ?? item.serverId, ...item })); },
    api: {
      hosts: {
        list: async () => ({ self: { serverId: state.selfId, label: "家-pc" }, hosts: state.hosts.map((item) => ({ ...item })) }),
        client: async (serverId) => {
          const remote = state.remoteAgents.get(serverId) ?? [];
          return {
            agents: {
              list: async () => ({ entries: remote.map((agent) => ({ agent })), pageInfo: { hasMore: false } }),
            },
            dispose: async () => { state.disposed.push(serverId); },
          };
        },
      },
      agents: {
        list: async () => ({ entries: state.localAgents.map((agent) => ({ agent })), pageInfo: { hasMore: false } }),
      },
    },
  };
}

function makeReader(handlers = {}) {
  const calls = [];
  const api = {
    calls,
    handlers,
    on(method, handler) { handlers[method] = handler; },
    count(method) { return calls.filter((call) => call.method === method).length; },
    async invoke(serverId, pluginId, method, input = {}, options = {}) {
      calls.push({ serverId, pluginId, method, input: input === undefined ? undefined : JSON.parse(JSON.stringify(input)), timeoutMs: options.timeoutMs });
      const handler = handlers[`${serverId}|${method}`] ?? handlers[method];
      if (!handler) throw new Error(`no fake handler for ${method}`);
      const value = typeof handler === "function" ? await handler({ serverId, pluginId, method, input, options, calls }) : handler;
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    },
  };
  return api;
}

function row(supplierId, extra = {}) {
  return {
    canonicalSupplierId: supplierId.trim().toLowerCase(),
    supplierId,
    lastSuccessAt: extra.lastSuccessAt ?? null,
    activeFailure: extra.activeFailure ?? null,
  };
}

function failure(eventId, kind, occurredAt, extra = {}) {
  return {
    eventId,
    kind,
    occurredAt,
    httpStatus: extra.httpStatus ?? null,
    code: extra.code ?? null,
    sanitizedError: extra.sanitizedError ?? `${kind} from supplier`,
  };
}

function facts(rows) {
  return { generatedAt: T0, suppliers: rows };
}

function probeResult(classification, probedAt, extra = {}) {
  return {
    ok: classification === "available",
    canonicalSupplierId: "tokenplan",
    supplierId: "tokenplan",
    testedModel: "deepseek-v4.1-flash-1214",
    classification,
    httpStatus: extra.httpStatus ?? (classification === "available" ? 200 : 503),
    code: extra.code ?? null,
    sanitizedReason: extra.sanitizedReason ?? (classification === "available" ? null : `${classification} verdict`),
    latencyMs: 12,
    probedAt,
  };
}

function ag(agentId, labels = {}, extra = {}) {
  return {
    id: agentId,
    provider: "antigravity/gemini-4-neon",
    status: "running",
    labels,
    ...extra,
  };
}

async function makeHarness(overrides = {}) {
  const policy = await loadPolicy();
  const serviceMod = await loadService();
  const clock = overrides.clock ?? createClock(T0);
  const dataDir = overrides.dataDir ?? tempDir();
  const paseoKit = overrides.paseoKit ?? makePaseo();
  const reader = overrides.reader ?? makeReader();
  // Rework #1 A3: default test hosts advertise clear-by-supplier; legacy fixtures override this.
  if (reader.handlers[CAP] === undefined) reader.handlers[CAP] = { clearBreakerBySupplier: true };
  const deliveries = [];
  const logs = [];
  const delivery = overrides.delivery === undefined
    ? {
        sendQueuedNotice: async (agentId, text) => {
          deliveries.push({ agentId, text });
          return overrides.deliveryResult !== false;
        },
      }
    : overrides.delivery;
  const targets = overrides.targets ?? [];
  const service = serviceMod.createDshPolicyService({
    paseo: paseoKit.api,
    getSettings: () => ({ targetHosts: targets }),
    getRole: () => overrides.role ?? "controller",
    hostFactsReader: reader,
    delivery,
    now: () => clock.now(),
    dataDir,
    authorityServerId: overrides.authorityServerId ?? "ctrl-home",
    autoStart: false,
    log: (line) => logs.push(line),
    ...(overrides.options ?? {}),
  });
  return {
    policy,
    serviceMod,
    clock,
    dataDir,
    paseoKit,
    reader,
    deliveries,
    logs,
    service,
    dispose() {
      service.dispose();
      if (!overrides.keepDir) rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate, label = "condition", rounds = 200) {
  for (let i = 0; i < rounds; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/* ================================================================================================ */
/* I1 · manual sessions + top-level controllers are never intercepted or listed as switchback      */
/* ================================================================================================ */

test("R200-I1 manual dsh-managed create and top-level controller are never blocked; only dispatched labels are gated", async () => {
  const h = await makeHarness();
  try {
    h.reader.on(FACT, facts([row("tokenplan", { activeFailure: failure("e1", "supplier_unavailable", T0 - 1000) })]));
    await h.service.refreshFacts();
    assert.equal(h.service.getView().suppliers.find((s) => s.canonicalSupplierId === "tokenplan").state, "cooldown");
    // Manual session: neither parent label nor requirement is present.
    assert.equal(h.service.getCreateBlockedMessage(DSH_PROVIDER, {}), null);
    assert.equal(h.service.getCreateBlockedMessage(DSH_PROVIDER, { "orchestrator.role": "controller", ag_reason: "explicit" }), null);
    assert.equal(h.service.getCreateBlockedMessage(DSH_PROVIDER, null), null);
    // Top-level controller (no dispatch label) on another provider is untouched.
    assert.equal(h.service.getCreateBlockedMessage("antigravity/gemini-4-neon", { "paseo.parent-agent-id": "", requirement: "" }), null);
    // Dispatched dsh-managed child is blocked while the supplier cools down.
    const blocked = h.service.getCreateBlockedMessage(DSH_PROVIDER, { "paseo.parent-agent-id": "root-1" });
    assert.ok(blocked && /tokenplan/.test(blocked) && /冷却/.test(blocked));
    assert.ok(h.service.getCreateBlockedMessage(DSH_PROVIDER, { requirement: "R200" }));
    // Other suppliers and non-DSH providers are unaffected.
    assert.equal(h.service.getCreateBlockedMessage('dsh-managed/["other","deepseek-v4.1-flash-1214"]', { requirement: "R200" }), null);
    assert.equal(h.service.getCreateBlockedMessage("claude/codex", { requirement: "R200" }), null);
  } finally {
    h.dispose();
  }
});

/* ================================================================================================ */
/* I2 · dispatched Antigravity tier static hard cap                                               */
/* ================================================================================================ */

test("R200-I2 dispatched AG xhigh/max are hard rejected at create.before; high/medium/omitted pass", async () => {
  const guard = await loadGuard();
  const hooks = new Map();
  const remove = guard.registerAgTierGuard({ addHook: (name, handler) => { hooks.set(name, handler); return () => hooks.delete(name); } });
  try {
    const create = hooks.get("agent.create.before");
    assert.equal(typeof create, "function", "guard must register its own agent.create.before hook");
    for (const tier of ["xhigh", "max", "x-high", "maximum", "XHIGH", "turbo", "future-ultra", "ultra"]) {
      await assert.rejects(
        () => create({ request: { config: { provider: "antigravity/gemini-4-neon", thinkingOptionId: tier }, labels: { "paseo.parent-agent-id": "root" }, metadata: {}, workspaceId: null } }),
        /R200-I2/,
      );
      // Rework #1 S8: raw metadata.requirement is NOT a CHO dispatch marker; it must not block here.
      // The create is returned with only the guard's own pending marker for the later open hook.
      const stamped = await create({ request: { config: { provider: "antigravity", thinkingOptionId: tier }, metadata: { requirement: "R200" }, workspaceId: null } });
      assert.equal(stamped.metadata[guard.AG_TIER_PENDING_METADATA_KEY], tier.trim().toLowerCase().replace(/\s+/g, ""));
    }
    for (const tier of ["high", "medium", "low", "minimal", "none", undefined, null]) {
      const result = await create({ request: { config: { provider: "antigravity/gemini-4-neon", thinkingOptionId: tier }, labels: { requirement: "R200" }, metadata: {}, workspaceId: null } });
      assert.equal(result, undefined, `${String(tier)} must pass`);
    }
    // Non-AG providers are never touched by the AG guard.
    assert.equal(await create({ request: { config: { provider: "claude/opus", thinkingOptionId: "max" }, labels: { requirement: "R200" }, metadata: {} } }), undefined);
  } finally {
    remove();
  }
});

test("R200-I2 real Paseo 0.22.4 shape: create.before lacks labels, open.before supplies them — layered fail-closed guard blocks the stamped dispatched create and lets manual through", async () => {
  const guard = await loadGuard();
  const hooks = new Map();
  const remove = guard.registerAgTierGuard({ addHook: (name, handler) => { hooks.set(name, handler); return () => hooks.delete(name); } });
  try {
    const create = hooks.get("agent.create.before");
    const open = hooks.get("agent.open.before");
    // create.before payload as Paseo 0.22.4 actually sends it: config/env/metadata/workspaceId only.
    const createRequest = { config: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "xhigh", cwd: "E:\\work" }, env: {}, metadata: {}, workspaceId: null };
    const returned = await create({ request: createRequest });
    assert.ok(returned && returned.metadata && returned.metadata[guard.AG_TIER_PENDING_METADATA_KEY] === "xhigh");
    assert.equal(returned.config.cwd, createRequest.config.cwd);
    // open.before for that same dispatched child (labels now visible) is hard rejected.
    await assert.rejects(
      () => open({ request: { agentId: "ag-1", provider: "antigravity/gemini-4-neon", labels: { "paseo.parent-agent-id": "root-1", requirement: "R200" }, metadata: returned.metadata, reason: "create" } }),
      /R200-I2/,
    );
    // Manual AG at xhigh carries the marker but no dispatch label → never blocked (I1).
    assert.equal(await open({ request: { agentId: "ag-manual", provider: "antigravity/gemini-4-neon", labels: {}, metadata: returned.metadata, reason: "create" } }), undefined);
    // A dispatched high AG was never stamped → open passes.
    const highReturned = await create({ request: { config: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "high", cwd: "E:\\work" }, env: {}, metadata: {}, workspaceId: null } });
    assert.equal(highReturned, undefined);
    assert.equal(await open({ request: { agentId: "ag-high", provider: "antigravity/gemini-4-neon", labels: { "paseo.parent-agent-id": "root-1" }, metadata: {}, reason: "create" } }), undefined);
    // Exempt AG is still subject to the static tier cap (I2 is unconditional for dispatched AG).
    const exemptDecision = guard.inspectAgTierOpenBefore({ agentId: "ag-ex", provider: "antigravity/gemini-4-neon", labels: { "paseo.parent-agent-id": "root", ag_reason: "explicit" }, metadata: returned.metadata });
    assert.equal(exemptDecision.block, true);
    assert.match(exemptDecision.message, /R200-I2/);
    // Fail-closed: internal inspection error rejects with the fixed internal-error message.
    const bad = await create({ request: { config: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "xhigh" }, metadata: "not-an-object" } }).catch((error) => error);
    assert.ok(bad instanceof Error && /fail-closed/.test(bad.message));
  } finally {
    remove();
  }
});

/* ================================================================================================ */
/* I3 · monotonic / replay-free / retry-safe / restart-safe                                       */
/* ================================================================================================ */

test("R200-I3 dsh built-in retry 429→200 (activeFailure null + recent lastSuccessAt) never cools down", async () => {
  const h = await makeHarness();
  try {
    h.reader.on(FACT, facts([row("tokenplan", { lastSuccessAt: T0 - 500 })]));
    await h.service.refreshFacts();
    const view = h.service.getView();
    assert.equal(view.revision, 0);
    assert.equal(view.suppliers.find((s) => s.canonicalSupplierId === "tokenplan").state, "available");
    assert.equal(view.suppliers.find((s) => s.canonicalSupplierId === "tokenplan").lastSuccessAt, T0 - 500);
    assert.equal(h.service.getCreateBlockedMessage(DSH_PROVIDER, { requirement: "R200" }), null);
    // A concrete transient 429 event that is followed by success is filtered by stage 1 (activeFailure null).
    h.clock.advance(1_000);
    h.reader.on(FACT, facts([row("tokenplan", { lastSuccessAt: T0 + 1_500, activeFailure: null })]));
    await h.service.refreshFacts();
    assert.equal(h.service.getView().revision, 0);
    assert.equal(h.service.getView().suppliers[0].state, "available");
  } finally {
    h.dispose();
  }
});

test("R200-I3 a failure only becomes active when occurredAt > lastSuccessAt (stage-1 contract) and old/replayed events never re-apply", async () => {
  const { reduceSupplierFactsObservation, createAvailableSupplierRecord } = await loadPolicy();
  const obs = (event, lastSuccessAt = null) => ({
    hostKey: "home",
    canonicalSupplierId: "tokenplan",
    supplierId: "tokenplan",
    lastSuccessAt,
    activeFailure: event,
  });
  const old = failure("evt-old", "supplier_unavailable", T0 - 10_000);
  let first = reduceSupplierFactsObservation(undefined, obs(old), T0);
  assert.equal(first.policyChanged, true);
  assert.equal(first.record.state, "cooldown");
  // Facts already filter it: activeFailure null never transitions even though a success arrived later.
  const none = reduceSupplierFactsObservation(first.record, obs(null, T0 + 100), T0 + 100);
  assert.equal(none.dirty, false);
  assert.equal(none.record.state, "cooldown");

  const h = await makeHarness();
  try {
    let event = failure("evt-1", "supplier_unavailable", T0 - 1_000);
    h.reader.on(FACT, facts([row("tokenplan", { activeFailure: event })]));
    await h.service.refreshFacts();
    const base = h.service.getView();
    assert.equal(base.revision, 1);
    assert.equal(base.suppliers[0].state, "cooldown");
    // Replay same eventId from the same host: no revision, same timestamps.
    await h.service.refreshFacts();
    assert.deepEqual(h.service.getView().suppliers[0], base.suppliers[0]);
    assert.equal(h.service.getView().revision, 1);
    // Restore via human, then replay an older/equal occurredAt event (even with a new id): never re-applies.
    h.clock.advance(2_000);
    event = null;
    h.reader.on(FACT, facts([row("tokenplan", { activeFailure: null })]));
    await h.service.refreshFacts();
    await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    const restored = h.service.getView();
    assert.equal(restored.revision, 2);
    assert.equal(restored.suppliers[0].state, "available");
    h.reader.on(FACT, facts([row("tokenplan", { activeFailure: failure("evt-replay-new-id", "supplier_unavailable", T0 - 1_000) })]));
    await h.service.refreshFacts();
    assert.equal(h.service.getView().revision, 2);
    assert.equal(h.service.getView().suppliers[0].state, "available");
    // A genuinely new failure after restoredAt applies.
    h.clock.advance(5_000);
    h.reader.on(FACT, facts([row("tokenplan", { activeFailure: failure("evt-2", "rate_limit_burst", h.clock.now()) })]));
    await h.service.refreshFacts();
    assert.equal(h.service.getView().revision, 3);
    assert.equal(h.service.getView().suppliers[0].state, "cooldown");
    // Monotonic watermark makes an older event id with a later arrival time inert.
    h.reader.on(FACT, facts([row("tokenplan", { activeFailure: failure("evt-older", "rate_limit_burst", h.clock.now() - 100) })]));
    await h.service.refreshFacts();
    assert.equal(h.service.getView().revision, 3);
    assert.equal(createAvailableSupplierRecord("x").state, "available");
  } finally {
    h.dispose();
  }
});

test("R200-I3 active cooldown never renews on further soft failures; hard quota verdict retires immediately", async () => {
  const h = await makeHarness();
  try {
    let event = failure("e1", "supplier_unavailable", T0 - 100, { httpStatus: 503 });
    h.reader.on(FACT, facts([row("tokenplan", { activeFailure: event })]));
    await h.service.refreshFacts();
    const first = h.service.getView().suppliers[0];
    assert.equal(first.state, "cooldown");
    assert.equal(first.startedAt, T0);
    assert.equal(first.until, T0 + COOLDOWN);
    assert.equal(first.nextProbeAt, T0 + COOLDOWN);
    assert.equal(h.service.getView().revision, 1);
    for (const offset of [1_000, 60_000, 299_999]) {
      h.clock.set(T0 + offset);
      event = failure(`soft-${offset}`, "rate_limit_burst", T0 + offset - 10);
      h.reader.on(FACT, facts([row("tokenplan", { activeFailure: event })]));
      await h.service.refreshFacts();
      const rec = h.service.getView().suppliers[0];
      assert.equal(rec.startedAt, T0, "startedAt must not move");
      assert.equal(rec.until, T0 + COOLDOWN, "until must not renew inside cooldown");
      assert.equal(rec.state, "cooldown");
      assert.equal(h.service.getView().revision, 1, "soft failures inside cooldown do not bump revision");
    }
    // Hard quota verdict while cooling escalates to retired (permanent until human restore).
    h.clock.set(T0 + 300_001);
    h.reader.on(FACT, facts([row("tokenplan", { activeFailure: failure("hard-1", "quota_exhausted", T0 + 300_000, { httpStatus: 402, code: "insufficient_quota" }) })]));
    await h.service.refreshFacts();
    const retired = h.service.getView().suppliers[0];
    assert.equal(retired.state, "retired");
    assert.equal(retired.retiredAt, T0 + 300_001);
    assert.equal(retired.until, null);
    assert.equal(h.service.getView().revision, 2);
    // Retired never leaves on its own even when further soft events arrive.
    h.clock.set(T0 + 300_002);
    h.reader.on(FACT, facts([row("tokenplan", { activeFailure: failure("soft-after-retire", "supplier_unavailable", T0 + 300_001) })]));
    await h.service.refreshFacts();
    assert.equal(h.service.getView().suppliers[0].state, "retired");
    assert.equal(h.service.getView().revision, 2);
    // Only explicit manual restore leaves retired.
    await h.service.handleAction({ action: "restore", supplier: "TokenPlan" });
    assert.equal(h.service.getView().suppliers[0].state, "available");
    assert.equal(h.service.getView().revision, 3);
  } finally {
    h.dispose();
  }
});

test("R200-I3 network/transport errors never become quota_exhausted (even if raw text mentions quota)", async () => {
  const h = await makeHarness();
  try {
    const cases = [
      failure("net-1", "supplier_unavailable", T0 - 1, { code: "ECONNRESET", sanitizedError: "socket hang up" }),
      failure("net-2", "supplier_unavailable", T0 - 1, { code: "ETIMEDOUT", sanitizedError: "request timeout" }),
      failure("net-3", "rate_limit_burst", T0 - 1, { httpStatus: 429, sanitizedError: "quota_exhausted mention in upstream body" }),
      failure("net-4", "supplier_unavailable", T0 - 1, { httpStatus: 503, sanitizedError: "insufficient_quota is only a phrase here" }),
    ];
    for (const [index, event] of cases.entries()) {
      const clock = createClock(T0 + index * (COOLDOWN + 10_000));
      const kit = makePaseo();
      const reader = makeReader({ [FACT]: facts([row("tokenplan", { activeFailure: event })]) });
      const dataDir = tempDir();
      const service = (await loadService()).createDshPolicyService({
        paseo: kit.api,
        getSettings: () => ({ targetHosts: [] }), getRole: () => "controller", hostFactsReader: reader,
        now: () => clock.now(), dataDir, authorityServerId: "ctrl-home", autoStart: false,
      });
      try {
        await service.refreshFacts();
        const supplier = service.getView().suppliers[0];
        assert.equal(supplier.state, "cooldown", `${event.eventId} must be soft cooldown`);
        assert.notEqual(supplier.state, "retired");
      } finally {
        service.dispose();
        rmSync(dataDir, { recursive: true, force: true });
      }
    }
    assert.equal(h.service.getView().revision, 0);
  } finally {
    h.dispose();
  }
});

test("R200-I3 cold-restart mirror is effective at the first millisecond; tuple ordering rejects stale/equal mirrors; authority reset uses a newer epoch and cannot deadlock", async () => {
  const serviceMod = await loadService();
  const policy = await loadPolicy();
  const dirA = tempDir();
  const dirW = tempDir();
  const clock = createClock(T0);
  const hA = await makeHarness({ dataDir: dirA, clock, keepDir: true, authorityServerId: "old-ctrl" });
  const reader = makeReader();
  let worker = null;
  try {
    hA.reader.on(FACT, facts([row("tokenplan", { activeFailure: failure("e1", "supplier_unavailable", T0 - 10) })]));
    await hA.service.refreshFacts();
    const doc1 = JSON.parse(readFileSync(join(dirA, "dsh-policy-authority.json"), "utf8"));
    assert.equal(doc1.revision, 1);
    assert.equal(doc1.suppliers.tokenplan.state, "cooldown");
    worker = serviceMod.createDshPolicyService({
      paseo: hA.paseoKit.api,
      getSettings: () => ({ targetHosts: [] }), getRole: () => "worker", hostFactsReader: reader,
      now: () => clock.now(), dataDir: dirW, autoStart: false,
    });
    assert.equal(worker.applySyncedPolicy(doc1).accepted, true);
    assert.equal(worker.getView().revision, 1);
    assert.equal(worker.getView().suppliers[0].state, "cooldown");
    assert.ok(worker.getCreateBlockedMessage(DSH_PROVIDER, { requirement: "R200" }));
    // Stale/equal tuple rejected, newer revision accepted.
    assert.equal(worker.applySyncedPolicy({ ...doc1, revision: 0 }).accepted, false);
    assert.equal(worker.applySyncedPolicy(doc1).accepted, false);
    assert.equal(worker.getView().revision, 1);
    assert.equal(worker.applySyncedPolicy({ ...doc1, revision: 2 }).accepted, true);
    assert.equal(worker.getView().revision, 2);
    worker.dispose();
    // Cold restart at the very first millisecond: new instance reads the mirror synchronously.
    worker = serviceMod.createDshPolicyService({
      paseo: hA.paseoKit.api,
      getSettings: () => ({ targetHosts: [] }), getRole: () => "worker", hostFactsReader: reader,
      now: () => T0 + 1, dataDir: dirW, autoStart: false,
    });
    const blockAtFirstMs = worker.getCreateBlockedMessage(DSH_PROVIDER, { requirement: "R200" }, T0 + 1);
    assert.ok(blockAtFirstMs && /冷却/.test(blockAtFirstMs));
    assert.equal(worker.getCreateBlockedMessage(DSH_PROVIDER, {}, T0 + 1), null, "manual still never blocked");
    // Offline natural expiry is honoured purely from until (now < until).
    assert.equal(worker.getCreateBlockedMessage(DSH_PROVIDER, { requirement: "R200" }, T0 + COOLDOWN), null);
    // Epoch is primary: a lower epoch with a huge revision never overwrites a newer authority.
    assert.equal(worker.applySyncedPolicy({ ...doc1, authorityEpoch: doc1.authorityEpoch - 1, revision: 999 }).accepted, false);
    assert.equal(worker.getView().authorityEpoch, doc1.authorityEpoch);

    // Simulate authority reset/reinstall: authority file lost; new epoch is derived from the later clock.
    rmSync(join(dirA, "dsh-policy-authority.json"), { force: true });
    hA.service.dispose();
    const clockNew = createClock(T0 + 10_000);
    const hNew = await makeHarness({ dataDir: dirA, clock: clockNew, keepDir: true, authorityServerId: "new-ctrl", reader: makeReader() });
    try {
      assert.ok(hNew.service.getView().authorityEpoch > doc1.authorityEpoch);
      hNew.reader.on(FACT, facts([row("tokenplan", { activeFailure: failure("e2", "supplier_unavailable", clockNew.now() - 1) })]));
      await hNew.service.refreshFacts();
      const docNew = JSON.parse(readFileSync(join(dirA, "dsh-policy-authority.json"), "utf8"));
      assert.equal(docNew.authorityEpoch > doc1.authorityEpoch, true);
      // Lower revision (1) than the stale mirror's old revision (2) is still accepted because epoch is newer.
      assert.equal(worker.applySyncedPolicy(docNew).accepted, true);
      assert.equal(worker.getView().authorityEpoch, docNew.authorityEpoch);
      assert.equal(worker.getView().revision, docNew.revision);
      assert.ok(worker.getCreateBlockedMessage(DSH_PROVIDER, { requirement: "R200" }, clockNew.now() + 1));
    } finally {
      hNew.service.dispose();
      rmSync(dirA, { recursive: true, force: true });
    }
    assert.equal(policy.shouldAcceptMirror(null, doc1), true);
  } finally {
    worker?.dispose();
    hA.service.dispose();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirW, { recursive: true, force: true });
  }
});

/* ================================================================================================ */
/* I4 · probe loop: only cooldown + running degraded AG, single-point, single-flight, hold         */
/* ================================================================================================ */

test("R200-I4 no running degraded AG: 5-minute cooldown expires naturally with zero probe calls", async () => {
  const h = await makeHarness();
  try {
    h.reader.on(FACT, facts([row("tokenplan", { activeFailure: failure("e1", "supplier_unavailable", T0 - 10) })]));
    h.reader.on(PROBE, () => { throw new Error("probe must not be called"); });
    await h.service.refreshFacts();
    assert.equal(h.service.getView().suppliers[0].state, "cooldown");
    h.clock.set(T0 + COOLDOWN - 1);
    await h.service.tick();
    assert.equal(h.service.getView().suppliers[0].state, "cooldown");
    assert.equal(h.reader.count(PROBE), 0);
    h.clock.set(T0 + COOLDOWN);
    await h.service.tick();
    const supplier = h.service.getView().suppliers[0];
    assert.equal(supplier.state, "available");
    assert.equal(supplier.probing, false);
    assert.equal(h.service.getCreateBlockedMessage(DSH_PROVIDER, { requirement: "R200" }), null);
    assert.equal(h.reader.count(PROBE), 0, "zero probe consumption without degraded AG");
    // Rework #1 M1: natural expiry is an explicit durable transition, revision bumps and persists.
    assert.equal(h.service.getView().revision, 2, "natural expiry explicitly materializes available and bumps revision");
  } finally {
    h.dispose();
  }
});

test("R200-I4 degraded AG exists at expiry: hold is broadcast, exactly one probe is sent to one online host, probing keeps blocking, available → onDshAvailable wakes owner with the full running list", async () => {
  const h = await makeHarness();
  try {
    h.reader.on(FACT, facts([row("tokenplan", { activeFailure: failure("e1", "supplier_unavailable", T0 - 10) })]));
    await h.service.refreshFacts();
    assert.equal(h.service.getView().suppliers[0].state, "cooldown");
    // The AG session is created only AFTER the failure (even milliseconds before the boundary): still 100% hit.
    h.paseoKit.setLocal([
      ag("ag-a", { "paseo.parent-agent-id": "root-1", requirement: "R200" }),
      ag("ag-b", { "paseo.parent-agent-id": "root-1", requirement: "R201" }),
      ag("ag-other", { "paseo.parent-agent-id": "root-2", requirement: "R202" }),
    ]);
    let releaseProbe;
    h.reader.on(PROBE, () => new Promise((resolve) => { releaseProbe = resolve; }));
    h.reader.on(CLEAR, { ok: true });
    h.clock.set(T0 + COOLDOWN);
    const tickPromise = h.service.tick();
    await waitFor(() => h.reader.count(PROBE) === 1, "probe rpc start");
    const probeCall = h.reader.calls.find((call) => call.method === PROBE);
    assert.equal(probeCall.serverId, "home");
    assert.equal(probeCall.pluginId, "dsh-orchestrator");
    assert.equal(probeCall.input.supplierId, "tokenplan");
    assert.ok(probeCall.input.timeoutMs >= 1000 && probeCall.input.timeoutMs <= 15000);
    const during = h.service.getView().suppliers[0];
    assert.equal(during.state, "cooldown");
    assert.equal(during.probing, true);
    assert.equal(during.holding, true);
    assert.ok(h.service.getCreateBlockedMessage(DSH_PROVIDER, { requirement: "R200" }), "blocked throughout probing until explicit available");
    releaseProbe(probeResult("available", h.clock.now()));
    await tickPromise;
    const after = h.service.getView();
    assert.equal(after.suppliers[0].state, "available");
    assert.equal(after.suppliers[0].probing, false);
    assert.equal(after.suppliers[0].lastProbeClassification, "available");
    assert.equal(after.facts.hosts[0].status, "ok");
    assert.equal(h.reader.count(PROBE), 1);
    assert.ok(h.reader.calls.some((call) => call.method === CLEAR && call.serverId === "home" && call.pluginId === "dsh-orchestrator"));
    assert.equal(h.deliveries.length, 2, "one queued wake per owning controller");
    const forRoot1 = h.deliveries.find((item) => item.agentId === "root-1");
    const forRoot2 = h.deliveries.find((item) => item.agentId === "root-2");
    assert.ok(forRoot1 && forRoot2);
    for (const item of h.deliveries) {
      assert.match(item.text, /全量运行中清单（3 个）/);
      assert.match(item.text, /ag-a/);
      assert.match(item.text, /ag-b/);
      assert.match(item.text, /ag-other/);
      assert.match(item.text, /tokenplan/);
    }
    assert.equal(after.lastRecovery.source, "probe");
    assert.equal(after.lastRecovery.woken, 3);
    assert.equal(after.pendingReminders, 1);
    assert.equal(h.service.getCreateBlockedMessage(DSH_PROVIDER, { requirement: "R200" }), null);
  } finally {
    h.dispose();
  }
});

test("R200-I4 probe classifications: 400/probe_protocol_error/config_error/non_quota never retire; quota_exhausted retires; inconclusive keeps hold and schedules next 5-minute probe", async () => {
  const serviceMod = await loadService();
  for (const classification of ["non_quota", "config_error", "probe_protocol_error"]) {
    const clock = createClock(T0);
    const kit = makePaseo({ localAgents: [ag("ag-a", { "paseo.parent-agent-id": "root-1", requirement: "R200" })] });
    const reader = makeReader({
      [FACT]: facts([row("tokenplan", { activeFailure: failure("e1", "supplier_unavailable", T0 - 1) })]),
      [PROBE]: () => probeResult(classification, clock.now(), { httpStatus: classification === "probe_protocol_error" ? 400 : 503 }),
      [CLEAR]: {},
    });
    const h = await makeHarness({ clock, paseoKit: kit, reader });
    try {
      await h.service.refreshFacts();
      h.clock.set(T0 + COOLDOWN);
      await h.service.tick();
      const supplier = h.service.getView().suppliers[0];
      assert.equal(supplier.state, "cooldown", `${classification} must not recover`);
      assert.equal(supplier.probing, false);
      // A2: after an inconclusive scheduled probe the cooldown is re-armed for a bounded interval;
      // the in-flight probing lease is released rather than persisting an unbounded hold.
      assert.equal(supplier.holding, false);
      assert.equal(supplier.holdUntil, null);
      assert.equal(supplier.until, h.clock.now() + PROBE_INTERVAL);
      assert.equal(supplier.nextProbeAt, h.clock.now() + PROBE_INTERVAL);
      assert.equal(supplier.lastProbeClassification, classification);
      assert.ok(h.service.getCreateBlockedMessage(DSH_PROVIDER, { requirement: "R200" }), `${classification} keeps blocking`);
      assert.equal(h.deliveries.length, 0);
      assert.equal(h.reader.count(PROBE), 1);
      // Before nextProbeAt: no new probe. At nextProbeAt: exactly one more.
      h.clock.set(h.clock.now() + PROBE_INTERVAL - 1);
      await h.service.tick();
      assert.equal(h.reader.count(PROBE), 1);
      h.clock.set(h.clock.now() + 1);
      await h.service.tick();
      assert.equal(h.reader.count(PROBE), 2);
    } finally {
      h.dispose();
    }
  }
  // Quota exhaustion confirmed by probe → retired (permanent), no wake.
  {
    const clock = createClock(T0);
    const kit = makePaseo({ localAgents: [ag("ag-a", { "paseo.parent-agent-id": "root-1" })] });
    const reader = makeReader({
      [FACT]: facts([row("tokenplan", { activeFailure: failure("e1", "supplier_unavailable", T0 - 1) })]),
      [PROBE]: () => probeResult("quota_exhausted", clock.now(), { httpStatus: 402, code: "insufficient_quota" }),
      [CLEAR]: {},
    });
    const h = await makeHarness({ clock, paseoKit: kit, reader });
    try {
      await h.service.refreshFacts();
      h.clock.set(T0 + COOLDOWN);
      await h.service.tick();
      const supplier = h.service.getView().suppliers[0];
      assert.equal(supplier.state, "retired");
      assert.equal(supplier.probing, false);
      assert.equal(supplier.lastProbeClassification, "quota_exhausted");
      assert.equal(h.deliveries.length, 0);
      // A late available result can never revive retired without manual restore.
      assert.equal(serviceMod.DSH_POLICY_AUTHORITY_FILE, "dsh-policy-authority.json");
    } finally {
      h.dispose();
    }
  }
});

test("R200-I4 probe transport failure holds the block without retiring; manual probe is single-flight and throttled to 10s per supplier", async () => {
  const h = await makeHarness();
  try {
    h.reader.on(FACT, facts([row("tokenplan", { activeFailure: failure("e1", "supplier_unavailable", T0 - 1) })]));
    await h.service.refreshFacts();
    // Manual probe inside the original window returns inconclusive non_quota → original window not renewed.
    h.reader.on(PROBE, () => probeResult("non_quota", h.clock.now()));
    await h.service.handleAction({ action: "probe", supplier: "tokenplan" });
    assert.equal(h.reader.count(PROBE), 1);
    let supplier = h.service.getView().suppliers[0];
    assert.equal(supplier.state, "cooldown");
    assert.equal(supplier.until, T0 + COOLDOWN, "early manual probe must not extend natural cooldown");
    assert.equal(supplier.holding, false);
    // Throttled within 10 seconds.
    h.clock.advance(9_999);
    await h.service.handleAction({ action: "probe", supplier: "tokenplan" });
    assert.equal(h.reader.count(PROBE), 1);
    h.clock.advance(1);
    h.reader.on(PROBE, () => { throw new Error("transport exploded"); });
    await h.service.handleAction({ action: "probe", supplier: "tokenplan" });
    assert.equal(h.reader.count(PROBE), 2);
    supplier = h.service.getView().suppliers[0];
    assert.equal(supplier.state, "cooldown", "transport failure never retires");
    // After original expiry a transport failure at scheduled probe keeps hold and retries in 5min.
    h.reader.on(PROBE, () => probeResult("available", h.clock.now()));
    h.paseoKit.setLocal([ag("ag-a", { "paseo.parent-agent-id": "root-1" })]);
    h.clock.set(T0 + COOLDOWN);
    h.reader.on(PROBE, () => { throw new Error("network down"); });
    await h.service.tick();
    supplier = h.service.getView().suppliers[0];
    assert.equal(supplier.state, "cooldown");
    assert.equal(supplier.holding, false);
    assert.equal(supplier.holdUntil, null);
    assert.equal(supplier.probing, false);
    assert.ok(supplier.nextProbeAt >= h.clock.now() + PROBE_INTERVAL - 5_000);
    assert.equal(h.deliveries.length, 0);
  } finally {
    h.dispose();
  }
});

/* ================================================================================================ */
/* I5 · unified recovery exit, exemption labels, queued wake, one 90s reminder                      */
/* ================================================================================================ */

test("R200-I5 real-time scanner includes only running dispatched AG without explicit/escalation exemption; manual and top-level sessions are never listed", async () => {
  const kit = makePaseo({
    localAgents: [
      ag("ag-ok", { "paseo.parent-agent-id": "root-1", requirement: "R200" }),
      ag("ag-explicit", { "paseo.parent-agent-id": "root-1", ag_reason: "explicit" }),
      ag("ag-escalation", { "paseo.parent-agent-id": "root-1", requirement: "R200", ag_reason: "escalation" }),
      ag("ag-requirement-only", { requirement: "R201" }),
      ag("ag-idle", { "paseo.parent-agent-id": "root-1" }, { status: "idle" }),
      ag("ag-initializing", { "paseo.parent-agent-id": "root-1" }, { status: "initializing" }),
      ag("manual-ag", {}),
      ag("top-controller", { "orchestrator.role": "controller" }),
      { id: "dsh-child", provider: "dsh-managed", status: "running", labels: { "paseo.parent-agent-id": "root-1" } },
    ],
    hosts: [{ serverId: "worker-1", label: "公司-pc" }],
    remoteAgents: {
      "worker-1": [
        ag("remote-ok", { "paseo.parent-agent-id": "root-3", requirement: "R202" }),
        ag("remote-escalation", { "paseo.parent-agent-id": "root-3", ag_reason: "escalation" }),
        ag("remote-manual", {}),
      ],
    },
  });
  const h = await makeHarness({ paseoKit: kit, targets: [{ label: "公司-pc", serverId: "worker-1", os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" }] });
  try {
    const inventory = await h.service.refreshAgInventory();
    assert.equal(inventory.ok, true);
    assert.deepEqual(inventory.sessions.map((s) => s.agentId), ["ag-ok", "ag-requirement-only", "remote-ok"]);
    assert.deepEqual(inventory.sessions.map((s) => s.ownerAgentId), ["root-1", null, "root-3"]);
    assert.equal(h.service.getView().degradedAgCount, 3);
    assert.equal(kit.state.disposed.includes("worker-1"), true, "remote client disposed exactly once");
  } finally {
    h.dispose();
  }
});

test("R200-I5 manual restore of a retired supplier goes through the single exit: mirror broadcast, clearBreaker, queued wake, and exempt/manual sessions are never woken", async () => {
  const kit = makePaseo({
    localAgents: [
      ag("ag-keep", { "paseo.parent-agent-id": "root-1", requirement: "R200" }),
      ag("ag-explicit", { "paseo.parent-agent-id": "root-1", ag_reason: "explicit" }),
      ag("ag-escalation", { "paseo.parent-agent-id": "root-1", ag_reason: "escalation" }),
      ag("manual-one", {}),
    ],
    hosts: [{ serverId: "worker-1", label: "公司-pc" }],
    remoteAgents: { "worker-1": [] },
  });
  const reader = makeReader({
    [FACT]: facts([row("tokenplan", { activeFailure: failure("q1", "quota_exhausted", T0 - 1, { httpStatus: 402, code: "insufficient_quota" }) })]),
    [CLEAR]: {},
    [SYNC]: { accepted: true, revision: 99 },
  });
  const h = await makeHarness({
    paseoKit: kit,
    reader,
    targets: [{ label: "公司-pc", serverId: "worker-1", os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" }],
  });
  try {
    await h.service.refreshFacts();
    assert.equal(h.service.getView().suppliers[0].state, "retired");
    assert.ok(h.service.getCreateBlockedMessage(DSH_PROVIDER, { requirement: "R200" }));
    h.clock.advance(1_000);
    const view = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(view.suppliers[0].state, "available");
    assert.equal(view.revision, 2);
    assert.equal(view.lastRecovery.source, "manual");
    assert.equal(h.deliveries.length, 1);
    assert.equal(h.deliveries[0].agentId, "root-1");
    assert.match(h.deliveries[0].text, /ag-keep/);
    assert.doesNotMatch(h.deliveries[0].text, /ag-explicit|ag-escalation|manual-one/);
    // A3: both online hosts reported this supplier in the shared facts fixture, so both are eligible.
    const cleared = reader.calls.filter((call) => call.method === CLEAR).map((call) => call.serverId).sort();
    assert.deepEqual(cleared, ["home", "worker-1"]);
    assert.deepEqual(reader.calls.filter((call) => call.method === CLEAR).map((call) => call.input), [{ supplierId: "tokenplan" }, { supplierId: "tokenplan" }]);
    // Mirror broadcast is the raw policy document with the new revision.
    const syncCall = reader.calls.filter((call) => call.method === SYNC).at(-1);
    assert.ok(syncCall && syncCall.serverId === "worker-1");
    assert.equal(syncCall.input.revision, 2);
    assert.equal(syncCall.input.suppliers.tokenplan.state, "available");
    // Idempotent second click: no extra wake / revision.
    const again = await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    assert.equal(again.revision, 2);
    assert.equal(h.deliveries.length, 1);
  } finally {
    h.dispose();
  }
});

test("R200-I5 recovery sends at most ONE make-up reminder after 90s, only to still-running sessions of the same batch", async () => {
  const kit = makePaseo({
    localAgents: [
      ag("ag-a", { "paseo.parent-agent-id": "root-1", requirement: "R200" }),
      ag("ag-b", { "paseo.parent-agent-id": "root-2", requirement: "R201" }),
    ],
  });
  const reader = makeReader({
    [FACT]: facts([row("tokenplan", { activeFailure: failure("e1", "supplier_unavailable", T0 - 1) })]),
    [PROBE]: () => probeResult("available", T0 + COOLDOWN),
    [CLEAR]: {},
  });
  const h = await makeHarness({ paseoKit: kit, reader });
  try {
    await h.service.refreshFacts();
    h.clock.set(T0 + COOLDOWN);
    await h.service.tick();
    assert.equal(h.deliveries.length, 2, "immediate wake per owner");
    const recoveredAt = h.clock.now();
    // ag-b finishes before the reminder check; only ag-a (same batch) remains running.
    kit.setLocal([ag("ag-a", { "paseo.parent-agent-id": "root-1", requirement: "R200" }), ag("new-after-recovery", { "paseo.parent-agent-id": "root-9" })]);
    h.clock.set(recoveredAt + REMINDER - 1);
    await h.service.tick();
    assert.equal(h.deliveries.length, 2, "no reminder before 90s");
    h.clock.set(recoveredAt + REMINDER);
    await h.service.tick();
    assert.equal(h.deliveries.length, 3, "exactly one reminder 90s after recovery");
    assert.equal(h.deliveries[2].agentId, "root-1");
    assert.match(h.deliveries[2].text, /恢复提醒/);
    assert.match(h.deliveries[2].text, /ag-a/);
    assert.doesNotMatch(h.deliveries[2].text, /ag-b|new-after-recovery/);
    // Much later and still running: never a second make-up reminder.
    for (const offset of [60_000, 180_000, 600_000]) {
      h.clock.set(recoveredAt + REMINDER + offset);
      await h.service.tick();
    }
    assert.equal(h.deliveries.length, 3);
    assert.equal(h.service.getView().pendingReminders, 0);
  } finally {
    h.dispose();
  }
});

test("R200-I5 reminder is skipped entirely when the whole batch already finished, and manual restore without degraded AG wakes nobody", async () => {
  const kit = makePaseo({ localAgents: [ag("ag-a", { "paseo.parent-agent-id": "root-1" })] });
  const reader = makeReader({
    [FACT]: facts([row("tokenplan", { activeFailure: failure("e1", "supplier_unavailable", T0 - 1) })]),
    [PROBE]: () => probeResult("available", T0 + COOLDOWN),
    [CLEAR]: {},
  });
  const h = await makeHarness({ paseoKit: kit, reader });
  try {
    await h.service.refreshFacts();
    h.clock.set(T0 + COOLDOWN);
    await h.service.tick();
    assert.equal(h.deliveries.length, 1);
    kit.setLocal([]);
    h.clock.set(T0 + COOLDOWN + REMINDER);
    await h.service.tick();
    assert.equal(h.deliveries.length, 1, "finished batch gets no make-up reminder");
    assert.equal(h.service.getView().pendingReminders, 0);
    // Manual restore of a fresh failure while no AG runs: no wake, no reminder.
    h.clock.advance(1_000);
    reader.on(FACT, facts([row("qwen", { activeFailure: failure("e2", "supplier_unavailable", h.clock.now() - 5) })]));
    await h.service.refreshFacts();
    const view = await h.service.handleAction({ action: "restore", supplier: "qwen" });
    assert.equal(view.suppliers.find((s) => s.canonicalSupplierId === "qwen").state, "available");
    assert.equal(h.deliveries.length, 1);
  } finally {
    h.dispose();
  }
});

test("R200-I5 notification-delivery sendQueuedNotice uses activeTurnBehavior:\"queue\" (never interrupt/steer)", async () => {
  const { createNotificationDelivery } = await loadDelivery();
  const sent = [];
  const paseo = {
    agents: {
      ref: (agentId) => ({
        send: async (text, options) => { sent.push({ agentId, text, options }); },
      }),
    },
  };
  const delivery = createNotificationDelivery({
    addHook: () => () => {},
    getSettings: () => ({
      notificationDeliveryEnabled: true, notificationForceWaitSeconds: 120,
    }),
  });
  try {
    assert.equal(await delivery.sendQueuedNotice("root-1", "[DSH 恢复可用] tokenplan", paseo), true);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].options, { activeTurnBehavior: "queue" });
    assert.equal(sent[0].agentId, "root-1");
    // Empty target/body are refused without touching the host.
    assert.equal(await delivery.sendQueuedNotice("", "x", paseo), false);
    assert.equal(await delivery.sendQueuedNotice("root-1", "  ", paseo), false);
    assert.equal(sent.length, 1);
  } finally {
    delivery.dispose();
  }
});

test("R200 prompt: Antigravity dispatch guidance forbids xhigh/max, documents cooldown/retirement/switchback and never resurrects the removed manual dshSupplierEvent input", async () => {
  const { ORCHESTRATOR_CORE_RULES, DSH_SCHEDULING_THINKING_TIERS } = await import("../shared/prompt.ts");
  const section3 = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  const section4 = ORCHESTRATOR_CORE_RULES.split("# 四、")[1].split("# 五、")[0];
  assert.ok(section3.includes("推理档位最高只允许 `high`"));
  assert.ok(section3.includes("严禁写 `xhigh`/`max` 或更高档位"));
  assert.ok(section3.includes("根因未明的疑难排障/并发状态机/架构决策/高风险评审在临时 Antigravity 会话中也只用 `high`"));
  assert.ok(!section3.includes("高风险评审用 `xhigh`"), "old xhigh recommendation must be gone");
  assert.ok(section4.includes("DSH 供应商冷却、停用与自动回切（R200）"));
  assert.ok(section4.includes("约 5 分钟后自然到期恢复"));
  assert.ok(section4.includes("确认正常才恢复并通知切回"));
  assert.ok(section4.includes("只能由用户在设置页充值或续期后点「恢复可用」"));
  assert.ok(section4.includes("`[DSH 恢复可用]`") && section4.includes("`[DSH 恢复提醒]`"));
  assert.ok(section4.includes("带 `labels.ag_reason=explicit` 或 `escalation` 的 Antigravity 会话永不自动回切"));
  assert.ok(!ORCHESTRATOR_CORE_RULES.includes("dshSupplierEvent"), "manual event input was removed; prompt must not mention it");
  // Shared cross-repo tier wording stays verbatim for DSH.
  assert.ok(ORCHESTRATOR_CORE_RULES.includes(DSH_SCHEDULING_THINKING_TIERS));
});

/* ================================================================================================ */
/* I6 · zero-break compatibility, frozen files, old-node graceful degradation                       */
/* ================================================================================================ */

test("R200-I6 list_host_load input schema is exactly the v0.12.6 frozen key set (no dshSupplierEvent)", async () => {
  const { createListHostLoadTool } = await loadTool();
  const tool = createListHostLoadTool({ service: {}, scheduler: undefined });
  assert.deepEqual(Object.keys(tool.input?.shape ?? tool.inputSchema?.shape ?? {}).sort(), [
    "claim", "clearWaitKey", "hostPolicy", "intent", "requireLocal", "requireZeroDsh", "taskWeight", "waitKey", "waitLabel", "weight",
  ]);
  assert.equal("dshSupplierEvent" in (tool.input?.shape ?? {}), false);
});

test("R200-I6 I6 frozen files keep their audited SHA-256 locks (R202 re-pins host-load + doorbell-scheduler)", async () => {
  const expected = {
    // R226 (Wave 2B): getHostResourcesRpc explicitly declares permissions:["daemon.manage"]
    // (same default Owner-only boundary as before, no widening); fields/snapshot behavior unchanged.
    "shared/host-resources.ts": "024f769ecf968b3ad9fc599fbd8add5ab80f59434115f3a40b150832caacbeed",
    "server/host-resources.ts": "a1d6e882587e26745f403f06ed2018775d33a97cb325f64d2b10194e11138b95",
    // R202: default raw-scan TTL 2.5s -> 4s for read-only orchestrator views; capacity/reservations
    // are still derived fresh on every call (no derived-snapshot caching). Rework #1 adds the
    // invalidate()/epoch commit guard for cache+lastRaw+observationMemory and fresh:true bypasses
    // any existing non-fresh in-flight scan.
    // R250: measureRemote/measureSelf now run the agents list and physical facts RPC concurrently
    // inside one per-host budget; default budgets raised to 4500ms per host / 9000ms overall.
    // R250-R2 M-4: factsBackoff.recordSuccess is triggered as soon as the facts branch yields a
    // valid snapshot even if agents fails, pure agents failures never record facts failures, and
    // pre-facts connect/timeout failures arm the facts backoff. Frozen R200/R202/R188 semantics
    // (single authority, caching, backoff ladder, exactly-once release) unchanged.
    "server/host-load.ts": "401f4b5f7d21c4a8da809e1f103cc5e19048c596c6dcbb33ab201e5ec10b937e",
    // R226 (Wave 2B): both management RPC contracts explicitly declare permissions:["daemon.manage"]
    // (same default Owner-only boundary as before, no widening).
    "shared/scheduler.ts": "91d1cb276412c9add6237d64981911e65113f5eec365cc308cc3063fe6ea48c4",
    // R202: read-only buildView single-flight + non-fresh HostLoadService caching, fresh control
    // path, live doorbell/pause assembly, mutation invalidation (frozen R200 semantics unchanged).
    // R217 (Wave 2A, D-A2/D-A4/S-A1): single service-identity PaseoApi resolver (0.23.0
    // server.paseo / 0.22.4 lazy legacy fallback, no RPC-scoped background handle) + transient
    // delivery failure log throttle with reset; frozen R200/R202 semantics unchanged.
    // R226 (Wave 2B): 0.22.4 fallback and caller-API capture seams are removed; the scheduler takes
    // the fixed server.paseo identity at construction. Frozen R200/R202 delivery semantics unchanged.
    "server/doorbell-scheduler.ts": "2ad98d9d3ca8c7e4d38d4b7a5d3cb322ef628989a22de8b8fd9298552f4e0f37",
  };
  // R200 originally pinned all five to v0.12.6; R202 re-pinned the two scheduler/view files.
  // R226 re-pins only shared/host-resources.ts and shared/scheduler.ts for explicit daemon.manage
  // and server/doorbell-scheduler.ts for strict 0.23.0 service identity cleanup. R250 re-pins
  // server/host-load.ts for parallel agents+facts measurement and the 4.5s/9s budgets; the other
  // four files keep their previous locks. R250-R2 re-pins only server/host-load.ts again for M-4.
  for (const [file, hash] of Object.entries(expected)) {
    const actual = createHash("sha256").update(readFileSync(new URL(`../${file}`, import.meta.url))).digest("hex");
    if (hash.startsWith("__HASH_")) {
      assert.ok(actual.length === 64, `${file} readable`);
    } else {
      assert.equal(actual, hash, `${file} must be byte-identical to v0.12.6`);
    }
  }
});

test("R200-I6 cage controller without local dsh-orchestrator degrades gracefully: remote facts still work, no throw, log throttled, old nodes ignored", async () => {
  const kit = makePaseo({
    selfId: "cage",
    hosts: [{ serverId: "home", label: "家-pc" }, { serverId: "old-node", label: "旧节点" }, { serverId: "offline", label: "离线机", status: "offline", enabled: false }],
  });
  const reader = makeReader({
    ["cage|" + FACT]: () => { throw new Error("plugin dsh-orchestrator is not installed"); },
    ["home|" + FACT]: facts([row("tokenplan", { lastSuccessAt: T0 - 100 })]),
    ["old-node|" + FACT]: () => { throw new Error("unknown method get-supplier-failure-facts"); },
  });
  const h = await makeHarness({
    paseoKit: kit,
    reader,
    authorityServerId: "cage",
    targets: [
      { label: "家-pc", serverId: "home", os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" },
      { label: "旧节点", serverId: "old-node", os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" },
      { label: "离线机", serverId: "offline", os: "linux", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" },
    ],
  });
  try {
    await assert.doesNotReject(() => h.service.refreshFacts());
    await assert.doesNotReject(() => h.service.refreshFacts());
    const view = h.service.getView();
    assert.equal(view.role, "controller");
    assert.equal(view.authorityServerId, "cage");
    assert.equal(view.suppliers.find((s) => s.canonicalSupplierId === "tokenplan").state, "available");
    const byHost = Object.fromEntries(view.facts.hosts.map((host) => [host.serverId, host.status]));
    assert.deepEqual(byHost, { cage: "unavailable", home: "ok", "old-node": "unavailable" });
    const everByHost = Object.fromEntries(view.facts.hosts.map((host) => [host.serverId, host.everReported]));
    assert.deepEqual(everByHost, { cage: false, home: true, "old-node": false });
    const policy = await loadPolicy();
    const summary = policy.summarizeDshFactsHosts(view.facts.hosts);
    assert.deepEqual({ reported: summary.reportedCount, healthy: summary.healthyCount, abnormal: summary.abnormalHosts.map((h) => h.serverId) }, { reported: 1, healthy: 1, abnormal: [] });
    assert.equal(reader.calls.some((call) => call.serverId === "offline"), false, "offline targets are not dialled");
    assert.equal(h.logs.length, 0, "hosts that never had dsh-orchestrator are normal and never produce warning logs");
    // Broadcast to old-node without sync RPC is swallowed; the online capable worker still receives.
    reader.on(SYNC, (ctx) => {
      if (ctx.serverId === "old-node") throw new Error("unknown rpc sync-dsh-policy");
      return { accepted: true, revision: 1 };
    });
    reader.on("home|" + PROBE, () => probeResult("available", h.clock.now()));
    reader.on(CLEAR, () => { throw new Error("clear-breaker unsupported on old node"); });
    reader.on(CAP, () => { throw new Error("get-capabilities unsupported on old node"); });
    kit.setLocal([ag("ag-a", { "paseo.parent-agent-id": "root-1" })]);
    reader.on("home|" + FACT, facts([row("tokenplan", { activeFailure: failure("e1", "supplier_unavailable", h.clock.now() - 1) })]));
    await h.service.refreshFacts();
    h.clock.set(h.clock.now() + COOLDOWN);
    await assert.doesNotReject(() => h.service.tick());
    // The supplier was only reported by home, so exactly home receives the probe.
    const probes = reader.calls.filter((call) => call.method === PROBE);
    // A3: the legacy host that reported the supplier is logged once as requiring manual breaker clearing;
    // never-installed hosts still produce no logs and receive neither capability nor clear requests.
    assert.equal(h.logs.filter((line) => /requires manual clearing/.test(line)).length, 1, "only the legacy supplier-reporting host needs manual breaker clearing");
    assert.ok(h.service.getView().manualClearHosts.some((host) => host.serverId === "home" && host.suppliers.includes("tokenplan")));
    assert.equal(probes.length, 1);
    assert.equal(probes[0].serverId, "home");
    assert.equal(h.service.getView().suppliers[0].state, "available");
    const syncs = reader.calls.filter((call) => call.method === SYNC).map((call) => call.serverId);
    assert.ok(syncs.includes("home") && syncs.includes("old-node"));
  } finally {
    h.dispose();
  }
});

test("R200-I6 facts health: cage without dsh-orchestrator + three healthy Windows hosts is neutral; only a previously-reporting host failing becomes abnormal", async () => {
  const policy = await loadPolicy();
  const kit = makePaseo({
    selfId: "cage",
    hosts: [
      { serverId: "win1", label: "家-pc" },
      { serverId: "win2", label: "公司-pc" },
      { serverId: "win3", label: "测试-pc" },
    ],
  });
  let win2Up = true;
  const winFacts = facts([row("tokenplan", { lastSuccessAt: T0 - 100 })]);
  const reader = makeReader({
    ["cage|" + FACT]: () => { throw new Error("plugin dsh-orchestrator is not installed"); },
    ["win1|" + FACT]: winFacts,
    ["win2|" + FACT]: () => { if (!win2Up) throw new Error("plugin process unreachable"); return winFacts; },
    ["win3|" + FACT]: winFacts,
  });
  const h = await makeHarness({
    paseoKit: kit,
    reader,
    authorityServerId: "cage",
    targets: [
      { label: "家-pc", serverId: "win1", os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" },
      { label: "公司-pc", serverId: "win2", os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" },
      { label: "测试-pc", serverId: "win3", os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" },
    ],
  });
  try {
    await h.service.refreshFacts();
    const healthyView = h.service.getView();
    const healthy = policy.summarizeDshFactsHosts(healthyView.facts.hosts);
    // cage never had dsh-orchestrator → excluded from denominator and not abnormal.
    assert.equal(healthyView.facts.hosts.find((host) => host.serverId === "cage").everReported, false);
    assert.deepEqual({ reported: healthy.reportedCount, healthy: healthy.healthyCount, abnormal: healthy.abnormalHosts.map((host) => host.serverId) }, { reported: 3, healthy: 3, abnormal: [] });
    assert.equal(h.logs.length, 0);
    // One of the three hosts DID report before; its RPC now fails → warning state.
    h.clock.advance(1_000);
    win2Up = false;
    await h.service.refreshFacts();
    const degradedView = h.service.getView();
    const degraded = policy.summarizeDshFactsHosts(degradedView.facts.hosts);
    assert.deepEqual({ reported: degraded.reportedCount, healthy: degraded.healthyCount, abnormal: degraded.abnormalHosts.map((host) => host.serverId) }, { reported: 3, healthy: 2, abnormal: ["win2"] });
    const win2 = degradedView.facts.hosts.find((host) => host.serverId === "win2");
    assert.equal(win2.status, "unavailable");
    assert.equal(win2.everReported, true);
    assert.ok(typeof win2.lastOkAt === "number");
    assert.equal(degradedView.facts.hosts.find((host) => host.serverId === "cage").everReported, false);
    assert.equal(h.logs.length, 1, "only the previously-reporting failing host emits one diagnostic line");
    // Once it recovers it is healthy again and never double-counted.
    h.clock.advance(1_000);
    win2Up = true;
    await h.service.refreshFacts();
    const recovered = policy.summarizeDshFactsHosts(h.service.getView().facts.hosts);
    assert.deepEqual({ reported: recovered.reportedCount, healthy: recovered.healthyCount, abnormal: recovered.abnormalHosts.length }, { reported: 3, healthy: 3, abnormal: 0 });
  } finally {
    h.dispose();
  }
});

test("R200-I6 three RPC names are the only new control-plane RPCs and strict schemas reject unknown input", async () => {
  const policy = await loadPolicy();
  assert.equal(policy.getDshPolicyViewRpc.name, "cross-host-orchestrator.get-dsh-policy-view");
  assert.equal(policy.syncDshPolicyRpc.name, "cross-host-orchestrator.sync-dsh-policy");
  assert.equal(policy.dshPolicyActionRpc.name, "cross-host-orchestrator.dsh-policy-action");
  assert.equal(policy.getDshPolicyViewRpc.input.safeParse({ extra: 1 }).success, false);
  assert.equal(policy.dshPolicyActionInputSchema.safeParse({ action: "restore", supplier: "tokenplan", extra: true }).success, false);
  assert.equal(policy.dshPolicyActionInputSchema.safeParse({ action: "restore", supplier: "  " }).success, false);
  assert.equal(policy.dshPolicyActionInputSchema.safeParse({ action: "unknown", supplier: "tokenplan" }).success, false);
});

test("R200-I6 index.server.ts wires exactly three new RPC handlers and separate guard hooks; worker sync stores a mirror and action rejects read-only", async () => {
  const policy = await loadPolicy();
  const { crossHostOrchestratorSettingsSchema } = await import("../shared/settings.ts");
  const { default: contribute } = await import("../index.server.ts");
  const values = crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "", targetHosts: [] });
  const hooks = [];
  const handlers = new Map();
  // Never let an integration test read/write the real plugin-data directory of this machine.
  const isolatedDataDir = tempDir();
  const previousPluginDataDir = process.env.PASEO_PLUGIN_DATA_DIR;
  process.env.PASEO_PLUGIN_DATA_DIR = isolatedDataDir;
  const server = {
    paseo: {
      hosts: { list: async () => ({ self: { serverId: "home", label: "家-pc" }, hosts: [] }), client: async () => { throw new Error("unused"); } },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
        subscribe: () => () => {},
        ref: () => ({ subscribe: () => () => {}, applyConfig: async () => ({ notice: null }) }),
      },
    },
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "1", values }),
      subscribe: () => () => {},
    }),
    addHook: (name, handler) => {
      const entry = { name, handler };
      hooks.push(entry);
      return () => {
        const index = hooks.indexOf(entry);
        if (index !== -1) hooks.splice(index, 1);
      };
    },
    handle: (contract, handler) => { handlers.set(contract.name, { contract, handler }); },
  };
  let dispose;
  try {
    dispose = contribute(server);
    for (const name of [policy.getDshPolicyViewRpc.name, policy.syncDshPolicyRpc.name, policy.dshPolicyActionRpc.name]) {
      assert.equal(handlers.has(name), true, `${name} must be registered by index.server.ts`);
    }
    assert.equal(handlers.get(policy.dshPolicyActionRpc.name).contract.input, policy.dshPolicyActionRpc.input);
    // I2 guard is its own create.before registration, separate from the DSH policy gate handler.
    // R252 (REQ-38) adds the independent managed-workspace reclaim cancel hook.
    assert.equal(hooks.filter((hook) => hook.name === "agent.create.before").length, 3, "policy gate + independent AG tier guard + R252 managed-workspace reclaim cancel hook");
    assert.equal(hooks.filter((hook) => hook.name === "agent.open.before").length, 2, "existing main hook + independent AG tier guard open layer");
    // Worker role with no local authority: view is a valid read-only mirror; sync accepted; action fails closed.
    const view = await handlers.get(policy.getDshPolicyViewRpc.name).handler({}, {});
    assert.equal(policy.dshPolicyViewSchema.safeParse(view).success, true);
    assert.equal(view.role, "worker");
    const now = 1_800_000_000_000;
    const doc = {
      version: 1, authorityServerId: "ctrl-home", authorityEpoch: now, revision: 3, updatedAt: now,
      suppliers: {
        tokenplan: {
          supplierId: "tokenplan", state: "cooldown", reason: "503 unavailable", startedAt: now - 1000, until: now + 299_000, nextProbeAt: now + 299_000,
      retiredAt: null, holdUntil: null, restoredAt: null, lastEventIdsByHost: { home: "evt-1" }, lastProbeAt: null, lastProbeClassification: null,
        },
      },
    };
    const syncOut = await handlers.get(policy.syncDshPolicyRpc.name).handler(doc, {});
    // Rework #1 A1: sync acknowledgement always carries the worker's current tuple.
    assert.deepEqual(syncOut, { accepted: true, authorityServerId: "ctrl-home", authorityEpoch: now, revision: 3 });
    await assert.rejects(() => handlers.get(policy.dshPolicyActionRpc.name).handler({ action: "restore", supplier: "tokenplan" }, {}), /只读镜像/);
  } finally {
    try { dispose?.(); } catch { /* cleanup */ }
    if (previousPluginDataDir === undefined) delete process.env.PASEO_PLUGIN_DATA_DIR;
    else process.env.PASEO_PLUGIN_DATA_DIR = previousPluginDataDir;
    rmSync(isolatedDataDir, { recursive: true, force: true });
  }
  // Cleanup released every hook registered by the contribution.
  assert.equal(hooks.filter((hook) => hook.name === "agent.create.before" || hook.name === "agent.open.before").length, 0);
});

test("R239 follow-up: AG inventory scan pins immutable created_at asc sort on every local and remote agents.list page (0.23.1 keyset-safe)", async () => {
  const expectedSort = [{ key: "created_at", direction: "asc" }];
  const listCalls = [];
  const cloneOptions = (options) => (options === undefined ? undefined : JSON.parse(JSON.stringify(options)));
  const kit = makePaseo({
    hosts: [{ serverId: "worker-1", label: "公司-pc" }],
    remoteAgents: { "worker-1": [] },
  });
  kit.api.agents.list = async (options) => {
    listCalls.push({ serverId: "home", options: cloneOptions(options) });
    const cursor = options?.page?.cursor;
    if (!cursor) return { entries: [], pageInfo: { hasMore: true, nextCursor: "local-p2" }, requestId: "r239-l1" };
    assert.equal(cursor, "local-p2");
    return {
      entries: [{ agent: ag("local-page2", { "paseo.parent-agent-id": "root-local", requirement: "R239" }) }],
      pageInfo: { hasMore: false, nextCursor: null },
      requestId: "r239-l2",
    };
  };
  const originalClient = kit.api.hosts.client.bind(kit.api.hosts);
  kit.api.hosts.client = async (serverId) => {
    const real = await originalClient(serverId);
    return {
      ...real,
      agents: {
        ...(real.agents ?? {}),
        list: async (options) => {
          listCalls.push({ serverId, options: cloneOptions(options) });
          const cursor = options?.page?.cursor;
          if (!cursor) return { entries: [], pageInfo: { hasMore: true, nextCursor: "remote-p2" }, requestId: "r239-r1" };
          assert.equal(cursor, "remote-p2");
          return {
            entries: [{ agent: ag("remote-page2", { "paseo.parent-agent-id": "root-remote", requirement: "R239" }) }],
            pageInfo: { hasMore: false, nextCursor: null },
            requestId: "r239-r2",
          };
        },
      },
    };
  };
  const h = await makeHarness({
    paseoKit: kit,
    targets: [{ label: "公司-pc", serverId: "worker-1", os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" }],
  });
  try {
    const inventory = await h.service.refreshAgInventory();
    assert.equal(inventory.ok, true, JSON.stringify(inventory));
    assert.deepEqual(inventory.sessions.map((session) => session.agentId).sort(), ["local-page2", "remote-page2"]);
    assert.equal(listCalls.length, 4, "two pages were requested for each of the local and remote hosts");
    for (const call of listCalls) {
      assert.equal(call.options.includeBackground, true);
      assert.deepEqual(
        call.options.sort,
        expectedSort,
        `${call.serverId} page cursor=${String(call.options.page?.cursor)} pins immutable created_at ascending sort`,
      );
      assert.equal(call.options.page.limit, 200);
    }
    assert.deepEqual(listCalls.filter((call) => call.serverId === "home").map((call) => call.options.page.cursor), [undefined, "local-p2"]);
    assert.deepEqual(listCalls.filter((call) => call.serverId === "worker-1").map((call) => call.options.page.cursor), [undefined, "remote-p2"]);
  } finally {
    h.dispose();
  }
});
