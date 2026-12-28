import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * R202 rework #2 — final minimal closure (REVIEW-R202-R2):
 *   R202-R2-M1: classifier natural absence phrases (no false negatives) + transient/overload/startup
 *               words and generic-code-without-anchored-predicate (no false positives)
 *   R202-R2-S1: passSeq prevents a delayed same-epoch background pass from overwriting a manual recovery
 *   R202-R2-S2: S4 mixed-version retry ignores errors mixing validation words with transient transport words
 */

const T0 = 1_900_000_000_000;
const FACTS_METHOD = "dsh-orchestrator.get-supplier-failure-facts";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const macrotask = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/* ================================================================================================ */
/* R202-R2-M1 — natural absence phrases must be recognized                                          */
/* ================================================================================================ */

test("R202-r2 M1a: natural anchored dsh-orchestrator absence phrases are true (no false negatives)", async () => {
  const { isDshOrchestratorAbsentError: classify } = await import("../server/dsh-policy-facts.ts");
  const err = (message, extra = {}) => Object.assign(new Error(message), extra);
  const truePhrases = [
    "dsh-orchestrator plugin is not installed",
    "dsh-orchestrator plugin is not available",
    "dsh-orchestrator plugin is unavailable",
    "dsh-orchestrator plugin is disabled",
    "The dsh-orchestrator plugin is not installed",
    "The dsh-orchestrator plugin is not available",
    "dsh-orchestrator: not installed",
    "dsh-orchestrator: plugin not available",
    "dsh-orchestrator: plugin unavailable",
    "Plugin is not available: dsh-orchestrator (not-installed)",
    "dsh-orchestrator plugin-not-installed",
    "dsh-orchestrator plugin-not-available",
    "Plugin is not available: dsh-orchestrator",
    "plugin dsh-orchestrator is not installed",
    "dsh-orchestrator is unavailable",
    "dsh-orchestrator is not enabled",
  ];
  for (const phrase of truePhrases) {
    assert.equal(classify(err(phrase)), true, `expected true: ${phrase}`);
  }
  // Code attribute does not change the text decision.
  for (const phrase of ["dsh-orchestrator plugin is not installed", "dsh-orchestrator: plugin not available", "Plugin is not available: dsh-orchestrator (not-installed)"]) {
    assert.equal(classify({ message: phrase, code: "PLUGIN_NOT_AVAILABLE" }), true, `expected true with code: ${phrase}`);
  }
});

/* ================================================================================================ */
/* R202-R2-M1 — transient/overload/startup words and generic-code misuse must be false               */
/* ================================================================================================ */

test("R202-r2 M1b: temporarily/HTTP 5xx/429/overload/rate-limit/starting-up phrases are transient false", async () => {
  const { isDshOrchestratorAbsentError: classify } = await import("../server/dsh-policy-facts.ts");
  const err = (message, extra = {}) => Object.assign(new Error(message), extra);
  const falsePhrases = [
    "dsh-orchestrator plugin is temporarily unavailable",
    "dsh-orchestrator plugin is not available: HTTP 503",
    "dsh-orchestrator plugin is not available: 503 Service Unavailable",
    "dsh-orchestrator plugin is unavailable (502)",
    "dsh-orchestrator plugin is not available: 504 gateway timeout",
    "dsh-orchestrator plugin is not available: 429 Too Many Requests",
    "dsh-orchestrator plugin is overloaded",
    "dsh-orchestrator plugin is overloaded, try again",
    "dsh-orchestrator plugin is rate limited",
    "dsh-orchestrator plugin is rate-limit throttled",
    "dsh-orchestrator plugin is rate_limit exceeded",
    "dsh-orchestrator plugin is still starting",
    "dsh-orchestrator plugin is starting up",
    "dsh-orchestrator plugin is not ready yet",
    "dsh-orchestrator plugin is not available, retry later",
    "dsh-orchestrator plugin-not-installed: temporarily restarting",
  ];
  for (const phrase of falsePhrases) {
    assert.equal(classify(err(phrase)), false, `transient/overload must be false: ${phrase}`);
    assert.equal(classify({ message: phrase, code: "PLUGIN_NOT_AVAILABLE" }), false, `code must not override transient: ${phrase}`);
  }
});

