import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * R202 rework #1 — independent adversarial review regressions:
 *   M1 reset epoch vs in-flight absent probe
 *   M2 strict innermost-error classifier (other plugins / transient errors never misclassified)
 *   M3 client runtime API v3 hot-upgrade replacement
 *   M4 invalidate() epoch guard: late scans never pollute cache/lastRaw/observationMemory
 *   S1 whole-round refresh completion token (no per-host serial orchestrator refresh)
 *   S2 control-pending read-only write-back gate
 *   S3 getDshPolicyViewRpc accepts undefined input
 *   S4 mixed-version fallback: forceRefresh:false -> retry {} once on old server validation error
 *   S5 explicit fresh never hitchhikes an existing non-fresh in-flight scan
 */

const T0 = 1_900_000_000_000;
const LOCAL = "pc-local";
const COMPANY = "pc-company";
const FACTS_METHOD = "dsh-orchestrator.get-supplier-failure-facts";

const loadScheduler = async () => await import("../server/doorbell-scheduler.ts");
const loadHostLoad = async () => await import("../server/host-load.ts");
const loadStore = async () => await import("../client/host-resources-store.ts");
const loadPool = async () => await import("../client/host-resources-pool.ts");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

const macrotask = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function facts(serverId, label, overrides = {}) {
  return {
    serverId,
    hostname: `${label}-host`,
    platform: "win32",
    cpuCores: 8,
    cpuUsageRatio: 0.1,
    cpuUsedCores: 0.8,
    cpuPercent: 10,
    cpuReady: true,
    totalMemMB: 65536,
    availMemMB: 40000,
    usedMemMB: 25536,
    memUsageRatio: 25536 / 65536,
    memPercent: 39,
    containerCapped: false,
    capacityState: "open",
    cpuAvg60s: 0.1,
    runningCount: 0,
    dshRunningCount: 0,
    sampledAt: T0,
    ...overrides,
  };
}

/* ================================================================================================ */
/* M1 — resetFactsProbeBackoff must win against a stale in-flight absent probe                      */
/* ================================================================================================ */

function factRow(supplierId, extra = {}) {
  return {
    canonicalSupplierId: supplierId.trim().toLowerCase(),
    supplierId,
    lastSuccessAt: extra.lastSuccessAt ?? null,
    activeFailure: extra.activeFailure ?? null,
  };
}

function factsPayload(rows) {
  return { generatedAt: T0, suppliers: rows };
}

