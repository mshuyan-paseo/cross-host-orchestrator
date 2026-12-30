import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** R200 rework #1 stage 3b-1 — A4 whitelist, official-subscription correction, loop breaker, S8. Lazy imports run RED on 33f06ad. */
const loadPolicy = () => import("../shared/dsh-policy.ts");
const loadGuard = () => import("../server/ag-tier-guard.ts");
const loadCorrector = () => import("../server/ag-tier-correction.ts");
const loadService = () => import("../server/dsh-policy-service.ts");
const T0 = 1_800_000_000_000;
const flush = async (rounds = 8) => { for (let i = 0; i < rounds; i += 1) await new Promise((r) => setImmediate(r)); };

function agent(id, tier, labels = { "paseo.parent-agent-id": "root-1" }, extra = {}) {
  return { id, provider: "antigravity/gemini-4-neon", status: "running", labels, thinkingOptionId: tier, effectiveThinkingOptionId: tier, metadata: {}, ...extra };
}

/** Faithful in-process shape of the official PaseoApi agent_update stream + handles (no real daemon). */
function fakePaseo(initialAgents = []) {
  let discovery = null; let discoveryUnsubscribes = 0; let releaseCalls = 0; const handleSubs = new Map();
  const api = {
    agents: {
      subscribe(handler) { discovery = handler; return () => { discoveryUnsubscribes += 1; if (discovery === handler) discovery = null; }; },
      async list(options) {
        assert.equal(options.includeBackground, true);
        assert.deepEqual(options.subscribe, {});
        assert.deepEqual(options.sort, [{ key: "created_at", direction: "asc" }], "R239 baseline pins immutable created_at asc");
        assert.equal(options.page?.limit, 200);
        assert.equal(options.page?.cursor, undefined, "single-page fixture starts at page 1");
        return { entries: initialAgents.map((a) => ({ agent: a })), subscription: { release: async () => { releaseCalls += 1; } }, pageInfo: { hasMore: false }, requestId: "req" };
      },
      ref(id) {
        return {
          subscribe(handler) {
            if (!handleSubs.has(id)) handleSubs.set(id, new Set());
            handleSubs.get(id).add(handler);
            return () => { handleSubs.get(id)?.delete(handler); };
          },
        };
      },
    },
  };
  return {
    api,
    emit(update) {
      // Harness convenience: unwrap the daemon message envelope to the payload official listeners receive.
      const payload = update?.type === "agent_update" ? update.payload : update;
      if (discovery) discovery(payload);
      for (const handler of [...(handleSubs.get(payload.agent?.id) ?? [])]) handler(payload);
    },
    get discoveryActive() { return discovery !== null; },
    get discoveryUnsubscribes() { return discoveryUnsubscribes; },
    get releaseCalls() { return releaseCalls; },
    get handleListenerCount() { let n = 0; for (const set of handleSubs.values()) n += set.size; return n; },
  };
}

test("A4 whitelist: only none/minimal/low/medium/high or omitted pass; xhigh/max/unknown/future/empty fail closed in shared predicate and both guard hooks", async () => {
  const policy = await loadPolicy();
  for (const ok of ["none", "minimal", "low", "medium", "high", "HIGH", " high ", undefined, null]) assert.equal(policy.isAntigravityThinkingRejected(ok), false, `${String(ok)} allowed`);
  for (const bad of ["xhigh", "max", "x-high", "maximum", "extra", "ultra", "highest", "turbo", "future-ultra", "reasoning-2030", "", "   ", 7, {}, []]) assert.equal(policy.isAntigravityThinkingRejected(bad), true, `${String(bad)} must fail closed`);
  const guard = await loadGuard();
  const hooks = new Map(); const remove = guard.registerAgTierGuard({ addHook: (n, h) => { hooks.set(n, h); return () => hooks.delete(n); } });
  try {
    for (const tier of ["xhigh", "max", "turbo", "future-ultra", "unknown-2099"]) {
      await assert.rejects(() => hooks.get("agent.create.before")({ request: { config: { provider: "antigravity/gemini-4-neon", thinkingOptionId: tier }, labels: { "paseo.parent-agent-id": "root" }, metadata: {} } }), /R200-I2/);
      const stamped = await hooks.get("agent.create.before")({ request: { config: { provider: "antigravity/gemini-4-neon", thinkingOptionId: tier }, metadata: {} } });
      assert.equal(stamped.metadata[guard.AG_TIER_PENDING_METADATA_KEY], tier);
      await assert.rejects(() => hooks.get("agent.open.before")({ request: { provider: "antigravity/gemini-4-neon", labels: { requirement: "R200" }, metadata: stamped.metadata } }), /R200-I2/);
    }
    for (const safe of ["none", "minimal", "low", "medium", "high"]) {
      assert.equal(await hooks.get("agent.create.before")({ request: { config: { provider: "antigravity/gemini-4-neon", thinkingOptionId: safe }, labels: { requirement: "R200" }, metadata: {} } }), undefined);
    }
  } finally { remove(); }
});

