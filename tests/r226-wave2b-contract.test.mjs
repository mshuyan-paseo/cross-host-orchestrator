import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaseoApi } from "@getpaseo/client";
import { DirectoryFieldValueSchema as RealDirectoryFieldValueSchema } from "@getpaseo/plugin";
import { DirectoryFieldValueSchema as MockDirectoryFieldValueSchema } from "../scripts/ui-structure/sdk-mock.ts";
import contribute from "../index.server.ts";
import { createAgTierCorrector } from "../server/ag-tier-correction.ts";
import { getHostResourcesRpc } from "../shared/host-resources.ts";
import { getOrchestratorViewRpc, setSchedulerControlRpc } from "../shared/scheduler.ts";
import { dshPolicyActionRpc, getDshPolicyViewRpc, syncDshPolicyRpc } from "../shared/dsh-policy.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

const T0 = 1_800_000_000_000;
const flush = async (rounds = 12) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const rootFile = (relativePath) => new URL(`../${relativePath}`, import.meta.url);

function ag(id, tier, labels = { "paseo.parent-agent-id": "root-1" }) {
  return {
    id,
    provider: "antigravity/gemini-4-neon",
    status: "running",
    labels,
    thinkingOptionId: tier,
    effectiveThinkingOptionId: tier,
    metadata: {},
  };
}

/** Discovery/handle double around the REAL @getpaseo/client@0.23.1 PaseoAgentHandle.applyConfig. */
function fakePaseo(initialAgents = []) {
  let discovery = null;
  let discoverySubscribes = 0;
  let discoveryUnsubscribes = 0;
  let releaseCalls = 0;
  const handleSubs = new Map();
  const applyCalls = [];
  const fetchCalls = [];
  let applyFailure = null;
  const daemonClient = {
    getLastServerInfoMessage: () => ({ serverId: "home", label: "本机" }),
    async applyAgentConfig(agentId, config, options) {
      applyCalls.push({ agentId, config: JSON.parse(JSON.stringify(config)), options: JSON.parse(JSON.stringify(options ?? {})) });
      if (applyFailure) throw applyFailure;
      return null;
    },
    async fetchAgent({ agentId }) {
      fetchCalls.push(agentId);
      throw new Error("readBack unavailable");
    },
  };
  const realApi = createPaseoApi(daemonClient);
  const api = {
    hosts: {
      list: async () => ({ self: { serverId: "home", label: "本机" }, hosts: [] }),
      client: async () => { throw new Error("remote client unused"); },
    },
    agents: {
      subscribe(handler) {
        discovery = handler;
        discoverySubscribes += 1;
        return () => {
          discoveryUnsubscribes += 1;
          if (discovery === handler) discovery = null;
        };
      },
      async list(options) {
        assert.equal(options.includeBackground, true);
        assert.deepEqual(options.subscribe, {});
        assert.deepEqual(options.sort, [{ key: "created_at", direction: "asc" }], "R239 baseline pins immutable created_at asc");
        assert.equal(options.page?.limit, 200);
        assert.equal(options.page?.cursor, undefined, "single-page fixture starts at page 1");
        return {
          entries: initialAgents.map((agent) => ({ agent })),
          subscription: { release: async () => { releaseCalls += 1; } },
          pageInfo: { hasMore: false },
          requestId: "r226-list",
        };
      },
      ref(id) {
        return {
          subscribe(handler) {
            if (!handleSubs.has(id)) handleSubs.set(id, new Set());
            handleSubs.get(id).add(handler);
            return () => handleSubs.get(id)?.delete(handler);
          },
          // Production index.server.ts calls ref(agentId) with a string, so the real handle's
          // snapshot cache is empty; applyConfig writes through the daemon then skips readBack.
          applyConfig: (patch, options) => realApi.agents.ref(id).applyConfig(patch, options),
        };
      },
    },
  };
  return {
    api,
    realApi,
    daemonClient,
    applyCalls,
    fetchCalls,
    failNextApply: (error) => { applyFailure = error; },
    clearApplyFailure: () => { applyFailure = null; },
    emit(update) {
      const payload = update?.type === "agent_update" ? update.payload : update;
      if (discovery) discovery(payload);
      for (const handler of [...(handleSubs.get(payload.agent?.id) ?? [])]) handler(payload);
    },
    get handleListenerCount() {
      let count = 0;
      for (const set of handleSubs.values()) count += set.size;
      return count;
    },
    get releaseCalls() { return releaseCalls; },
    get discoverySubscribes() { return discoverySubscribes; },
    get discoveryUnsubscribes() { return discoveryUnsubscribes; },
  };
}