async function makePolicyHarness(options = {}) {
  const { createDshPolicyService } = await import("../server/dsh-policy-service.ts");
  const clock = {
    now: options.now ?? T0,
    set(next) { this.now = next; },
    advance(ms) { this.now += ms; },
  };
  const calls = [];
  const handlers = options.handlers ?? {};
  const reader = {
    calls,
    count(serverId) { return calls.filter((call) => call.serverId === serverId).length; },
    async invoke(serverId, pluginId, method, input = {}, callOptions = {}) {
      calls.push({ serverId, pluginId, method, input, timeoutMs: callOptions.timeoutMs });
      const handler = handlers[`${serverId}|${method}`] ?? handlers[method];
      if (!handler) throw new Error(`no fake handler for ${method}`);
      const value = typeof handler === "function" ? await handler({ serverId, pluginId, method, input, options: callOptions, calls }) : handler;
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    },
  };
  const selfId = options.selfId ?? "cage";
  const hosts = options.hosts ?? [];
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: selfId, label: "本机主控" },
        hosts: hosts.map((host) => ({ status: "online", enabled: true, label: host.label ?? host.serverId, ...host })),
      }),
      client: async () => { throw new Error("not used"); },
    },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };
  const targetHosts = options.targetHosts ?? hosts.map((host) => ({
    label: host.label ?? host.serverId,
    serverId: host.serverId,
    os: "linux",
    hostname: "",
    dshPermissionNote: "",
    fallbackProjectDir: "",
  }));
  const dataDir = mkdtempSync(join(tmpdir(), "cho-r202-r1-"));
  const logs = [];
  const service = createDshPolicyService({
    getSettings: () => ({ targetHosts }),
    getRole: () => "controller",
    hostFactsReader: reader,
    now: () => clock.now,
    dataDir,
    authorityServerId: options.authorityServerId ?? selfId,
    autoStart: false,
    log: (line) => logs.push(line),
    ...(options.serviceOptions ?? {}),
  });
  service.attachPaseo(paseo);
  return {
    service,
    clock,
    calls,
    reader,
    logs,
    dispose() {
      service.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("R202-r1 M1: resetFactsProbeBackoff epoch aborts a stale in-flight absent probe and the next pass probes immediately", async () => {
  const oldProbe = deferred();
  let cageCalls = 0;
  let oldSettled = false;
  const h = await makePolicyHarness({
    selfId: "cage",
    authorityServerId: "cage",
    hosts: [{ serverId: "win1", label: "公司-pc" }],
    handlers: {
      [`cage|${FACTS_METHOD}`]: async () => {
        cageCalls += 1;
        if (cageCalls === 1) return await oldProbe.promise;
        return factsPayload([factRow("tokenplan", { lastSuccessAt: T0 })]);
      },
      [`win1|${FACTS_METHOD}`]: factsPayload([factRow("tokenplan", { lastSuccessAt: T0 - 100 })]),
    },
    serviceOptions: { pluginAbsentBackoffMs: 10 * 60_000 },
  });
  try {
    const first = h.service.refreshFacts();
    for (let i = 0; i < 40 && h.reader.count("cage") < 1; i += 1) await macrotask(1);
    assert.equal(h.reader.count("cage"), 1, "precondition: the old probe is in flight");

    // Settings change while the old probe is still pending.
    h.service.resetFactsProbeBackoff();
    h.clock.advance(1_000);
    const second = h.service.refreshFacts();
    let secondStarted = false;
    for (let i = 0; i < 40; i += 1) {
      await macrotask(1);
      if (h.reader.count("cage") >= 2) { secondStarted = true; break; }
    }
    // The stale old probe now fails with the exact absent-plugin error. It must not re-insert the
    // long cooldown nor overwrite the fresh post-reset host state.
    oldSettled = true;
    oldProbe.reject(new Error("Plugin is not available: dsh-orchestrator"));
    await Promise.allSettled([first, second]);

    assert.equal(secondStarted, true, "the next pass after reset starts immediately instead of joining the stale probe");
    assert.equal(h.reader.count("cage"), 2);
    const cage = h.service.getView().facts.hosts.find((host) => host.serverId === "cage");
    assert.equal(cage.status, "ok", "the post-reset success survives the late old failure");
    assert.equal(cage.everReported, true);

    // A normal pass 15s later still probes immediately (no resurrected cooldown from the old failure).
    h.clock.advance(15_000);
    await h.service.refreshFacts();
    assert.equal(h.reader.count("cage"), 3, "the old in-flight failure did not re-arm absentProbeBackoff");
  } finally {
    if (!oldSettled) oldProbe.reject(new Error("cleanup"));
    h.dispose();
  }
});

/* ================================================================================================ */
/* M2 — classifier must inspect innermost error, reject other plugins and transient transport errors */
/* ================================================================================================ */

test("R202-r1 M2: absence classifier rejects other plugins, generic codes and transient faults while keeping anchored dsh-orchestrator absence", async () => {
  const mod = await import("../server/dsh-policy-facts.ts");
  const classify = mod.isDshOrchestratorAbsentError;
  assert.equal(typeof classify, "function");
  const err = (message, extra = {}) => Object.assign(new Error(message), extra);
  const daemon = (message, code) => Object.assign(new Error(message), { name: "DaemonRpcError", code });

  // Adversarial counterexamples required by the review — all MUST be false.
  assert.equal(classify(daemon("Plugin is not available: session-workbench", "PLUGIN_NOT_AVAILABLE")), false, "other plugin + generic code must not be classified as dsh absence");
  assert.equal(classify(err("dsh-orchestrator facts probe failed: Plugin is not available: session-workbench")), false, "outer dsh-orchestrator wrapper context must not mislead the classifier");
  assert.equal(classify(err("dsh-orchestrator is unavailable: request timed out after 4000ms")), false, "timeout wrapped in dsh-orchestrator context is transient");
  assert.equal(classify({ message: "session-workbench", code: "PLUGIN_DISABLED" }), false);
  assert.equal(classify(err("whatever", { code: "PLUGIN_NOT_AVAILABLE" })), false, "generic code alone is never enough");
  assert.equal(classify(err("whatever", { code: "PLUGIN_DISABLED" })), false, "generic disabled code alone is never enough");
  assert.equal(classify(err("Plugin is not available: dsh-orchestrator request timed out after 4000ms")), false, "transient error wins even when dsh is named");
  assert.equal(classify(err("dsh-orchestrator: WebSocket closed unexpectedly")), false);
  assert.equal(classify(err("dsh-orchestrator plugin unreachable")), false);
  assert.equal(classify(err("dsh-orchestrator: socket hang up")), false);
  assert.equal(classify(err("dsh-orchestrator: ECONNRESET")), false);
  assert.equal(classify(err("dsh-orchestrator: ECONNREFUSED")), false);
  assert.equal(classify(err("Plugin is not available: some-other-plugin")), false);
  assert.equal(classify(err("no fake handler for dsh-orchestrator.get-supplier-failure-facts")), false);
  assert.equal(classify(err("session-workbench plugin is disabled")), false);

  // Wrapper/cause handling: the innermost original error is authoritative.
  const wrappedOther = err("dsh-orchestrator facts probe failed", { cause: err("Plugin is not available: session-workbench", { code: "PLUGIN_NOT_AVAILABLE" }) });
  assert.equal(classify(wrappedOther), false, "outer wrapper saying dsh-orchestrator does not override inner session-workbench");
  const wrappedDsh = err("facts probe failed", { cause: err("Plugin is not available: dsh-orchestrator") });
  assert.equal(classify(wrappedDsh), true, "innermost dsh-orchestrator absence is recognized through a generic wrapper");
  const wrappedTimeout = err("dsh-orchestrator facts probe failed", { cause: err("request timed out after 4000ms") });
  assert.equal(classify(wrappedTimeout), false);

  // Positive anchored forms that must remain true.
  assert.equal(classify(err("Plugin is not available: dsh-orchestrator")), true);
  assert.equal(classify(err("Plugin is not available: dsh-orchestrator requestType=plugin.rpc.invoke.request")), true);
  assert.equal(classify(err("plugin dsh-orchestrator is not installed")), true);
  assert.equal(classify(err("dsh-orchestrator is not enabled")), true);
  assert.equal(classify(err("unknown method get-supplier-failure-facts")), true);
  assert.equal(classify(err("unknown rpc dsh-orchestrator.get-supplier-failure-facts")), true);
  assert.equal(classify(err("Method not found: dsh-orchestrator.get-supplier-failure-facts")), true);
  assert.equal(classify(err("dsh-orchestrator facts probe failed: Plugin is not available: dsh-orchestrator")), true);
  assert.equal(classify({ message: "Plugin is not available: dsh-orchestrator", code: "PLUGIN_NOT_AVAILABLE" }), true);
  // Rework #2 M1: generic code fallback additionally requires an anchored explicit absence
  // predicate in the original message; a bare identity is no longer sufficient.
  assert.equal(classify({ message: "dsh-orchestrator", code: "PLUGIN_DISABLED" }), false, "generic code without an anchored absence predicate is not enough");
  assert.equal(classify(null), false);
  assert.equal(classify("Plugin is not available: dsh-orchestrator"), true);
});

/* ================================================================================================ */
/* M3 — runtime API version bump to 3 so v0.13.0 (apiVersion=2) singleton is replaced on hot update    */
/* ================================================================================================ */

test("R202-r1 M3: HOST_RESOURCES_RUNTIME_API_VERSION=3 rejects and migrates a complete old apiVersion=2 runtime", async () => {
  const mod = await loadStore();
  assert.equal(mod.HOST_RESOURCES_RUNTIME_API_VERSION, 3, "R202 rework requires the new runtime contract version");
  const root = {};
  let oldDisposeCalls = 0;
  let oldRefreshCalls = 0;
  const old = { apiVersion: 2, intervalSec: 15, collapsed: false };
  for (const method of mod.REQUIRED_RUNTIME_METHODS) {
    old[method] = method === "dispose"
      ? () => { oldDisposeCalls += 1; }
      : method === "refreshOrchestratorView"
        ? async () => { oldRefreshCalls += 1; }
        : () => {};
  }
  root[mod.HOST_RESOURCES_RUNTIME_KEY] = old;
  const runtime = mod.getSharedHostResourcesRuntime({ root });
  try {
    assert.notEqual(runtime, old, "a complete apiVersion=2 instance from v0.13.0 must be replaced, not reused");
    assert.equal(root[mod.HOST_RESOURCES_RUNTIME_KEY], runtime);
    assert.equal(runtime.apiVersion, 3);
    assert.equal(oldDisposeCalls, 1, "the old runtime is disposed exactly once during migration");
    assert.equal(oldRefreshCalls, 0);
    assert.equal(runtime.intervalSec, 15, "preferences survive the contract upgrade");
    assert.equal(runtime.collapsed, false);
    assert.equal(Object.prototype.hasOwnProperty.call(runtime, "orchestratorInFlight"), true, "replacement carries the R202 single-flight state");
    assert.equal(runtime.orchestratorInFlight, null);
    assert.equal(mod.getSharedHostResourcesRuntime({ root }), runtime, "the new v3 runtime is reused afterwards");
  } finally {
    runtime.dispose();
  }
});

/* ================================================================================================ */
/* M4 — invalidate() epoch guard: stale scans must not write cache/lastRaw/observationMemory          */
/* ================================================================================================ */

function plainPaseo(options = {}) {
  const selfId = options.selfId ?? LOCAL;
  const targetHosts = options.targets ?? [];
  const offline = new Set(options.offline ?? []);
  return {
    hosts: {
      list: async () => ({
        self: { serverId: selfId, label: "本机主控" },
        hosts: targetHosts.map((target) => ({
          serverId: target.serverId,
          label: target.label,
          enabled: true,
          status: offline.has(target.serverId) ? "offline" : "online",
        })),
      }),
      client: async () => ({ agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) }, dispose: async () => {} }),
    },
    agents: {
      list: options.agentsList ?? (async () => ({ entries: [], pageInfo: { hasMore: false } })),
    },
  };
}