test("A4 S8: create.before never infers dispatch status from arbitrary metadata; only explicit labels reject, manual stamped sessions pass open", async () => {
  const guard = await loadGuard();
  const hooks = new Map(); const remove = guard.registerAgTierGuard({ addHook: (n, h) => { hooks.set(n, h); return () => hooks.delete(n); } });
  try {
    const create = hooks.get("agent.create.before");
    // Arbitrary caller metadata that merely looks like dispatch labels must NOT block the create.
    const req = { config: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "turbo" }, metadata: { requirement: "R200", "paseo.parent-agent-id": "root", labels: { requirement: "R200" } } };
    const stamped = await create({ request: req });
    assert.ok(stamped.metadata[guard.AG_TIER_PENDING_METADATA_KEY]);
    // Manual session (no host-authoritative dispatch labels) passes open.before even at unknown tier.
    assert.equal(await hooks.get("agent.open.before")({ request: { provider: "antigravity/gemini-4-neon", labels: {}, metadata: stamped.metadata } }), undefined);
    // Dispatched authoritative labels still hard-reject the same stamp (including exempt labels: creation/open remains hard).
    await assert.rejects(() => hooks.get("agent.open.before")({ request: { provider: "antigravity/gemini-4-neon", labels: { "paseo.parent-agent-id": "root", requirement: "R200" }, metadata: stamped.metadata } }), /R200-I2/);
  } finally { remove(); }
});

test("A4 correction: dispatched AG raised to xhigh/max/unknown is immediately set back to high, logged, counted in policy view; manual and top-level sessions untouched", async () => {
  const policy = await loadPolicy();
  const { createAgTierCorrector, shouldCorrectAgTier } = await loadCorrector();
  const { createDshPolicyService } = await loadService();
  const ck = { value: T0 };
  const dir = mkdtempSync(join(tmpdir(), "cho-a4-"));
  const service = createDshPolicyService({ paseo: {}, getSettings: () => ({ targetHosts: [] }), getRole: () => "controller", hostFactsReader: { async invoke() { throw new Error("unused"); } }, now: () => ck.value, dataDir: dir, autoStart: false });
  const fake = fakePaseo([agent("ag-initial", "max")]);
  const calls = []; const logs = [];
  const corrector = createAgTierCorrector({
    now: () => ck.value, log: (l) => logs.push(l),
    setThinkingOption: async (id, tier) => { calls.push({ id, tier }); },
    onCorrected: (id, at) => service.recordAgTierCorrection(id, at),
    onHalted: (id, at, until) => service.recordAgTierHalt(id, at, until),
  });
  try {
    await corrector.attachPaseo(fake.api);
    await flush();
    assert.deepEqual(calls, [{ id: "ag-initial", tier: "high" }], "initial dispatched AG snapshot above high is corrected on attach");
    let view = service.getView();
    assert.equal(policy.dshPolicyViewSchema.safeParse(view).success, true);
    assert.equal(view.agTierCorrections.count, 1);
    assert.equal(view.agTierCorrections.lastAt, T0);
    assert.match(logs.at(-1), /corrected dispatched antigravity agent ag-initial: thinking option max -> high/);
    for (const tier of ["xhigh", "max", "turbo", "future-2099"]) {
      const id = `ag-${tier}`;
      const before = calls.length;
      fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: agent(id, tier) } });
      await flush();
      assert.deepEqual(calls.slice(before), [{ id, tier: "high" }], `${tier} corrected to high`);
      const v = service.getView();
      assert.equal(v.agTierCorrections.count, before + 1, "each successful correction increments view counter by one");
    }
    const afterDispatched = calls.length;
    // Manual AG and top-level controller (no dispatch labels) are never touched, even when above high.
    fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: agent("manual-ag", "xhigh", {}) } });
    fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: agent("manual-top", "max", { "orchestrator.role": "controller", ag_reason: "explicit" }) } });
    await flush();
    assert.equal(calls.length, afterDispatched, "manual/top-level sessions never auto-corrected");
    // Safe whitelist values and non-AG providers never trigger a write.
    for (const safe of ["none", "minimal", "low", "medium", "high", undefined]) fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: agent(`safe-${String(safe)}`, safe) } });
    fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: { ...agent("other-provider", "max"), provider: "claude/opus" } } });
    await flush();
    assert.equal(calls.length, afterDispatched);
    assert.equal(shouldCorrectAgTier(agent("manual-ag", "xhigh", {})), null);
    // Exempt dispatched sessions still cannot exceed high: exemption is only for automatic switchback, not tier ceiling.
    assert.ok(shouldCorrectAgTier(agent("exempt-dispatched", "max", { "paseo.parent-agent-id": "root", ag_reason: "explicit" })));
  } finally { corrector.dispose(); service.dispose(); try { rmSync(dir, { recursive: true, force: true }); } catch {} }
});