function withTempEnv(dir) {
  const previous = { scheduler: process.env.CHO_SCHEDULER_STATE_DIR, data: process.env.PASEO_PLUGIN_DATA_DIR };
  process.env.CHO_SCHEDULER_STATE_DIR = dir;
  process.env.PASEO_PLUGIN_DATA_DIR = dir;
  return () => {
    if (previous.scheduler === undefined) delete process.env.CHO_SCHEDULER_STATE_DIR;
    else process.env.CHO_SCHEDULER_STATE_DIR = previous.scheduler;
    if (previous.data === undefined) delete process.env.PASEO_PLUGIN_DATA_DIR;
    else process.env.PASEO_PLUGIN_DATA_DIR = previous.data;
  };
}

test("R226 S-A3: official loopback client is retired; index.server wired corrector writes dispatched AG cap through fixed server.paseo.agents.ref(id).applyConfig", async () => {
  assert.equal(existsSync(rootFile("server/ag-tier-official-client.ts")), false, "server/ag-tier-official-client.ts is deleted");
  const indexSource = readFileSync(rootFile("index.server.ts"), "utf8");
  assert.equal(indexSource.includes("ag-tier-official-client"), false);
  assert.equal(indexSource.includes("createOfficialAgTierSetter"), false);
  assert.equal(indexSource.includes("setAgentThinkingOption"), false);
  assert.match(indexSource, /const servicePaseo = requireServerPaseo\(server\)/);
  assert.match(indexSource, /servicePaseo\.agents\.ref\(agentId\)\.applyConfig\(\{ thinkingOptionId \}\)/);
  // No context.paseo capture/call remains in production server modules.
  for (const relativePath of [
    "index.server.ts",
    "server/service-paseo.ts",
    "server/doorbell-scheduler.ts",
    "server/dsh-policy-service.ts",
    "server/dsh-policy-runtime.ts",
    "server/scheduler-lifecycle.ts",
    "server/notification-delivery.ts",
  ]) {
    const source = readFileSync(rootFile(relativePath), "utf8");
    assert.equal(/captureLongLived|captureLegacyRpc|paseoSource|attachPaseo\(paseo/.test(source) && !relativePath.endsWith("ag-tier-correction.ts"), false, `${relativePath} keeps no legacy capture seam`);
  }

  const dir = mkdtempSync(join(tmpdir(), "cho-r226-a4-"));
  const restoreEnv = withTempEnv(dir);
  const fake = fakePaseo([ag("ag-initial", "max")]);
  const hooks = [];
  const settings = {
    read: async () => ({ status: "ready", revision: "1", values: crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "本机主控" }) }),
    subscribe: () => () => {},
  };
  const server = {
    paseo: fake.api,
    registerSettings: () => settings,
    addHook: (name, handler) => {
      const entry = { name, handler };
      hooks.push(entry);
      return () => {
        const index = hooks.indexOf(entry);
        if (index !== -1) hooks.splice(index, 1);
      };
    },
    handle: () => {},
  };
  let cleanup;
  try {
    cleanup = contribute(server);
    assert.equal(fake.applyCalls.length, 0, "no background correction before the plugin lifecycle opens a session");
    const open = hooks.find((hook) => hook.name === "agent.open.before");
    assert.ok(open);
    await open.handler(
      { request: { agentId: "controller-root", provider: "claude", background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], capabilities: { tools: false, appendSystemPrompt: false } } },
      { paseo: new Proxy({}, { get() { throw new Error("hook context.paseo must not be touched by correction"); } }) },
    );
    for (let i = 0; i < 40 && fake.applyCalls.length === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(fake.applyCalls, [{ agentId: "ag-initial", config: { thinkingOptionId: "high" }, options: {} }], "initial dispatched AG xhigh/max snapshot is corrected via applyConfig({thinkingOptionId:'high'})");
    // Live escalation arrives through the official agent_update subscription; same fixed path writes it back.
    fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: ag("ag-live", "xhigh") } });
    await flush();
    assert.deepEqual(fake.applyCalls.at(-1), { agentId: "ag-live", config: { thinkingOptionId: "high" }, options: {} });
    assert.equal(fake.applyCalls.length, 2);
    // Manual/top-level and non-AG sessions never invoke the setter.
    fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: ag("manual-ag", "max", {}) } });
    fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: { ...ag("other-provider", "max", { "paseo.parent-agent-id": "root-1" }), provider: "claude/opus" } } });
    await flush();
    assert.equal(fake.applyCalls.length, 2);
    assert.equal(fake.handleListenerCount, 0, "R239: no per-session PaseoAgentHandle.subscribe listeners are registered");
    assert.equal(fake.discoverySubscribes, 1, "one single-flight global agents.subscribe listener covers all observed AG sessions");
  } finally {
    try { cleanup?.(); } catch {}
    restoreEnv();
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(fake.releaseCalls >= 1, true, "cleanup released the owned list subscription");
  assert.equal(fake.discoveryUnsubscribes >= 1, true);
  assert.equal(fake.handleListenerCount, 0, "no per-session handle subscriptions existed to leak after cleanup");
});