test("R202-r1 M4: a scan that settles after invalidate() never pollutes cache, lastRaw or observationMemory for the next caller", async () => {
  const loadMod = await loadHostLoad();
  const { crossHostOrchestratorSettingsSchema } = await import("../shared/settings.ts");
  const clock = { now: T0 };
  const targets = [{ label: "本机主控", serverId: LOCAL, os: "windows" }];
  const settings = crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "本机主控", targetHosts: targets });
  const oldAgents = [0, 1, 2].map((i) => ({
    id: `stale-${i}`,
    status: "running",
    provider: "claude",
    labels: { "paseo.task-weight": "heavy" },
    createdAt: new Date(T0 - 5_000).toISOString(),
    updatedAt: new Date(T0 - 1_000).toISOString(),
  }));
  const newAgents = [];
  let listCalls = 0;
  const paseo = plainPaseo({
    targets,
    agentsList: async () => {
      listCalls += 1;
      const entries = listCalls === 1 ? oldAgents : newAgents;
      return { entries: entries.map((agent) => ({ agent })), pageInfo: { hasMore: false } };
    },
  });
  const oldGate = deferred();
  let reads = 0;
  const service = loadMod.createHostLoadService({
    getSettings: () => settings,
    now: () => clock.now,
    perHostTimeoutMs: 5_000,
    overallTimeoutMs: 8_000,
    readHostFacts: async ({ serverId }) => {
      reads += 1;
      if (reads === 1) return await oldGate.promise;
      return {
        ...facts(serverId, "本机主控", {
          runningCount: 0,
          dshRunningCount: 0,
          cpuAvg60s: 0.1,
          cpuUsageRatio: 0.1,
          cpuPercent: 10,
          availMemMB: 40_000,
          usedMemMB: 25_536,
          totalMemMB: 65_536,
          memPercent: 39,
          sampledAt: clock.now,
        }),
      };
    },
  });
  try {
    const staleCall = service.getSnapshot(paseo, { taskWeight: "heavy" });
    for (let i = 0; i < 40 && reads < 1; i += 1) await macrotask(1);
    assert.equal(reads, 1, "precondition: old scan is in flight");
    assert.equal(listCalls, 1);

    // Settings invalidated while the old scan is pending; the next scan reports healthy idle facts.
    service.invalidate();
    const freshSnap = await service.getSnapshot(paseo, { taskWeight: "heavy" });
    assert.equal(freshSnap.hosts[0].status, "ok");
    assert.equal(freshSnap.hosts[0].runningCount, 0);
    assert.equal(freshSnap.hosts[0].admitted, true);
    const memoryAfterFresh = JSON.stringify(service.getObservationMemory());

    // The stale scan resolves later with old busy/overloaded facts.
    oldGate.resolve({
      ...facts(LOCAL, "本机主控", {
        runningCount: 3,
        dshRunningCount: 0,
        cpuAvg60s: 0.9,
        cpuUsageRatio: 0.9,
        cpuPercent: 90,
        availMemMB: 1_500,
        usedMemMB: 31_268,
        totalMemMB: 32_768,
        memPercent: 95,
        sampledAt: clock.now,
      }),
    });
    const staleSnap = await staleCall;
    assert.equal(staleSnap.hosts[0].runningCount, 3, "the stale caller still gets its own raw result");

    assert.equal(JSON.stringify(service.getObservationMemory()), memoryAfterFresh, "stale scan must not mutate observationMemory");
    const claim = service.tryClaimDispatch(LOCAL, "heavy");
    assert.equal(claim.granted, true, `stale lastRaw must not poison claim for the fresh idle host: ${claim.reason}`);
    // The warm cache still holds the fresh scan, not the stale one.
    const cached = await service.getSnapshot(paseo, { taskWeight: "heavy" });
    assert.equal(cached.hosts[0].runningCount, 0, "late stale scan never overwrote the fresh cache");
    assert.equal(reads, 2, "cached read used the fresh scan without another facts read");
  } finally {
    oldGate.resolve(facts(LOCAL, "本机主控", { runningCount: 0, sampledAt: T0 }));
    service.dispose();
  }
});