test("A4 loop breaker: fourth escalation within rolling 60s halts correction, logs warning, marks view; window reset allows correction again; dispose releases all subscriptions", async () => {
  const policy = await loadPolicy();
  const { createAgTierCorrector } = await loadCorrector();
  const { createDshPolicyService } = await loadService();
  const ck = { value: T0 };
  const dir = mkdtempSync(join(tmpdir(), "cho-a4-loop-"));
  const service = createDshPolicyService({ paseo: {}, getSettings: () => ({ targetHosts: [] }), getRole: () => "worker", hostFactsReader: { async invoke() { throw new Error("unused"); } }, now: () => ck.value, dataDir: dir, autoStart: false });
  const fake = fakePaseo();
  const calls = []; const logs = [];
  const corrector = createAgTierCorrector({ now: () => ck.value, log: (l) => logs.push(l), setThinkingOption: async (id, tier) => { calls.push({ id, tier }); }, onCorrected: (id, at) => service.recordAgTierCorrection(id, at), onHalted: (id, at, until) => service.recordAgTierHalt(id, at, until) });
  try {
    await corrector.attachPaseo(fake.api);
    // Each real "again raised" is preceded by the host-confirmed high snapshot from the prior correction.
    const raise = async (tier, advance = 100) => {
      fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: agent("ag-loop", "high") } }); await flush();
      fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: agent("ag-loop", tier) } }); await flush();
      ck.value += advance;
    };
    await raise("xhigh"); await raise("max"); await raise("turbo");
    assert.equal(calls.length, 3, "three corrections allowed inside 60s");
    assert.equal(service.getView().agTierCorrections.count, 3);
    const logsBefore = logs.length;
    await raise("xhigh");
    assert.equal(calls.length, 3, "fourth escalation inside 60s is NOT auto-corrected");
    assert.equal(logs.slice(logsBefore).filter((l) => /WARNING auto-correction halted.*ag-loop.*more than 3 escalations within 60s/.test(l)).length, 1);
    let view = service.getView();
    assert.equal(policy.dshPolicyViewSchema.safeParse(view).success, true);
    assert.equal(view.agTierCorrections.count, 3);
    assert.deepEqual(view.agTierCorrections.haltedAgents, [{ agentId: "ag-loop", haltedAt: T0 + 300, until: T0 + 300 + 60_000 }]);
    await raise("max");
    assert.equal(calls.length, 3, "still halted with no extra writes");
    // View marker expires exactly at the breaker until time.
    ck.value = T0 + 300 + 60_000;
    view = service.getView();
    assert.equal(view.agTierCorrections.haltedAgents.length, 0);
    // After the window, a fresh rise is corrected again.
    await raise("xhigh", 0);
    assert.equal(calls.length, 4);
    assert.equal(service.getView().agTierCorrections.count, 4);
    // R239: observation uses exactly one global listener; no per-session handle listeners are created.
    assert.equal(fake.handleListenerCount, 0, "no PaseoAgentHandle.subscribe listeners exist");
    assert.equal(fake.discoveryActive, true, "the single global listener is active while attached");
    corrector.dispose();
    assert.equal(fake.releaseCalls, 1, "owned list subscribe stream released");
    assert.equal(fake.discoveryActive, false, "discovery listener unsubscribed");
    assert.equal(fake.discoveryUnsubscribes, 1);
    assert.equal(fake.handleListenerCount, 0, "still zero per-session handle listeners after dispose");
    fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: agent("ag-after-dispose", "xhigh") } });
    fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: agent("ag-loop", "max") } });
    await flush();
    assert.equal(calls.length, 4, "no corrections after unload/dispose");
  } finally { corrector.dispose(); service.dispose(); try { rmSync(dir, { recursive: true, force: true }); } catch {} }
});

