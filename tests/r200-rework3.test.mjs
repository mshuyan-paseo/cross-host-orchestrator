import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** R200 rework #3 — R3-01 offline/ok decoupling (I4 natural recovery) + R3-S1 bounded background breaker-clear retries. */
const loadService = () => import("../server/dsh-policy-service.ts");
const T0 = 1_800_000_000_000;
const COOLDOWN = 5 * 60_000;
const TTL = 5 * 60_000;
const FACT = "dsh-orchestrator.get-supplier-failure-facts";
const CAP = "dsh-orchestrator.get-capabilities";
const CLEAR = "dsh-orchestrator.clear-breaker";
const PROBE = "dsh-orchestrator.probe-supplier-health";

function clock(start = T0) { let v = start; return { now: () => v, set: (n) => { v = n; }, advance: (n) => { v += n; } }; }
function failure(eventId, kind, occurredAt) { return { eventId, kind, occurredAt, httpStatus: null, code: null, sanitizedError: `${kind} from supplier` }; }
function facts(rows) { return { generatedAt: T0, suppliers: rows }; }
function row(id, activeFailure = null) { return { canonicalSupplierId: id, supplierId: id, lastSuccessAt: null, activeFailure }; }
function paseo(local = []) { const state = { local }; return { state, api: { hosts: { list: async () => ({ self: { serverId: "home", label: "本机" }, hosts: [] }), client: async () => { throw new Error("no remote"); } }, agents: { list: async () => ({ entries: state.local.map((agent) => ({ agent })), pageInfo: { hasMore: false } }) } } }; }
function reader(handlers) { const calls = []; return { calls, count: (m) => calls.filter((c) => c.method === m).length, async invoke(serverId, pluginId, method, input = {}, options = {}) { calls.push({ serverId, pluginId, method, input: JSON.parse(JSON.stringify(input ?? {})), options }); const h = handlers[method]; if (!h) throw new Error(`no handler ${method}`); return h({ serverId, input, options }); } }; }
async function harness({ clock: ck = clock(), dir = mkdtempSync(join(tmpdir(), "cho-r3-")), kit = paseo(), handlers = {}, options = {}, role = "controller", targets = [], authorityId = "ctrl-home" } = {}) {
  const { createDshPolicyService } = await loadService();
  const deliveries = []; const logs = []; const r = reader(handlers);
  const service = createDshPolicyService({ getSettings: () => ({ targetHosts: targets }), getRole: () => role, hostFactsReader: r, delivery: { async sendQueuedNotice(a, t) { deliveries.push({ a, t, at: ck.now() }); return true; } }, now: () => ck.now(), dataDir: dir, authorityServerId: authorityId, autoStart: false, log: (l) => logs.push(l), ...options });
  service.attachPaseo(kit.api);
  return { service, r, clock: ck, dir, kit, deliveries, logs, dispose() { service.dispose(); try { rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

/** Production default scanner + a directory-registered, enabled, offline worker that is configured as a CHO target. */
function offlineWorkerKit() {
  const state = { online: false, remoteEntries: [] };
  return {
    state,
    api: {
      hosts: {
        list: async () => ({ self: { serverId: "home", label: "本机" }, hosts: [{ serverId: "worker-1", label: "公司-pc", enabled: true, status: state.online ? "online" : "offline" }] }),
        client: async (id) => {
          if (id !== "worker-1" || !state.online) throw new Error("worker-1 offline");
          return { agents: { list: async () => ({ entries: state.remoteEntries.map((agent) => ({ agent })), pageInfo: { hasMore: false } }) }, dispose: async () => {} };
        },
      },
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
    },
  };
}

test("R3-01 O1: an unconfigured enabled offline directory host never vetoes natural soft-cooldown expiry; online zero-AG releases immediately with zero probes and no hold/revision creep for +1h/+24h", async () => {
  const ck = clock();
  const kit = paseo();
  // Directory lists an enabled sleeping laptop that is NOT a CHO target and cannot host this controller's dispatches.
  kit.api.hosts.list = async () => ({ self: { serverId: "home", label: "本机" }, hosts: [{ serverId: "laptop-offline", label: "休眠笔记本", enabled: true, status: "offline" }] });
  const h = await harness({ clock: ck, kit, handlers: { [FACT]: () => facts([row("tokenplan", failure("soft-unrelated", "supplier_unavailable", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    let view = h.service.getView();
    assert.equal(view.suppliers[0].state, "cooldown");
    assert.equal(view.revision, 1);
    const expiry = T0 + COOLDOWN;
    ck.set(expiry); await h.service.tick();
    view = h.service.getView();
    assert.equal(view.suppliers[0].state, "available", "next due tick must naturally release despite unrelated offline directory host");
    assert.equal(view.suppliers[0].holding, false);
    assert.equal(view.suppliers[0].holdUntil, null, "natural release must not create/renew a hold lease");
    assert.equal(view.suppliers[0].probing, false);
    assert.equal(view.degradedAgCount, 0);
    assert.equal(view.lastRecovery.source, "natural");
    assert.equal(view.revision, 2, "one durable natural-expiry migration only");
    assert.equal(view.pendingReminders, 0, "unconfigured offline directory host is not a recovery catch-up target");
    assert.equal(h.r.count(PROBE), 0, "zero probe consumption with online zero AG");
    assert.equal(h.deliveries.length, 0);
    for (const offset of [60_000, 5 * 60_000, 60 * 60_000, 24 * 60 * 60_000]) {
      ck.set(expiry + offset); await h.service.tick();
      view = h.service.getView();
      assert.equal(view.suppliers[0].state, "available", `still available at expiry+${offset}ms`);
      assert.equal(view.suppliers[0].holding, false);
      assert.equal(view.suppliers[0].holdUntil, null, `no renewed hold at expiry+${offset}ms`);
      assert.equal(view.revision, 2, `no revision creep at expiry+${offset}ms`);
      assert.equal(view.degradedAgCount, 0);
    }
    assert.equal(h.r.count(PROBE), 0);
    assert.equal(h.deliveries.length, 0);
  } finally { h.dispose(); }
});

test("R3-01 configured offline worker: natural expiry still releases immediately and creates only a recovery catch-up task; returning online next tick gets one recovered wake and its own +90s reminder", async () => {
  const ck = clock();
  const kit = offlineWorkerKit();
  const targets = [{ serverId: "worker-1", label: "公司-pc" }];
  const h = await harness({ clock: ck, kit, targets, handlers: { [FACT]: () => facts([row("tokenplan", failure("soft-configured", "supplier_unavailable", T0 - 1))]) } });
  try {
    await h.service.refreshFacts();
    assert.equal(h.service.getView().suppliers[0].state, "cooldown");
    const expiry = T0 + COOLDOWN;
    ck.set(expiry); await h.service.tick();
    let view = h.service.getView();
    assert.equal(view.suppliers[0].state, "available", "configured offline worker also must not veto natural release of online zero AG");
    assert.equal(view.suppliers[0].holding, false);
    assert.equal(view.suppliers[0].holdUntil, null);
    assert.equal(view.revision, 2);
    assert.equal(view.lastRecovery.source, "natural");
    assert.equal(view.lastRecovery.woken, 0);
    assert.equal(view.lastRecovery.reminderScheduled, true);
    assert.equal(view.pendingReminders, 1, "configured offline host is retained as recovery catch-up work");
    assert.equal(h.deliveries.length, 0);
    assert.equal(h.r.count(PROBE), 0);
    // Staying offline keeps the task but must never renew a hold or inflate revisions.
    for (const delta of [1_000, 2_000, 5_000]) { ck.set(expiry + delta); await h.service.tick(); assert.equal(h.deliveries.length, 0); }
    view = h.service.getView();
    assert.equal(view.suppliers[0].state, "available");
    assert.equal(view.suppliers[0].holding, false);
    assert.equal(view.revision, 2);
    assert.equal(view.pendingReminders, 1);
    // Worker returns with its still-running dispatched AG: next tick performs catch-up first wake, not same-tick reminder.
    kit.state.online = true;
    kit.state.remoteEntries = [{ id: "ag-on-worker", provider: "antigravity/gemini-4-neon", status: "running", labels: { "paseo.parent-agent-id": "root-1", requirement: "R3" } }];
    ck.set(expiry + 6_000);
    const notifiedAt = ck.now();
    await h.service.tick();
    assert.equal(h.deliveries.length, 1);
    assert.equal(h.deliveries[0].a, "root-1");
    assert.match(h.deliveries[0].t, /^\[DSH 恢复可用\]/);
    assert.match(h.deliveries[0].t, /ag-on-worker/);
    assert.equal(h.service.getView().pendingReminders, 1);
    ck.set(notifiedAt + 89_999); await h.service.tick();
    assert.equal(h.deliveries.length, 1, "no reminder before this session's notifiedAt+90s");
    ck.set(notifiedAt + 90_000); await h.service.tick();
    assert.equal(h.deliveries.length, 2);
    assert.match(h.deliveries[1].t, /^\[DSH 恢复提醒\]/);
    assert.match(h.deliveries[1].t, /ag-on-worker/);
    ck.advance(60_000); await h.service.tick();
    assert.equal(h.deliveries.length, 2, "reminder is sent at most once");
    view = h.service.getView();
    assert.equal(view.pendingReminders, 0);
    assert.equal(view.revision, 2, "only the natural release changed durable policy revision");
  } finally { h.dispose(); }
});

test("R3-S1 bounded retries: a supported host failing initial targeted clear enters view with failedAt/attempts/nextRetryAt and retries at 30s/90s/210s only, then keeps manual hint forever with attempts=4 and nextRetryAt=null", async () => {
  const ck = clock();
  const clearCalls = []; let capCalls = 0;
  const handlers = {
    [FACT]: () => facts([row("tokenplan", failure("a3-retry-exhaust", "supplier_unavailable", T0 - 1))]),
    [CAP]: ({ serverId, input }) => { assert.deepEqual(input, {}); if (serverId !== "home") return { clearBreakerBySupplier: false }; capCalls += 1; return { clearBreakerBySupplier: true }; },
    [CLEAR]: ({ serverId, input }) => { assert.deepEqual(input, { supplierId: "tokenplan" }); clearCalls.push({ serverId, at: ck.now() }); throw new Error("persistent breaker store write failure"); },
  };
  const h = await harness({ clock: ck, handlers });
  try {
    await h.service.refreshFacts();
    await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    const manual = () => h.service.getView().manualClearHosts.find((x) => x.serverId === "home");
    assert.deepEqual(manual(), { serverId: "home", label: "本机", suppliers: ["tokenplan"], failedAt: T0, attempts: 1, nextRetryAt: T0 + 30_000 });
    assert.equal(capCalls, 1); assert.equal(clearCalls.length, 1);
    ck.set(T0 + 29_999); await h.service.tick();
    assert.equal(clearCalls.length, 1, "not due before nextRetryAt");
    assert.equal(capCalls, 1);
    const expectedTimes = [T0 + 30_000, T0 + 90_000, T0 + 210_000];
    for (let i = 0; i < expectedTimes.length; i += 1) {
      const due = expectedTimes[i];
      ck.set(due - 1); await h.service.tick();
      assert.equal(clearCalls.length, i + 1, `no early retry before ${due}`);
      ck.set(due); await h.service.tick();
      assert.equal(clearCalls.length, i + 2, `retry ${i + 1} fires exactly on exponential boundary`);
      assert.equal(clearCalls.at(-1).at, due);
      assert.equal(clearCalls.at(-1).serverId, "home");
      const entry = manual();
      assert.equal(entry.failedAt, T0, "failedAt preserves original failure time");
      if (i < 2) {
        assert.equal(entry.attempts, i + 2, "attempts counts total targeted placements including initial failure");
        assert.equal(entry.nextRetryAt, expectedTimes[i + 1], "bounded exponential backoff 30s → 60s → 120s");
      } else {
        assert.equal(entry.attempts, 4, "initial failure + exactly 3 retries");
        assert.equal(entry.nextRetryAt, null, "exhausted: no next retry is scheduled");
      }
      assert.deepEqual(entry.suppliers, ["tokenplan"], "failed targeted host stays in manual-clear diagnostic");
    }
    assert.equal(capCalls, 4, "each failed targeted placement invalidates capability cache, so every due retry re-probes exactly once (initial + 3 retries)");
    ck.set(T0 + 210_000 + 60 * 60_000); await h.service.tick();
    ck.set(T0 + 210_000 + 24 * 60 * 60_000); await h.service.tick();
    assert.equal(clearCalls.length, 4, "never retried again after 3 bounded retries");
    assert.equal(capCalls, 4, "exhausted failure triggers neither clear nor extra capability probing");
    assert.deepEqual(manual(), { serverId: "home", label: "本机", suppliers: ["tokenplan"], failedAt: T0, attempts: 4, nextRetryAt: null });
  } finally { h.dispose(); }
});

test("R3-S1 TTL auto-heal: a due failed record whose capability probe returns unsupported sends no targeted retry and consumes no attempt; at checkedAt+5m a plain background tick re-probes, retries the now-upgraded host and auto-clears the marker", async () => {
  const ck = clock();
  const kit = paseo();
  const directory = [{ serverId: "win-ttl", label: "TTL升级主机", enabled: true, status: "online" }];
  kit.api.hosts.list = async () => ({ self: { serverId: "home", label: "本机" }, hosts: directory.map((h) => ({ ...h })) });
  const targets = [{ serverId: "win-ttl", label: "TTL升级主机" }];
  let capMode = "supported"; let clearOk = false;
  const capCalls = { home: 0, "win-ttl": 0 };
  const clearCalls = [];
  const handlers = {
    [FACT]: () => facts([row("tokenplan", failure("a3-retry-ttl", "supplier_unavailable", T0 - 1))]),
    [CAP]: ({ serverId, input }) => {
      assert.deepEqual(input, {});
      capCalls[serverId] += 1;
      if (serverId === "home") return { clearBreakerBySupplier: false };
      return { clearBreakerBySupplier: capMode === "supported" };
    },
    [CLEAR]: ({ serverId, input }) => {
      assert.deepEqual(input, { supplierId: "tokenplan" }, "retries always carry targeted supplierId, never {}");
      clearCalls.push({ serverId, input, at: ck.now() });
      if (!clearOk) throw new Error("transient targeted clear failure");
      return { ok: true };
    },
  };
  const h = await harness({ clock: ck, kit, targets, handlers });
  try {
    await h.service.refreshFacts();
    await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    const manualTtl = () => h.service.getView().manualClearHosts.find((x) => x.serverId === "win-ttl");
    const expectedFailed = { serverId: "win-ttl", label: "TTL升级主机", suppliers: ["tokenplan"], failedAt: T0, attempts: 1, nextRetryAt: T0 + 30_000 };
    assert.deepEqual(manualTtl(), expectedFailed);
    assert.deepEqual(clearCalls, [{ serverId: "win-ttl", input: { supplierId: "tokenplan" }, at: T0 }]);
    assert.deepEqual(capCalls, { home: 1, "win-ttl": 1 });
    // At the due tick the host answers capabilities=false. Failure invalidated cache, so probe once; no targeted clear is sent.
    capMode = "unsupported";
    ck.set(T0 + 30_000); await h.service.tick();
    assert.deepEqual(capCalls, { home: 1, "win-ttl": 2 }, "due tick re-probes after initial failure cache invalidation");
    assert.equal(clearCalls.length, 1, "unsupported host gets no targeted retry; legacy {} fallback forbidden");
    assert.deepEqual(manualTtl(), expectedFailed, "unsupported gate consumes no retry attempt and keeps the original schedule");
    // Negative result is cached for the full TTL: no repeated RPC or retry on subsequent cycles.
    ck.set(T0 + 31_000); await h.service.tick();
    ck.set(T0 + 30_000 + TTL - 1); await h.service.tick();
    assert.deepEqual(capCalls, { home: 1, "win-ttl": 2 }, "no capability RPC while negative cache is fresh");
    assert.equal(clearCalls.length, 1);
    assert.deepEqual(manualTtl(), expectedFailed);
    // In-place upgrade completed; no new recovery event occurs. At exact TTL expiry the background tick auto-probes and succeeds.
    capMode = "supported"; clearOk = true;
    ck.set(T0 + 30_000 + TTL); await h.service.tick();
    assert.deepEqual(capCalls, { home: 1, "win-ttl": 3 }, "TTL expiry re-probes automatically inside retry path");
    assert.deepEqual(clearCalls, [
      { serverId: "win-ttl", input: { supplierId: "tokenplan" }, at: T0 },
      { serverId: "win-ttl", input: { supplierId: "tokenplan" }, at: T0 + 30_000 + TTL },
    ], "initial failed placement + one successful background retry");
    assert.deepEqual(h.service.getView().manualClearHosts, [{ serverId: "home", label: "本机", suppliers: ["tokenplan"] }], "self-healed host marker removed; genuine legacy host stays plain manual-only");
    assert.equal(h.deliveries.length, 0, "background retry emits no recovery/reminder messages");
    ck.advance(60_000); await h.service.tick();
    assert.equal(clearCalls.length, 2, "nothing left to retry after success");
  } finally { h.dispose(); }
});

test("R3-S1 reconnect auto-heal: after a negative capability cache, an offline→online transition invalidates it on the background tick, which re-probes immediately and retries the due failed record successfully without waiting for TTL or another recovery", async () => {
  const ck = clock();
  const kit = paseo();
  const directory = [{ serverId: "win-reconnect", label: "重连升级主机", enabled: true, status: "online" }];
  kit.api.hosts.list = async () => ({ self: { serverId: "home", label: "本机" }, hosts: directory.map((h) => ({ ...h })) });
  const targets = [{ serverId: "win-reconnect", label: "重连升级主机" }];
  let capMode = "supported"; let clearOk = false;
  const capCalls = { home: 0, "win-reconnect": 0 };
  const clearCalls = [];
  const handlers = {
    [FACT]: () => facts([row("tokenplan", failure("a3-retry-reconnect", "supplier_unavailable", T0 - 1))]),
    [CAP]: ({ serverId, input }) => {
      assert.deepEqual(input, {});
      capCalls[serverId] += 1;
      if (serverId === "home") return { clearBreakerBySupplier: false };
      return { clearBreakerBySupplier: capMode === "supported" };
    },
    [CLEAR]: ({ serverId, input }) => {
      assert.deepEqual(input, { supplierId: "tokenplan" }, "never falls back to legacy {}");
      clearCalls.push({ serverId, input, at: ck.now() });
      if (!clearOk) throw new Error("transient targeted clear failure");
      return { ok: true };
    },
  };
  const h = await harness({ clock: ck, kit, targets, handlers });
  try {
    await h.service.refreshFacts();
    await h.service.handleAction({ action: "restore", supplier: "tokenplan" });
    const manual = () => h.service.getView().manualClearHosts.find((x) => x.serverId === "win-reconnect");
    assert.deepEqual(manual(), { serverId: "win-reconnect", label: "重连升级主机", suppliers: ["tokenplan"], failedAt: T0, attempts: 1, nextRetryAt: T0 + 30_000 });
    assert.deepEqual(capCalls, { home: 1, "win-reconnect": 1 });
    assert.equal(clearCalls.length, 1);
    // Due tick answers unsupported → negative cached, no targeted placement, no attempt consumed.
    capMode = "unsupported";
    ck.set(T0 + 30_000); await h.service.tick();
    assert.equal(capCalls["win-reconnect"], 2);
    assert.equal(clearCalls.length, 1);
    assert.equal(manual().attempts, 1);
    ck.set(T0 + 31_000); await h.service.tick();
    assert.equal(capCalls["win-reconnect"], 2, "fresh negative cache suppresses probes");
    // Same serverId and label; only online state changes. Upgrade happened while offline.
    directory[0].status = "offline";
    ck.set(T0 + 32_000); await h.service.tick();
    assert.equal(capCalls["win-reconnect"], 2);
    assert.equal(clearCalls.length, 1, "offline target is never retried");
    capMode = "supported"; clearOk = true;
    directory[0].status = "online";
    ck.set(T0 + 33_000); await h.service.tick();
    assert.equal(capCalls["win-reconnect"], 3, "reconnect invalidation makes due background retry probe capability immediately, far before 5m TTL");
    assert.deepEqual(clearCalls, [
      { serverId: "win-reconnect", input: { supplierId: "tokenplan" }, at: T0 },
      { serverId: "win-reconnect", input: { supplierId: "tokenplan" }, at: T0 + 33_000 },
    ], "targeted retry succeeds on reconnect tick");
    assert.deepEqual(h.service.getView().manualClearHosts, [{ serverId: "home", label: "本机", suppliers: ["tokenplan"] }], "reconnected host auto-healed; legacy home stays manual");
    assert.equal(h.deliveries.length, 0);
    ck.advance(60_000); await h.service.tick();
    assert.equal(clearCalls.length, 2, "no further retry after success");
  } finally { h.dispose(); }
});