/* ================================================================================================ */
/* S1 — whole-round refresh token, no per-host serial orchestrator refresh                           */
/* ================================================================================================ */

test("R202-r1 S1: refreshCompletedSeq increments once only when the whole resource refresh settles; UI effects depend on that round token", async () => {
  const store = await loadStore();
  const pool = await loadPool();
  const root = {};
  const ids = ["h1", "h2", "h3"];
  const gates = ids.map(() => deferred());
  const registrations = ids.map((id, index) => pool.registerHostResourcesExecutor(async () => await gates[index].promise, root));
  registrations.forEach((registration, index) => registration.setServerId(ids[index]));
  const controller = new store.HostResourcesController({ root, timeoutMs: 5_000, now: () => 1_000 });
  try {
    controller.setHosts(ids.map((id) => ({ serverId: id, label: id.toUpperCase(), status: "online" })));
    assert.equal(controller.getState().refreshCompletedSeq, 0, "initial round token is zero");
    const round = controller.refresh();
    await macrotask(1);
    gates[0].resolve(facts("h1", "H1"));
    await macrotask(2);
    assert.equal(controller.getState().hosts.find((host) => host.serverId === "h1")?.status, "ready");
    assert.equal(controller.getState().lastUpdatedAt, 1_000, "legacy per-host timestamp still updates for compatibility");
    assert.equal(controller.getState().refreshCompletedSeq, 0, "one host result must not advance the whole-round token");
    gates[1].resolve(facts("h2", "H2"));
    await macrotask(2);
    assert.equal(controller.getState().refreshCompletedSeq, 0, "two of three hosts must not advance the whole-round token");
    gates[2].resolve(facts("h3", "H3"));
    await round;
    assert.equal(controller.getState().refreshCompletedSeq, 1, "settling the whole round increments exactly once");
    await controller.refresh();
    assert.equal(controller.getState().refreshCompletedSeq, 2, "each completed round increments once");

    const tsx = readFileSync(new URL("../client/host-resources.tsx", import.meta.url), "utf8");
    const tokenDependents = tsx.match(/\},\s*\[resources\.refreshCompletedSeq\]\);/g) ?? [];
    assert.equal(tokenDependents.length, 3, "sidebar bar, capacity list and mobile bar all depend on the whole-round token");
    assert.equal(/\},\s*\[resources\.lastUpdatedAt\]\);/.test(tsx), false, "orchestrator view refresh effects no longer fire per host result");
  } finally {
    controller.dispose();
    for (const registration of registrations) registration.unregister();
  }
});