test("R226 S-A3 faithful client contract: real 0.23.1 applyConfig sends {thinkingOptionId}; snapshot readBack failure is swallowed and never negates the successful write", async () => {
  const calls = [];
  const api = createPaseoApi({
    getLastServerInfoMessage: () => ({ serverId: "home" }),
    async applyAgentConfig(agentId, config, options) {
      calls.push({ op: "apply", agentId, config: JSON.parse(JSON.stringify(config)), options: JSON.parse(JSON.stringify(options ?? {})) });
      return { code: "provider_notice" };
    },
    async fetchAgent({ agentId }) {
      calls.push({ op: "fetch", agentId });
      throw new Error("target is projectless / readback unavailable");
    },
  });
  // Production style: ref(string) has no cached snapshot, so readBackSnapshot returns immediately.
  const stringResult = await api.agents.ref("ag-string").applyConfig({ thinkingOptionId: "high" });
  assert.deepEqual(stringResult, { notice: { code: "provider_notice" } });
  assert.deepEqual(calls, [{ op: "apply", agentId: "ag-string", config: { thinkingOptionId: "high" }, options: {} }]);
  // Snapshot handle: fetchAgent throws after the write; real client catches readBack errors and resolves success.
  calls.length = 0;
  const snapshotResult = await api.agents.ref({ id: "ag-snapshot", provider: "antigravity" }).applyConfig({ thinkingOptionId: "high" });
  assert.deepEqual(snapshotResult, { notice: { code: "provider_notice" } });
  assert.deepEqual(calls, [
    { op: "apply", agentId: "ag-snapshot", config: { thinkingOptionId: "high" }, options: {} },
    { op: "fetch", agentId: "ag-snapshot" },
  ]);
});

