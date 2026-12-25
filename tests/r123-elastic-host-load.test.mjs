import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostLoadService, isLoadReminderEligible, buildLoadFingerprint, formatHostLoadLine, buildLoadReminderText } from "../server/host-load.ts";
import { createListHostLoadTool } from "../server/host-load-tool.ts";
import { buildHostTelemetrySignal, getHostRoleProfile } from "../server/host-telemetry.ts";
import { HOST_TELEMETRY_METADATA_KEY } from "../server/telemetry-transport.ts";

/** R123 integration: upgraded list_host_load, controller telemetry ingestion, backward compatibility and redaction. */

const SELF = "srv-self";
const ctrl = "ctrl-root-r123";
const NOW = 1_800_000_000_000;

function target(label, serverId) {
  return { label, serverId, os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" };
}

function settings(...hosts) {
  return {
    enabled: true,
    controllerLabel: "controller",
    controllerNodeHint: "",
    localHostPathStyle: "windows",
    controllerFallbackProjectDir: "",
    enforceLocalReportPaths: true,
    targetHosts: hosts.map(([label, serverId]) => target(label, serverId)),
    pathMappings: [],
    extraNotes: "",
    notificationDeliveryEnabled: true,
    notificationForceWaitSeconds: 120,
    hostRole: "interactive",
    paused: false,
    preferredTargetHost: "srv-pref",
  };
}

function dirHost(serverId, label) {
  return {
    registrationId: `reg-${serverId}`,
    serverId,
    label,
    source: { id: "src", key: `key-${serverId}` },
    metadata: {},
    enabled: true,
    status: "online",
    error: null,
  };
}

function agent(id, status, labels = {}) {
  return { id, status, labels };
}

function pageOf(entries) {
  return {
    entries: entries.map((a) => ({ agent: a })),
    pageInfo: { hasMore: false, nextCursor: null, totalCount: entries.length },
  };
}

function telemetrySignal(serverId, overrides = {}) {
  const role = overrides.role ?? "interactive";
  const profile = getHostRoleProfile(role);
  return buildHostTelemetrySignal({
    serverId,
    state: overrides.state ?? "open",
    role,
    cpuCores: overrides.cpuCores ?? 8,
    cpuAvg60s: overrides.cpuAvg60s ?? 0.2,
    availMemMB: overrides.availMemMB ?? 32_768,
    baseReserveMB: overrides.baseReserveMB ?? profile.baseReserveMB,
    sampledAt: overrides.sampledAt ?? NOW - 1000,
    ttlMs: overrides.ttlMs ?? 90_000,
  });
}

function makePaseo({ hosts, agentsByHost, telemetryByHost = {}, telemetryFailures = {} }) {
  return {
    hosts: {
      list: async () => ({ self: { serverId: SELF, label: "本机" }, hosts: hosts.map((h) => dirHost(h.serverId, h.label)) }),
      client: async (serverId) => ({
        agents: {
          list: async () => pageOf((agentsByHost[serverId] ?? []).map((a) => (typeof a === "string" ? agent(a, "running") : a))),
        },
        workspaces: {
          list: async () => {
            if (telemetryFailures[serverId]) throw telemetryFailures[serverId];
            const telemetry = telemetryByHost[serverId];
            const entries = telemetry === undefined
              ? [{ id: `ws-${serverId}`, workspaceDirectory: `/work/${serverId}`, metadata: {} }]
              : [{ id: `ws-${serverId}`, workspaceDirectory: `/work/${serverId}`, metadata: { [HOST_TELEMETRY_METADATA_KEY]: telemetry } }];
            return { entries, pageInfo: { hasMore: false, nextCursor: null } };
          },
        },
        dispose: async () => {},
      }),
    },
    agents: { list: async () => pageOf([]) },
  };
}

function contextFor(paseo, overrides = {}) {
  const controller = new AbortController();
  return {
    agent: { id: ctrl, background: false, parentAgentId: null, metadata: {}, provider: "dsh-managed", cwd: "/workspace", workspaceId: "ws-1", title: "主控" },
    paseo,
    notifications: { send: async () => ({ status: "sent" }) },
    signal: controller.signal,
    ...overrides,
  };
}

const HOSTS = [
  { serverId: "srv-pref", label: "公司-笔记本" },
  { serverId: "srv-beast", label: "家-pc" },
  { serverId: "srv-stale", label: "过时机" },
  { serverId: "srv-missing", label: "旧主机" },
  { serverId: "srv-cruise", label: "巡航机" },
  { serverId: "srv-full", label: "饱和机" },
];

const AGENTS = {
  "srv-pref": [agent("pref-running", "running", { "paseo.parent-agent-id": ctrl, "cross-host-orchestrator.task-weight": "heavy" })],
  "srv-beast": [],
  "srv-stale": [],
  "srv-missing": [agent("m1", "running", { "paseo.parent-agent-id": "other-ctrl" }), agent("m2", "initializing", { "paseo.parent-agent-id": "other-ctrl" })],
  "srv-cruise": [],
  "srv-full": [],
};

const TELEMETRY = {
  "srv-pref": telemetrySignal("srv-pref", { role: "interactive", state: "open", cpuCores: 8, cpuAvg60s: 0.3, availMemMB: 20_480 }),
  "srv-beast": telemetrySignal("srv-beast", { role: "worker", state: "open", cpuCores: 32, cpuAvg60s: 0.1, availMemMB: 65_536 }),
  "srv-stale": telemetrySignal("srv-stale", { role: "interactive", state: "open", cpuCores: 4, cpuAvg60s: 0.2, availMemMB: 12_000, sampledAt: NOW - 100_001 }),
  "srv-cruise": telemetrySignal("srv-cruise", { state: "cruise", cpuAvg60s: 0.58 }),
  "srv-full": telemetrySignal("srv-full", { state: "full", cpuAvg60s: 0.82 }),
};

test("R123 list_host_load: optional taskWeight/requireLocal input keeps legacy no-arg usage and strict unknown-key rejection", async () => {
  const service = createHostLoadService({ getSettings: () => settings(["公司-笔记本", "srv-pref"]), now: () => NOW });
  const tool = createListHostLoadTool({ service });
  assert.equal(tool.name, "list_host_load");
  assert.match(tool.description, /只读/);
  assert.match(tool.description, /推荐|理由/);
  assert.equal(tool.input.safeParse({}).success, true, "legacy no-arg call remains valid");
  assert.equal(tool.input.safeParse({ taskWeight: "light" }).success, true);
  assert.equal(tool.input.safeParse({ taskWeight: "heavy", requireLocal: true }).success, true);
  assert.equal(tool.input.safeParse({ requireLocal: false }).success, true);
  assert.equal(tool.input.safeParse({ taskWeight: "medium" }).success, false);
  assert.equal(tool.input.safeParse({ requireLocal: "yes" }).success, false);
  assert.equal(tool.input.safeParse({ serverId: "srv-pref" }).success, false, "still read-only: serverId is rejected");
  assert.equal(tool.input.safeParse({ force: true }).success, false, "still read-only: force is rejected");
  assert.equal(tool.input.safeParse({ taskWeight: "light", extra: 1 }).success, false);
});

test("R123 list_host_load: keeps every R115 field, adds per-host elastic telemetry/reason, engine ranking and one-line summary", async () => {
  const paseo = makePaseo({ hosts: HOSTS, agentsByHost: AGENTS, telemetryByHost: TELEMETRY });
  const service = createHostLoadService({
    getSettings: () => settings(...HOSTS.map((h) => [h.label, h.serverId])),
    now: () => NOW,
    cacheTtlMs: 2500,
    perHostTimeoutMs: 500,
    directoryTimeoutMs: 500,
    overallTimeoutMs: 3000,
    maxConcurrency: 4,
  });
  const tool = createListHostLoadTool({ service });
  const result = await tool.execute({}, contextFor(paseo));
  assert.equal(result.isError, undefined);
  const sc = result.structuredContent;

  // ---- R115 compatibility surface: all legacy fields still present; r2 M-01 derives recommendation/skew fields from admitted hosts only ----
  for (const key of [
    "generatedAt", "source", "onlineRegisteredCount", "reachableRegisteredCount", "hosts", "completeRegisteredCount",
    "recommendedTargets", "idleTargets", "lowLoadTargets", "canAcceptTargets", "hasSlack", "loadGap",
    "controllerRunningSignature", "imbalanced", "imbalanceKind", "warnings",
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(sc, key), `legacy R115 field ${key} must be preserved`);
  }
  assert.equal(sc.source, "live");
  assert.equal(sc.onlineRegisteredCount, 6);
  assert.equal(sc.reachableRegisteredCount, 6);
  assert.equal(sc.completeRegisteredCount, 6);
  assert.equal(sc.controllerRunningSignature, "srv-pref:pref-running");
  assert.equal(sc.hasSlack, true);
  assert.equal(sc.loadGap, 1, "admitted running counts are [pref:1, beast:0, stale:0] -> gap 1");
  assert.equal(sc.imbalanced, false, "admitted set has no busy>=2 host; cruise/full are not admitted");
  assert.equal(sc.imbalanceKind, null);
  assert.deepEqual(
    sc.recommendedTargets,
    [
      { label: "公司-笔记本", serverId: "srv-pref", runningCount: 1 },
      { label: "家-pc", serverId: "srv-beast", runningCount: 0 },
      { label: "过时机", serverId: "srv-stale", runningCount: 0 },
    ],
    "legacy recommendedTargets is exactly admitted recommendedOrder (same order); full/cruise/missing are excluded",
  );
  assert.deepEqual(sc.idleTargets.map((t) => t.serverId).sort(), ["srv-beast", "srv-cruise", "srv-full", "srv-stale"]);
  assert.deepEqual(sc.lowLoadTargets, sc.recommendedTargets);
  assert.deepEqual(sc.canAcceptTargets, sc.recommendedTargets);
  const legacyHost = sc.hosts.find((h) => h.serverId === "srv-pref");
  for (const key of ["label", "online", "reachable", "status", "runningCount", "idleCount", "totalRunningCount", "controllerRunningCount"]) {
    assert.ok(Object.prototype.hasOwnProperty.call(legacyHost, key), `legacy host field ${key} must be preserved`);
  }
  assert.equal(legacyHost.runningCount, 1);
  assert.equal(legacyHost.controllerRunningCount, 1);

  // ---- new per-host elastic fields ----
  const pref = sc.hosts.find((h) => h.serverId === "srv-pref");
  assert.equal(pref.elasticState, "open");
  assert.equal(pref.telemetryStatus, "valid");
  assert.equal(pref.cpuCores, 8);
  assert.equal(pref.cpuAvg60s, 0.3);
  assert.equal(pref.availMemMB, 20_480);
  assert.equal(pref.memHeadroomMB, 20_480 - 6144);
  assert.equal(pref.netFreeCores, 5.6);
  assert.equal(pref.reason, "可承接(净余5.6核/10.0GB)");

  const beast = sc.hosts.find((h) => h.serverId === "srv-beast");
  assert.equal(beast.elasticState, "open");
  assert.equal(beast.telemetryStatus, "valid");
  assert.equal(beast.cpuCores, 32);
  assert.equal(beast.cpuAvg60s, 0.1);
  assert.equal(beast.availMemMB, 65_536);
  assert.equal(beast.memHeadroomMB, 65_536 - 4096, "worker-role signal reports its own 4096MB base reserve");
  assert.equal(beast.netFreeCores, 28.8);
  assert.equal(beast.reason, "可承接(净余28.8核/58.0GB)");

  const stale = sc.hosts.find((h) => h.serverId === "srv-stale");
  assert.equal(stale.telemetryStatus, "stale");
  assert.equal(stale.elasticState, "degraded");
  assert.equal(stale.cpuCores, 4, "stale snapshot values stay visible for explanation");
  assert.equal(stale.cpuAvg60s, 0.2);
  assert.equal(stale.reason, "指标过时降级(0在跑可接1路)");

  const missing = sc.hosts.find((h) => h.serverId === "srv-missing");
  assert.equal(missing.telemetryStatus, "unavailable");
  assert.equal(missing.elasticState, "degraded");
  assert.equal(missing.cpuCores, undefined);
  assert.equal(missing.cpuAvg60s, undefined);
  assert.equal(missing.availMemMB, undefined);
  assert.equal(missing.memHeadroomMB, undefined);
  assert.equal(missing.netFreeCores, undefined);
  assert.equal(missing.reason, "未装采集降级(2在跑暂缓)");

  const cruise = sc.hosts.find((h) => h.serverId === "srv-cruise");
  assert.equal(cruise.telemetryStatus, "valid");
  assert.equal(cruise.elasticState, "cruise");
  assert.equal(cruise.reason, "巡航中(CPU 58%)");
  assert.equal(cruise.cpuAvg60s, 0.58);

  const full = sc.hosts.find((h) => h.serverId === "srv-full");
  assert.equal(full.elasticState, "full");
  assert.equal(full.telemetryStatus, "valid");
  assert.match(full.reason, /饱和/);
  assert.match(full.reason, /82%/);

  for (const h of sc.hosts) {
    for (const key of ["elasticState", "telemetryStatus", "reason"]) assert.equal(typeof h[key], "string", `${h.serverId}.${key} must be a string`);
    assert.ok(h.reason.length > 0 && !h.reason.includes("\n"));
    assert.ok(Object.prototype.hasOwnProperty.call(h, "cpuCores"));
    assert.ok(Object.prototype.hasOwnProperty.call(h, "cpuAvg60s"));
    assert.ok(Object.prototype.hasOwnProperty.call(h, "availMemMB"));
    assert.ok(Object.prototype.hasOwnProperty.call(h, "memHeadroomMB"));
    assert.ok(Object.prototype.hasOwnProperty.call(h, "netFreeCores"));
  }

  // ---- new engine-derived recommended order + human-readable one-line summary ----
  assert.deepEqual(sc.recommendedOrder.map((h) => h.serverId), ["srv-pref", "srv-beast", "srv-stale"], "preferred light-load host first, then high-spec PC, then degraded zero-running host");
  assert.deepEqual(sc.dispatchOrder.map((h) => h.serverId), sc.recommendedOrder.map((h) => h.serverId));
  assert.deepEqual(sc.recommendedOrder, [...sc.recommendedOrder].sort((a, b) => a.rank - b.rank));
  assert.deepEqual(sc.recommendedOrder.map((h) => h.rank), [1, 2, 3]);
  assert.equal(sc.recommendedOrder[0].reason, "可承接(净余5.6核/10.0GB)");
  assert.equal(sc.recommendedOrder[1].score > sc.recommendedOrder[0].score, true, "high-spec PC has the higher net score but preferred stays first inside the light-load zone");
  assert.equal(typeof sc.elasticSummary, "string");
  assert.equal(sc.elasticSummary.includes("\n"), false);
  assert.match(sc.elasticSummary, /^\[弹性调度\]/);
  assert.ok(sc.elasticSummary.includes("公司-笔记本"));
  assert.equal(sc.elasticSchedule.taskWeight, "heavy", "no-arg call defaults to heavy");
  assert.equal(sc.elasticSchedule.requireLocal, false, "no-arg call defaults to requireLocal=false");
  assert.equal(sc.elasticSchedule.preferredServerId, "srv-pref");
  assert.equal(typeof sc.elasticSchedule.now, "number");

  // ---- tool text: legacy summary still present, plus the new human-readable line and JSON fields ----
  assert.match(result.text, /\[跨主机实时负载\]/);
  assert.match(result.text, /公司-笔记本: 1在跑/);
  assert.ok(result.text.includes(sc.elasticSummary));
  assert.match(result.text, /"elasticState"/);
  assert.match(result.text, /"telemetryStatus"/);
  assert.match(result.text, /"reason"/);
  assert.match(result.text, /"recommendedOrder"/);
  assert.match(result.text, /"elasticSummary"/);

  // ---- explicit taskWeight=light + requireLocal locks the preferred host only ----
  const local = await tool.execute({ taskWeight: "light", requireLocal: true }, contextFor(paseo));
  assert.equal(local.isError, undefined);
  assert.equal(local.structuredContent.elasticSchedule.taskWeight, "light");
  assert.equal(local.structuredContent.elasticSchedule.requireLocal, true);
  assert.deepEqual(local.structuredContent.recommendedOrder.map((h) => h.serverId), ["srv-pref"]);
  assert.equal(local.structuredContent.recommendedOrder[0].rank, 1);
  const lockedBeast = local.structuredContent.hosts.find((h) => h.serverId === "srv-beast");
  assert.equal(lockedBeast.admitted, false);
  assert.match(lockedBeast.reason, /本地限制|仅限|非首选/);
  assert.deepEqual(local.structuredContent.recommendedTargets.map((t) => t.serverId), ["srv-pref"], "legacy fields derive from the same requireLocal-scoped admitted verdict");
  assert.deepEqual(local.structuredContent.lowLoadTargets.map((t) => t.serverId), ["srv-pref"]);
  assert.deepEqual(local.structuredContent.canAcceptTargets.map((t) => t.serverId), ["srv-pref"]);
  assert.equal(local.structuredContent.hasSlack, false, "only one admitted host under requireLocal");

  // ---- reminder helpers stay compatible with the extended snapshot ----
  assert.equal(typeof buildLoadFingerprint(sc), "string");
  assert.equal(buildLoadFingerprint(sc), sc.hosts.filter((h) => h.status === "ok" && h.truncated !== true).map((h) => `${h.serverId}:${h.runningCount ?? 0}:${h.controllerRunningCount ?? 0}`).sort().join("|"));
  assert.equal(isLoadReminderEligible(sc), true, "own running child + relative slack still drives the R115 reminder eligibility");
  assert.match(buildLoadReminderText(sc), /^\[跨主机实时负载\]/);
  const formatted = formatHostLoadLine(sc);
  assert.equal(formatted.includes("\n"), true, "observation line + single canonical engine line");
  assert.equal(formatted.includes(sc.elasticSummary), true);
});

test("R123 list_host_load: forged/secret telemetry metadata and workspace read failures never leak into output and degrade conservatively", async () => {
  const forgedSignal = {
    ...telemetrySignal("srv-forged", { cpuAvg60s: 0.1 }),
    debug: "C:\\Users\\alice\\secret\\vault.txt token=supersecret123 bob@example.com",
  };
  const paseo = makePaseo({
    hosts: [{ serverId: "srv-forged", label: "安全机 C:\\Users\\alice\\secret\\vault.txt token=supersecret123 bob@example.com" }, { serverId: "srv-throw", label: "抛错机" }, { serverId: "srv-ok", label: "正常机" }],
    agentsByHost: { "srv-forged": [], "srv-throw": [], "srv-ok": [] },
    telemetryByHost: { "srv-forged": forgedSignal, "srv-ok": telemetrySignal("srv-ok", { cpuCores: 8, cpuAvg60s: 0.2, availMemMB: 32768 }) },
    telemetryFailures: { "srv-throw": new Error("EACCES /home/alice/.ssh/id_rsa token=abc123456 contact alice@example.com") },
  });
  const service = createHostLoadService({
    getSettings: () => settings(["安全机", "srv-forged"], ["抛错机", "srv-throw"], ["正常机", "srv-ok"]),
    now: () => NOW,
    perHostTimeoutMs: 500,
    directoryTimeoutMs: 500,
    overallTimeoutMs: 2000,
  });
  const tool = createListHostLoadTool({ service });
  const result = await tool.execute({}, contextFor(paseo));
  assert.equal(result.isError, undefined);
  const sc = result.structuredContent;
  const forged = sc.hosts.find((h) => h.serverId === "srv-forged");
  assert.equal(forged.telemetryStatus, "unavailable", "strict schema rejects the forged extra secret-bearing field");
  assert.equal(forged.elasticState, "degraded");
  assert.equal(forged.reason, "未装采集降级(0在跑可接1路)");
  assert.equal(forged.runningCount, 0);
  const thrown = sc.hosts.find((h) => h.serverId === "srv-throw");
  assert.equal(thrown.status, "ok", "telemetry read failure never fails the live agent count");
  assert.equal(thrown.reachable, true);
  assert.equal(thrown.telemetryStatus, "unavailable");
  assert.equal(thrown.reason, "未装采集降级(0在跑可接1路)");
  assert.equal(thrown.runningCount, 0);
  const ok = sc.hosts.find((h) => h.serverId === "srv-ok");
  assert.equal(ok.telemetryStatus, "valid");
  assert.equal(ok.reason, "可承接(净余6.4核/24.0GB)");

  const everything = JSON.stringify({ structuredContent: sc, text: result.text, elasticSummary: sc.elasticSummary });
  for (const secret of ["alice", "vault.txt", "supersecret123", "bob@example.com", "id_rsa", "abc123456"]) {
    assert.equal(everything.includes(secret), false, `secret leak in telemetry path: ${secret}`);
  }
  assert.equal(result.text.includes("SECRET"), false);
  assert.equal(sc.elasticSummary.includes("\n"), false);
});

test("R123 list_host_load: a legacy Paseo host without workspaces API still works and degrades every host conservatively", async () => {
  const legacyPaseo = {
    hosts: {
      list: async () => ({ self: { serverId: SELF, label: "本机" }, hosts: [dirHost("srv-a", "A"), dirHost("srv-b", "B")] }),
      client: async (serverId) => ({
        agents: { list: async () => pageOf(serverId === "srv-a" ? [agent("a1", "running")] : []) },
        dispose: async () => {},
      }),
    },
    agents: { list: async () => pageOf([]) },
  };
  const legacySettings = {
    enabled: true,
    controllerLabel: "legacy",
    controllerNodeHint: "",
    localHostPathStyle: "windows",
    controllerFallbackProjectDir: "",
    enforceLocalReportPaths: true,
    targetHosts: [target("A", "srv-a"), target("B", "srv-b")],
    pathMappings: [],
    extraNotes: "",
    notificationDeliveryEnabled: true,
    notificationForceWaitSeconds: 120,
  };
  const service = createHostLoadService({
    getSettings: () => legacySettings,
    now: () => NOW,
    perHostTimeoutMs: 300,
    directoryTimeoutMs: 300,
    overallTimeoutMs: 1500,
  });
  const tool = createListHostLoadTool({ service });
  const result = await tool.execute({}, contextFor(legacyPaseo));
  assert.equal(result.isError, undefined);
  const sc = result.structuredContent;
  assert.deepEqual(sc.recommendedTargets, [{ label: "B", serverId: "srv-b", runningCount: 0 }], "legacy R115 recommendation unchanged");
  assert.equal(sc.hasSlack, false, "only srv-b is admitted, so admitted-only slack is false");
  const a = sc.hosts.find((h) => h.serverId === "srv-a");
  const b = sc.hosts.find((h) => h.serverId === "srv-b");
  assert.equal(a.telemetryStatus, "unavailable");
  assert.equal(a.reason, "未装采集降级(1在跑暂缓)");
  assert.equal(a.admitted, false);
  assert.equal(b.telemetryStatus, "unavailable");
  assert.equal(b.reason, "未装采集降级(0在跑可接1路)");
  assert.equal(b.admitted, true);
  assert.deepEqual(sc.recommendedOrder.map((h) => h.serverId), ["srv-b"]);
  assert.equal(sc.elasticSchedule.taskWeight, "heavy");
  assert.equal(sc.elasticSchedule.requireLocal, false);
  assert.equal(sc.elasticSchedule.preferredServerId, undefined);
  // No null holes were introduced into the legacy host rows that used to serialize without "null".
  assert.equal(JSON.stringify(sc.hosts).includes("null"), false);
});