/* ================================================================================================ */
/* S2 — control pending gates read-only write-back                                                   */
/* ================================================================================================ */

function clientView(paused, summaryLine) {
  return {
    version: 1,
    role: "controller",
    generatedAt: new Date(T0).toISOString(),
    doorbellPaused: paused,
    summaryLine,
    hosts: [],
    doorbells: [],
  };
}

test("R202-r1 S2: a read-only refresh settling while controlScheduler is pending cannot overwrite state; control result wins", async () => {
  const store = await loadStore();
  const pool = await loadPool();
  const root = {};
  let viewHandler = async () => clientView(false, "seed");
  const controlGate = deferred();
  const registration = pool.registerHostResourcesExecutor(async () => ({}), root, {
    invokeView: async () => await viewHandler(),
    invokeControl: async () => await controlGate.promise,
  });
  registration.setServerId("srv-home");
  const controller = new store.HostResourcesController({ root, timeoutMs: 2_000 });
  try {
    await controller.refreshOrchestratorView();
    assert.equal(controller.getState().orchestratorView.summaryLine, "seed");

    const controlP = controller.controlScheduler({ action: "set_paused", paused: true });
    await tick();
    assert.equal(controller.getState().orchestratorControlPending, true);
    const readGate = deferred();
    viewHandler = async () => await readGate.promise;
    const readP = controller.refreshOrchestratorView();
    await tick();
    readGate.resolve(clientView(false, "stale read during control"));
    await readP;
    assert.equal(controller.getState().orchestratorView.summaryLine, "seed", "read-only result is gated while control is pending");
    assert.equal(controller.getState().orchestratorView.doorbellPaused, false);
    assert.equal(controller.getState().orchestratorControlPending, true);
    assert.equal(controller.getState().orchestratorLoading, false, "gated read clears its own loading flag");

    controlGate.resolve(clientView(true, "control authoritative"));
    assert.equal(await controlP, true);
    assert.equal(controller.getState().orchestratorView.summaryLine, "control authoritative");
    assert.equal(controller.getState().orchestratorView.doorbellPaused, true);
    assert.equal(controller.getState().orchestratorControlPending, false);
  } finally {
    controlGate.resolve(clientView(true, "cleanup"));
    controller.dispose();
    registration.unregister();
  }
});