test("A4 real-host regression: duplicate offending snapshots for one escalation while the corrected high snapshot has not arrived yet produce exactly one correction/log/count; a later fresh rise is corrected again", async () => {
  const { createAgTierCorrector } = await loadCorrector();
  const fake = fakePaseo();
  const calls = []; const logs = [];
  const corrector = createAgTierCorrector({ now: () => T0, log: (l) => logs.push(l), setThinkingOption: async (id, tier) => { calls.push({ id, tier }); } });
  try {
    await corrector.attachPaseo(fake.api);
    const upsert = (tier) => fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: agent("ag-real-dup", tier) } });
    // An external update can deliver more than one xhigh snapshot before the provider returns high.
    upsert("xhigh"); await flush();
    assert.equal(calls.length, 1);
    upsert("xhigh"); await flush();
    upsert("xhigh"); await flush();
    assert.equal(calls.length, 1, "pending correction suppresses duplicate offending snapshots");
    assert.equal(logs.filter((l) => /corrected dispatched/.test(l)).length, 1, "one log per real correction");
    // Host confirms high: pending window closes.
    upsert("high"); await flush();
    assert.equal(calls.length, 1);
    // A later independent rise is corrected again, not ignored forever.
    upsert("max"); await flush();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].tier, "high");
    assert.equal(logs.filter((l) => /corrected dispatched/.test(l)).length, 2);
  } finally { corrector.dispose(); }
});

test("R2-S4 A4 session cleanup: closed/archived/removed sessions release per-session state without per-session handles; long-running churn stays bounded and reopen starts fresh", async () => {
  const { createAgTierCorrector } = await loadCorrector();
  const fake = fakePaseo();
  const calls = []; const logs = [];
  let now = T0;
  const corrector = createAgTierCorrector({ now: () => now, log: (l) => logs.push(l), setThinkingOption: async (id, tier) => { calls.push({ id, tier }); } });
  const upsert = async (id, tier, extra = {}) => {
    fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: { ...agent(id, tier), ...extra } } });
    await flush();
  };
  try {
    await corrector.attachPaseo(fake.api);
    assert.equal(fake.handleListenerCount, 0);
    // R239: one global listener covers every live session; no per-session handle is ever registered.
    // Long-running churn: closed snapshots are never corrected, reclaim per-session state, and later
    // offending snapshots for a closed session are still ignored.
    for (let i = 0; i < 24; i += 1) {
      const id = `ag-churn-${i}`;
      await upsert(id, "xhigh");
      assert.equal(calls.length, i + 1, `${id} corrected on first observation`);
      assert.equal(fake.handleListenerCount, 0, "live session is observed by the single global listener only");
      await upsert(id, "high", { status: "closed" });
      assert.equal(fake.handleListenerCount, 0, `${id} closed snapshot creates no handle subscription`);
      await upsert(id, "xhigh", { status: "closed" });
      assert.equal(calls.length, i + 1, "closed sessions are never corrected or re-subscribed");
      assert.equal(fake.handleListenerCount, 0);
      now += 1_000;
    }
    assert.equal(calls.length, 24);
    assert.equal(fake.handleListenerCount, 0, "no per-session handles exist after churn");
    // Archived snapshots (even if otherwise idle and still over the whitelist) reclaim resources and are never touched.
    await upsert("ag-arch", "high");
    assert.equal(fake.handleListenerCount, 0);
    await upsert("ag-arch", "xhigh", { status: "idle", archivedAt: "2026-12-28T04:00:00.000Z" });
    assert.equal(fake.handleListenerCount, 0, "archived snapshot never gets a per-session handle");
    assert.equal(calls.length, 24, "archived session was not corrected");
    // Remove events clean per-session state without requiring an upsert snapshot.
    await upsert("ag-remove", "xhigh");
    assert.equal(calls.length, 25);
    assert.equal(fake.handleListenerCount, 0);
    fake.emit({ kind: "remove", agentId: "ag-remove" }); await flush();
    assert.equal(fake.handleListenerCount, 0);
    fake.emit({ kind: "remove", agentId: "ag-never-seen" }); await flush();
    // Reopen after close: state was deleted, so old correction attempts do not trip the loop breaker.
    for (let i = 0; i < 3; i += 1) {
      await upsert("ag-loop", "xhigh");
      await upsert("ag-loop", "high");
    }
    const beforeReopen = calls.length;
    assert.equal(beforeReopen, 28);
    assert.equal(fake.handleListenerCount, 0);
    await upsert("ag-loop", "high", { status: "closed" });
    assert.equal(fake.handleListenerCount, 0);
    await upsert("ag-loop", "xhigh");
    assert.equal(calls.length, beforeReopen + 1, "reopened session gets a fresh state record and is corrected again");
    assert.equal(fake.handleListenerCount, 0);
    assert.equal(calls.at(-1).id, "ag-loop");
    assert.equal(calls.at(-1).tier, "high");
    corrector.dispose();
    assert.equal(fake.handleListenerCount, 0);
    assert.equal(fake.discoveryActive, false, "dispose releases the single global listener");
    assert.equal(fake.releaseCalls, 1, "dispose releases the owned subscribe-list stream");
  } finally { corrector.dispose(); }
});