test("R226 S-A3 error handling: rejected applyConfig is logged by error name only, never counted as corrected, and a later rise retries", async () => {
  const fake = fakePaseo([ag("ag-initial", "max")]);
  const logs = [];
  const corrected = [];
  const calls = [];
  let fail = true;
  const corrector = createAgTierCorrector({
    now: () => T0,
    log: (line) => logs.push(line),
    setThinkingOption: async (id, tier) => {
      calls.push({ id, tier });
      if (fail) throw new Error("provider secret upstream body must not be logged");
    },
    onCorrected: (id, at) => corrected.push({ id, at }),
  });
  try {
    await corrector.attachPaseo(fake.api);
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(corrected.length, 0, "failed setter never increments correction count");
    assert.match(logs.at(-1), /auto-correction failed for dispatched antigravity agent ag-initial: Error$/);
    assert.equal(logs.at(-1).includes("secret upstream body"), false, "raw provider error text is not logged");
    fail = false;
    fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: ag("ag-initial", "high") } });
    await flush();
    fake.emit({ type: "agent_update", payload: { kind: "upsert", agent: ag("ag-initial", "xhigh") } });
    await flush();
    assert.equal(calls.length, 2, "after the host confirms high, a fresh rise retries the setter");
    assert.deepEqual(calls.at(-1), { id: "ag-initial", tier: "high" });
    assert.equal(corrected.length, 1);
    assert.match(logs.at(-1), /corrected dispatched antigravity agent ag-initial: thinking option xhigh -> high/);
  } finally {
    corrector.dispose();
  }
});

test("R226 permissions: every management RPC explicitly declares daemon.manage with no wider or implicit boundary", async () => {
  const expected = [
    ["cross-host-orchestrator.get-orchestrator-view", getOrchestratorViewRpc],
    ["cross-host-orchestrator.set-scheduler-control", setSchedulerControlRpc],
    ["cross-host-orchestrator.get-host-resources", getHostResourcesRpc],
    ["cross-host-orchestrator.get-dsh-policy-view", getDshPolicyViewRpc],
    ["cross-host-orchestrator.sync-dsh-policy", syncDshPolicyRpc],
    ["cross-host-orchestrator.dsh-policy-action", dshPolicyActionRpc],
  ];
  for (const [name, contract] of expected) {
    assert.equal(contract.name, name);
    assert.deepEqual(contract.permissions, ["daemon.manage"], `${name} explicitly requires daemon.manage`);
  }
  for (const relativePath of ["shared/scheduler.ts", "shared/host-resources.ts", "shared/dsh-policy.ts"]) {
    const source = readFileSync(rootFile(relativePath), "utf8");
    const definitions = [...source.matchAll(/define(?:Rpc|Subscription)\(\{[\s\S]*?\n\}\);/g)].map((match) => match[0]);
    assert.ok(definitions.length > 0, `${relativePath} has RPC contracts`);
    for (const definition of definitions) {
      assert.match(definition, /permissions:\s*\["daemon\.manage"\]/, `${relativePath} contract declares explicit daemon.manage`);
      assert.equal(/permissions:\s*\[[^\]]*"(?:daemon\.read|workspace\.read|workspace\.write|access\.manage)"/.test(definition), false, "no other/wider permission is declared");
    }
  }
});

test("R226 sdk-mock: DirectoryFieldValueSchema is behaviorally identical to @getpaseo/plugin@0.23.1", () => {
  const samples = [
    { mode: "managed" },
    { mode: "custom", path: "  D:\\workspace  " },
    { mode: "custom", path: "   " },
    { mode: "custom" },
    { mode: "other", path: "D:\\workspace" },
    { mode: "managed", path: "extra" },
  ];
  for (const sample of samples) {
    const real = RealDirectoryFieldValueSchema.safeParse(sample);
    const mock = MockDirectoryFieldValueSchema.safeParse(sample);
    assert.equal(mock.success, real.success, `success parity for ${JSON.stringify(sample)}`);
    if (real.success && mock.success) assert.deepEqual(mock.data, real.data, `parsed value parity for ${JSON.stringify(sample)}`);
  }
});