/* ================================================================================================ */
/* S3 + S4 — undefined RPC input and mixed-version forceRefresh fallback                             */
/* ================================================================================================ */

test("R202-r1 S3: getDshPolicyViewRpc input accepts undefined/empty/optional forceRefresh but stays strict", async () => {
  const policy = await import("../shared/dsh-policy.ts");
  const undefinedParsed = policy.getDshPolicyViewRpc.input.safeParse(undefined);
  assert.equal(undefinedParsed.success, true, "undefined input is normalized by the schema default");
  assert.deepEqual(undefinedParsed.data, {});
  assert.equal(policy.getDshPolicyViewRpc.input.safeParse({}).success, true);
  assert.equal(policy.getDshPolicyViewRpc.input.safeParse({ forceRefresh: false }).success, true);
  assert.equal(policy.getDshPolicyViewRpc.input.safeParse({ forceRefresh: true }).success, true);
  assert.equal(policy.getDshPolicyViewRpc.input.safeParse({ forceRefresh: "yes" }).success, false);
  assert.equal(policy.getDshPolicyViewRpc.input.safeParse({ extra: 1 }).success, false);
  assert.equal(policy.getDshPolicyViewRpc.input.safeParse(null).success, false);
});

test("R202-r1 S4: background forceRefresh:false call falls back to legacy {} exactly once only on old-server validation rejection", async () => {
  const pool = await loadPool();
  const callCompat = pool.callDshPolicyViewCompat;
  assert.equal(typeof callCompat, "function", "client exposes the mixed-version DSH policy view caller");
  const view = clientView(false, "policy");

  // Old v0.13.0 server: strict {} rejects unknown forceRefresh -> retry once with {}.
  const legacyCalls = [];
  const legacyResult = await callCompat(async (input) => {
    legacyCalls.push(input);
    if (legacyCalls.length === 1) throw new Error('Invalid input: Unrecognized key(s) in object: "forceRefresh"');
    return view;
  }, { forceRefresh: false });
  assert.equal(legacyResult, view);
  assert.deepEqual(legacyCalls, [{ forceRefresh: false }, {}]);

  // New server: background request succeeds on the first call, no fallback.
  const newCalls = [];
  await callCompat(async (input) => { newCalls.push(input); return view; }, { forceRefresh: false });
  assert.deepEqual(newCalls, [{ forceRefresh: false }]);

  // Manual/initial calls keep legacy {} payloads (no forceRefresh field).
  const manualCalls = [];
  await callCompat(async (input) => { manualCalls.push(input); return view; });
  await callCompat(async (input) => { manualCalls.push(input); return view; }, { forceRefresh: true });
  assert.deepEqual(manualCalls, [{}, {}]);

  // Non-validation/transport failures must never be retried.
  for (const error of [
    new Error("Invalid input: something else"),
    new Error("forceRefresh request timed out after 4000ms"),
    new Error("WebSocket closed unexpectedly"),
  ]) {
    let calls = 0;
    await assert.rejects(async () => await callCompat(async () => { calls += 1; throw error; }, { forceRefresh: false }), (thrown) => thrown === error);
    assert.equal(calls, 1, `no fallback for non-legacy error: ${error.message}`);
  }

  // A second failure after the fallback is surfaced (at most one retry).
  let attempts = 0;
  await assert.rejects(async () => await callCompat(async () => {
    attempts += 1;
    throw new Error('ZodError: Unrecognized key: "forceRefresh"');
  }, { forceRefresh: false }), /Unrecognized key/);
  assert.equal(attempts, 2);
});