test("R202-r2 M1c: generic PLUGIN_* code never turns a non-anchored predicate or foreign plugin into absence", async () => {
  const { isDshOrchestratorAbsentError: classify } = await import("../server/dsh-policy-facts.ts");
  // Required adversarial false positive from REVIEW-R202-R2-M1.
  const adversarial = { message: "otherplugin unavailable while probing dsh-orchestrator", code: "PLUGIN_NOT_AVAILABLE" };
  assert.equal(classify(adversarial), false, "dsh-orchestrator mentioned only as probe target must not satisfy anchored absence");
  assert.equal(classify({ message: "otherplugin unavailable while probing dsh-orchestrator", code: "PLUGIN_DISABLED" }), false);
  assert.equal(classify({ message: "dsh-orchestrator", code: "PLUGIN_NOT_AVAILABLE" }), false, "identity without an explicit absence predicate is not enough for generic code fallback");
  assert.equal(classify({ message: "dsh-orchestrator", code: "PLUGIN_DISABLED" }), false);
  assert.equal(classify({ message: "session-workbench", code: "PLUGIN_NOT_AVAILABLE" }), false);
  assert.equal(classify({ message: "Plugin is not available: session-workbench", code: "PLUGIN_NOT_AVAILABLE" }), false);
  assert.equal(classify({ message: "dsh-orchestrator facts probe failed: session-workbench plugin disabled", code: "PLUGIN_DISABLED" }), false);
  assert.equal(classify({ message: "dsh-orchestrator: session-workbench unavailable", code: "PLUGIN_NOT_AVAILABLE" }), false);
  // Positive controls: anchored dsh absence still works with or without generic code.
  assert.equal(classify({ message: "dsh-orchestrator plugin not available", code: "PLUGIN_NOT_AVAILABLE" }), true);
  assert.equal(classify({ message: "dsh-orchestrator: plugin not available", code: "PLUGIN_DISABLED" }), true);
  assert.equal(classify({ message: "dsh-orchestrator plugin-not-installed", code: "PLUGIN_NOT_AVAILABLE" }), true);
});

/* ================================================================================================ */
/* R202-R2-S1 — passSeq prevents a delayed same-epoch background pass from overwriting manual state   */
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
  const dataDir = mkdtempSync(join(tmpdir(), "cho-r202-r2-"));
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

test("R202-r2 S1: a delayed same-epoch background pass cannot overwrite a manual pass that recovered first", async () => {
  const preResetGate = deferred();
  const delayedBackgroundGate = deferred();
  let cageCalls = 0;
  let preResetSettled = false;
  let delayedSettled = false;
  const h = await makePolicyHarness({
    selfId: "cage",
    authorityServerId: "cage",
    hosts: [{ serverId: "win1", label: "公司-pc" }],
    handlers: {
      [`cage|${FACTS_METHOD}`]: async () => {
        cageCalls += 1;
        if (cageCalls === 1) return await preResetGate.promise;
        if (cageCalls === 2) return await delayedBackgroundGate.promise;
        return factsPayload([factRow("tokenplan", { lastSuccessAt: T0 })]);
      },
      [`win1|${FACTS_METHOD}`]: factsPayload([factRow("tokenplan", { lastSuccessAt: T0 - 100 })]),
    },
    serviceOptions: { pluginAbsentBackoffMs: 10 * 60_000 },
  });
  try {
    // 1. Background pass A (epoch 0) is in flight.
    const preResetPass = h.service.refreshFacts();
    for (let i = 0; i < 40 && h.reader.count("cage") < 1; i += 1) await macrotask(1);
    assert.equal(h.reader.count("cage"), 1);
    // 2. Manual call arrives while A is in flight: it waits for A to settle.
    const manualPass = h.service.refreshFacts(undefined, { manual: true });
    await macrotask(1);
    // 3. Settings change bumps resetEpoch and detaches A.
    h.service.resetFactsProbeBackoff();
    // 4. New same-epoch background pass B starts and stays delayed.
    const delayedBackground = h.service.refreshFacts();
    for (let i = 0; i < 40 && h.reader.count("cage") < 2; i += 1) await macrotask(1);
    assert.equal(h.reader.count("cage"), 2);
    // 5. A settles with its old-epoch error; the waiting manual call resumes and starts M (passSeq newer than B).
    preResetSettled = true;
    preResetGate.reject(new Error("Plugin is not available: dsh-orchestrator"));
    await preResetPass;
    for (let i = 0; i < 60 && h.reader.count("cage") < 3; i += 1) await macrotask(1);
    assert.equal(h.reader.count("cage"), 3, "manual pass starts after the awaited pre-reset pass settles");
    await manualPass;
    let cage = h.service.getView().facts.hosts.find((host) => host.serverId === "cage");
    assert.equal(cage.status, "ok", "manual pass recovered the host");
    assert.equal(cage.everReported, true);
    // 6. The older same-epoch background B now settles late with an absent error.
    delayedSettled = true;
    delayedBackgroundGate.reject(new Error("Plugin is not available: dsh-orchestrator"));
    await delayedBackground;
    cage = h.service.getView().facts.hosts.find((host) => host.serverId === "cage");
    assert.equal(cage.status, "ok", "stale background pass with lower passSeq must not overwrite the committed manual recovery");
    assert.equal(cage.everReported, true);
    assert.equal(typeof cage.lastOkAt, "number");
  } finally {
    if (!preResetSettled) preResetGate.reject(new Error("cleanup"));
    if (!delayedSettled) delayedBackgroundGate.reject(new Error("cleanup"));
    h.dispose();
  }
});