/* ================================================================================================ */
/* S5 — fresh:true always starts its own scan, never hitchhikes an existing non-fresh in-flight scan  */
/* ================================================================================================ */

test("R202-r1 S5: explicit fresh bypasses an existing non-fresh in-flight scan and the superseded stale scan cannot overwrite the newer cache", async () => {
  const loadMod = await loadHostLoad();
  const { crossHostOrchestratorSettingsSchema } = await import("../shared/settings.ts");
  const clock = { now: T0 };
  const targets = [{ label: "本机主控", serverId: LOCAL, os: "windows" }];
  const settings = crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "本机主控", targetHosts: targets });
  const paseo = plainPaseo({ targets });
  const staleGate = deferred();
  const freshGate = deferred();
  let reads = 0;
  const service = loadMod.createHostLoadService({
    getSettings: () => settings,
    now: () => clock.now,
    perHostTimeoutMs: 5_000,
    overallTimeoutMs: 8_000,
    readHostFacts: async ({ serverId }) => {
      reads += 1;
      if (reads === 1) return await staleGate.promise;
      return await freshGate.promise;
    },
  });
  try {
    const nonFresh = service.getSnapshot(paseo, { taskWeight: "heavy" });
    for (let i = 0; i < 40 && reads < 1; i += 1) await macrotask(1);
    assert.equal(reads, 1, "precondition: non-fresh scan is in flight");
    const fresh = service.getSnapshot(paseo, { fresh: true, taskWeight: "heavy" });
    let freshStarted = false;
    for (let i = 0; i < 40; i += 1) {
      await macrotask(1);
      if (reads >= 2) { freshStarted = true; break; }
    }
    // Resolve the newer fresh scan first, then the superseded non-fresh scan.
    freshGate.resolve({ ...facts(LOCAL, "本机主控", { runningCount: 0, sampledAt: clock.now }) });
    staleGate.resolve({ ...facts(LOCAL, "本机主控", { runningCount: 3, sampledAt: clock.now }) });
    const [freshSnap, staleSnap] = await Promise.all([fresh, nonFresh]);
    assert.equal(freshStarted, true, "fresh:true must launch an independent scan instead of joining the old inflight target");
    assert.equal(reads, 2);
    assert.equal(freshSnap.hosts[0].runningCount, 0);
    assert.equal(staleSnap.hosts[0].runningCount, 3, "the superseded caller still receives its own scan result");
    const cached = await service.getSnapshot(paseo, { taskWeight: "heavy" });
    assert.equal(cached.hosts[0].runningCount, 0, "the newer fresh result owns the shared cache; the superseded scan must not overwrite it");
    assert.equal(reads, 2, "read-only follow-up reuses the newer fresh cache");
  } finally {
    staleGate.resolve(facts(LOCAL, "本机主控", { sampledAt: T0 }));
    freshGate.resolve(facts(LOCAL, "本机主控", { sampledAt: T0 }));
    service.dispose();
  }
});