/* ================================================================================================ */
/* R202-R2-S2 — S4 legacy retry must exclude mixed validation+transient errors                        */
/* ================================================================================================ */

test("R202-r2 S2: S4 helper retries only explicit unknown-key validation errors, never mixed transient wording", async () => {
  const pool = await import("../client/host-resources-pool.ts");
  const { isLegacyDshPolicyForceRefreshRejection, callDshPolicyViewCompat } = pool;
  const mixedTransient = [
    'Invalid input: Unrecognized key(s) in object: "forceRefresh"; request timed out after 4000ms',
    'Invalid input: Unrecognized key(s) in object: "forceRefresh" (timeout)',
    'Unrecognized key "forceRefresh" while reading response: ECONNRESET',
    'Unrecognized key "forceRefresh": ECONNREFUSED',
    'Unexpected key forceRefresh: socket hang up',
    'Unknown key "forceRefresh": WebSocket closed unexpectedly',
    'Unrecognized key "forceRefresh": upstream returned 503',
    'Unrecognized key "forceRefresh": upstream returned 429',
    'Unknown key "forceRefresh": service temporarily unavailable',
    'Unknown key "forceRefresh": backend overloaded',
    'Unrecognized key "forceRefresh": overloaded, retry later',
  ];
  for (const message of mixedTransient) {
    assert.equal(isLegacyDshPolicyForceRefreshRejection(new Error(message)), false, `mixed transient must not trigger legacy retry: ${message}`);
    let calls = 0;
    const error = new Error(message);
    await assert.rejects(async () => await callDshPolicyViewCompat(async () => { calls += 1; throw error; }, { forceRefresh: false }), (thrown) => thrown === error);
    assert.equal(calls, 1, `no extra read retry for mixed transient error: ${message}`);
  }
  // Plain type validation is not an unknown-key rejection either.
  assert.equal(isLegacyDshPolicyForceRefreshRejection(new Error("Invalid input: forceRefresh must be boolean")), false);

  // Explicit unknown/unrecognized-key validation rejections still fall back exactly once.
  for (const message of [
    'Invalid input: Unrecognized key(s) in object: "forceRefresh"',
    'ZodError: Unrecognized key: "forceRefresh"',
    'Unknown key "forceRefresh" in input parameters',
  ]) {
    assert.equal(isLegacyDshPolicyForceRefreshRejection(new Error(message)), true, `plain unknown-key rejection must stay eligible: ${message}`);
  }
  const calls = [];
  const view = { version: 1, role: "controller", generatedAt: new Date(T0).toISOString(), authorityServerId: "a", authorityEpoch: 1, revision: 0, suppliers: [], facts: { lastRefreshedAt: null, hosts: [] }, degradedAgCount: null, pendingReminders: 0, lastRecovery: null };
  const result = await callDshPolicyViewCompat(async (input) => {
    calls.push(input);
    if (calls.length === 1) throw new Error('Invalid input: Unrecognized key(s) in object: "forceRefresh"');
    return view;
  }, { forceRefresh: false });
  assert.equal(result, view);
  assert.deepEqual(calls, [{ forceRefresh: false }, {}]);
});
