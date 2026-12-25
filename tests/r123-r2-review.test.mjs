import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as telemetry from "../server/host-telemetry.ts";
import * as transport from "../server/telemetry-transport.ts";
import * as scheduler from "../server/elastic-scheduler.ts";
import { createHostLoadService, isLoadReminderEligible, buildLoadReminderText, formatHostLoadLine } from "../server/host-load.ts";
import { createListHostLoadTool } from "../server/host-load-tool.ts";
import { ORCHESTRATOR_CORE_RULES, buildCrossHostPrompt, renderOrchestratorCoreRules, formatForceWaitLabel } from "../shared/prompt.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

/** R123 r2 review close-out: every test title maps to a review item. Red baseline is commit 6891d2cb. */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const T0 = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const SELF = "srv-self";
const ctrl = "ctrl-r2";

function buildSignal(serverId, overrides = {}) {
  const role = overrides.role ?? "interactive";
  const profile = telemetry.getHostRoleProfile(role);
  return telemetry.buildHostTelemetrySignal({
    serverId,
    state: overrides.state ?? "open",
    role,
    cpuCores: overrides.cpuCores ?? 8,
    cpuAvg60s: overrides.cpuAvg60s ?? 0.2,
    availMemMB: overrides.availMemMB ?? 32_768,
    baseReserveMB: overrides.baseReserveMB ?? profile.baseReserveMB,
    sampledAt: overrides.sampledAt ?? T0,
    ttlMs: overrides.ttlMs ?? 90_000,
  });
}

function schedHost(serverId, overrides = {}) {
  return {
    serverId,
    label: overrides.label ?? serverId,
    online: overrides.online ?? true,
    reachable: overrides.reachable ?? true,
    status: overrides.status ?? "ok",
    runningCount: overrides.runningCount ?? 0,
    truncated: overrides.truncated ?? false,
    running: overrides.running,
    sessions: overrides.sessions,
    telemetry: "telemetry" in overrides ? overrides.telemetry : buildSignal(serverId, overrides.signal ?? {}),
  };
}

function hostAgent(id, status, createdAtMs, extra = {}) {
  return {
    id,
    status,
    createdAt: iso(createdAtMs),
    updatedAt: iso(extra.updatedAtMs ?? createdAtMs),
    lastError: extra.lastError,
    labels: extra.labels ?? {},
    ...(extra.agent ?? {}),
  };
}

/* --------------------------------------------------------------------------------------------- */
/* M-01: new engine is the only dispatch authority                                                */
/* --------------------------------------------------------------------------------------------- */

function r2Target(label, serverId) {
  return { label, serverId, os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" };
}

function r2Settings(...hosts) {
  return {
    enabled: true,
    controllerLabel: "controller",
    controllerNodeHint: "",
    localHostPathStyle: "windows",
    controllerFallbackProjectDir: "",
    enforceLocalReportPaths: true,
    targetHosts: hosts.map(([label, serverId]) => r2Target(label, serverId)),
    pathMappings: [],
    extraNotes: "",
    notificationDeliveryEnabled: true,
    notificationForceWaitSeconds: 120,
    hostRole: "interactive",
    paused: false,
    preferredTargetHost: "srv-a",
  };
}

function r2Paseo({ hosts, agents }) {
  const stateAgents = agents;
  return {
    paseo: {
      hosts: {
        list: async () => ({
          self: { serverId: SELF, label: "本机" },
          hosts: hosts.map((h) => ({ registrationId: `reg-${h.serverId}`, serverId: h.serverId, label: h.label, source: { id: "s", key: "k" }, metadata: {}, enabled: true, status: "online", error: null })),
        }),
        client: async (serverId) => ({
          agents: {
            list: async () => {
              const entries = stateAgents[serverId] ?? [];
              return { entries: entries.map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null, totalCount: entries.length } };
            },
          },
          workspaces: {
            list: async () => ({
              entries: [{ id: `ws-${serverId}`, workspaceDirectory: `/work/${serverId}`, metadata: {} }],
              pageInfo: { hasMore: false, nextCursor: null },
            }),
          },
          dispose: async () => {},
        }),
      },
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
    },
  };
}

function r2PaseoWithTelemetry({ hosts, agents, telemetryByHost }) {
  const base = r2Paseo({ hosts, agents });
  base.paseo.hosts.client = async (serverId) => ({
    agents: {
      list: async () => {
        const entries = agents[serverId] ?? [];
        return { entries: entries.map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null, totalCount: entries.length } };
      },
    },
    workspaces: {
      list: async () => ({
        entries: [{ id: `ws-${serverId}`, workspaceDirectory: `/work/${serverId}`, metadata: { [transport.HOST_TELEMETRY_METADATA_KEY]: telemetryByHost[serverId] } }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
    dispose: async () => {},
  });
  return base;
}

function toolContext(paseo) {
  return {
    agent: { id: ctrl, background: false, parentAgentId: null, metadata: {}, provider: "dsh-managed", cwd: "/work", workspaceId: "ws-1", title: "主控" },
    paseo,
    notifications: { send: async () => ({ status: "sent" }) },
    signal: new AbortController().signal,
  };
}

test("R123r2 M-01: new engine is sole dispatch authority - old recommendation fields, tool text and reminder all point to B, never full idle A", async () => {
  const now = T0 + 200_000;
  const hosts = [{ serverId: "srv-a", label: "A桌机" }, { serverId: "srv-b", label: "B本" }];
  // A: 0 running but the target says full (CPU 93%). B: 1 running and open. Preferred is A, but A is not admissible.
  const agents = {
    "srv-a": [hostAgent("a-idle", "idle", now - 120_000, { labels: {} })],
    "srv-b": [hostAgent("b-run", "running", now - 120_000, { labels: { "paseo.parent-agent-id": ctrl, "cross-host-orchestrator.task-weight": "heavy" } })],
  };
  const telemetryByHost = {
    "srv-a": buildSignal("srv-a", { state: "full", cpuAvg60s: 0.93, cpuCores: 16, availMemMB: 65_536, sampledAt: now - 1000 }),
    "srv-b": buildSignal("srv-b", { state: "open", cpuAvg60s: 0.2, cpuCores: 8, availMemMB: 32_768, sampledAt: now - 1000 }),
  };
  const { paseo } = r2PaseoWithTelemetry({ hosts, agents, telemetryByHost });
  const service = createHostLoadService({
    getSettings: () => r2Settings(["A桌机", "srv-a"], ["B本", "srv-b"]),
    now: () => now,
    perHostTimeoutMs: 400,
    directoryTimeoutMs: 400,
    overallTimeoutMs: 2000,
  });
  const tool = createListHostLoadTool({ service });
  const result = await tool.execute({}, toolContext(paseo));
  assert.equal(result.isError, undefined);
  const sc = result.structuredContent;
  const expected = [{ label: "B本", serverId: "srv-b", runningCount: 1 }];
  assert.deepEqual(sc.recommendedTargets, expected, "legacy recommendedTargets derives from new admitted order only");
  assert.deepEqual(sc.lowLoadTargets, expected, "legacy lowLoadTargets derives from new admitted order only");
  assert.deepEqual(sc.canAcceptTargets, expected, "legacy canAcceptTargets derives from new admitted order only");
  assert.deepEqual(sc.recommendedOrder.map((h) => h.serverId), ["srv-b"]);
  assert.deepEqual(sc.idleTargets.map((t) => t.serverId), ["srv-a"], "idleTargets stays a pure zero-session observation and may include full A");
  assert.equal(sc.hosts.find((h) => h.serverId === "srv-a").runningCount, 0, "runningCount stays pure observation");
  assert.equal(sc.hosts.find((h) => h.serverId === "srv-a").elasticState, "full");
  assert.equal(sc.hosts.find((h) => h.serverId === "srv-b").admitted, true);

  // Tool text: only one recommendation voice, and that voice only recommends B.
  assert.match(result.text, /\[弹性调度\]/);
  assert.match(result.text, /推荐:1\.B本\(可承接/);
  assert.doesNotMatch(result.text, /推荐[^；\n]*A桌机/, "no recommendation clause may name full A");
  assert.doesNotMatch(result.text, /推荐立即派给：A桌机/);
  assert.match(result.text, /仅会话数观测|仅会话观测/);

  // Reminder consumes the new engine verdict too.
  assert.equal(isLoadReminderEligible(sc), true);
  const reminder = buildLoadReminderText(sc);
  assert.match(reminder, /推荐立即派给：[^\n]*B本/);
  assert.doesNotMatch(reminder, /推荐立即派给：[^\n]*A桌机/);
  assert.match(reminder, /可承接|弹性/);
  assert.doesNotMatch(reminder, new RegExp(`A桌机\\([^)]*可承接`));

  // Direct format helper is likewise consistent (observation line never recommends A).
  const line = formatHostLoadLine(sc);
  assert.match(line, /A桌机: 0在跑/);
  assert.match(line, /推荐:1\.B本/);
  assert.doesNotMatch(line, /推荐立即派给：A桌机/);
});

/* --------------------------------------------------------------------------------------------- */
/* M-02: observed feedback derivation                                                             */
/* --------------------------------------------------------------------------------------------- */

test("R123r2 M-02: session createdAt inside 45s derives a warming pacing lock; after 45s it releases", () => {
  const now = T0 + 20_000;
  const hostNew = schedHost("srv-a", {
    runningCount: 1,
    running: [{ id: "new-1", status: "running", weight: "heavy", createdAt: iso(now - 17_000) }],
    sessions: [{ id: "new-1", status: "running", createdAt: iso(now - 17_000), updatedAt: iso(now - 17_000), labels: {} }],
    signal: { sampledAt: now },
  });
  const schedule = scheduler.evaluateElasticSchedule({ now, hosts: [hostNew] });
  const ev = schedule.hosts[0];
  assert.equal(ev.admitted, false);
  assert.equal(ev.elasticState, "warming");
  assert.equal(ev.reason, "观察中(剩28s)");
  assert.equal(schedule.recommendedOrder.length, 0);

  const later = now + 28_000; // createdAt age exactly 45s
  const released = scheduler.evaluateElasticSchedule({
    now: later,
    hosts: [schedHost("srv-a", {
      runningCount: 1,
      running: [{ id: "new-1", status: "running", weight: "heavy" }],
      sessions: [{ id: "new-1", status: "running", createdAt: iso(now - 17_000), updatedAt: iso(now), labels: {} }],
      signal: { sampledAt: later },
    })],
  });
  assert.equal(released.hosts[0].elasticState, "open");
  assert.equal(released.hosts[0].admitted, true);
});

test("R123r2 M-02: observed error sessions derive 45→90→180→300s capped backoff, 429/quota/rate-limit centralized, and hide raw secrets", () => {
  const err = (id, at, lastError) => ({ id, status: "error", createdAt: iso(at), updatedAt: iso(at), lastError, labels: {} });
  assert.equal(typeof scheduler.deriveObservedHostFeedback, "function", "observation-derived feedback must be public pure API");
  assert.equal(typeof scheduler.classifyObservedErrorReason, "function");

  for (const [message, label] of [
    ["HTTP 429 Too Many Requests", "429"],
    ["insufficient_quota: please check your plan", "429"],
    ["rate limit exceeded, retry later", "429"],
    ["Rate_Limit hit", "429"],
  ]) {
    assert.equal(scheduler.classifyObservedErrorReason(message), "429", `${label} message must classify as 429/rate-limit family`);
  }
  const secretError = "boom at C:\\Users\\alice\\private\\token.txt password=topsecret999";
  const genericReason = scheduler.classifyObservedErrorReason(secretError);
  assert.doesNotMatch(genericReason, /alice|topsecret|token\.txt|Users/);
  assert.ok(genericReason.length > 0);

  const observed429 = scheduler.deriveObservedHostFeedback([err("e429", T0, "HTTP 429 Too Many Requests")], T0);
  assert.equal(observed429.backoffMs, 45_000);
  assert.equal(observed429.backoffUntil, T0 + 45_000);
  assert.equal(observed429.reason, "429");
  assert.equal(observed429.consecutiveDegradations, 1);

  const sessions = [];
  const durations = [];
  for (let i = 0; i < 5; i += 1) {
    sessions.push(err(`e${i}`, T0 + i * 1000, i % 2 === 0 ? "429" : "upstream unavailable"));
    durations.push(scheduler.deriveObservedHostFeedback(sessions, T0 + i * 1000).backoffMs);
  }
  assert.deepEqual(durations, [45_000, 90_000, 180_000, 300_000, 300_000]);

  const final = scheduler.deriveObservedHostFeedback(sessions, T0 + 4000);
  assert.equal(final.backoffUntil, T0 + 4000 + 300_000);
  const evaluated = scheduler.evaluateElasticSchedule({
    now: T0 + 4000,
    hosts: [schedHost("srv-a", { sessions, signal: { sampledAt: T0 + 4000 } })],
  }).hosts[0];
  assert.equal(evaluated.admitted, false);
  assert.equal(evaluated.elasticState, "backing_off");
  assert.match(evaluated.reason, /^退避中\(.+剩300s\)$/);
  assert.equal(JSON.stringify(evaluated).includes("alice"), false);
  assert.equal(JSON.stringify(evaluated).includes("topsecret"), false);

  // Pure function of observations: two independent callers reconstruct the same conclusion (restart-safe).
  const clone = structuredClone(sessions);
  assert.deepEqual(scheduler.deriveObservedHostFeedback(sessions, T0 + 4000), scheduler.deriveObservedHostFeedback(clone, T0 + 4000));
});

test("R123r2 M-02: slow initializing startup (>15s) degrades, and ordinary success inside an active backoff does not clear it", () => {
  const now = T0 + 30_000;
  const slow = scheduler.deriveObservedHostFeedback([{ id: "slow", status: "initializing", createdAt: iso(now - 19_000), updatedAt: iso(now - 19_000), labels: {} }], now);
  assert.equal(slow.consecutiveDegradations, 1);
  assert.equal(slow.backoffMs, 45_000);
  assert.match(slow.reason, /上次启动19s/);
  assert.ok(slow.backoffUntil > now);
  const slowEval = scheduler.evaluateElasticSchedule({
    now,
    hosts: [schedHost("srv-slow", { runningCount: 1, running: [{ weight: "light" }], sessions: [{ id: "slow", status: "initializing", createdAt: iso(now - 19_000), labels: {} }], signal: { sampledAt: now } })],
  }).hosts[0];
  assert.equal(slowEval.admitted, false);
  assert.equal(slowEval.elasticState, "backing_off");
  assert.doesNotMatch(slowEval.reason, /可承接/);

  // Error at T0. Another session created during the active backoff window succeeds; it was not the half-open probe.
  const sessions = [
    { id: "bad", status: "error", createdAt: iso(T0), updatedAt: iso(T0), lastError: "429", labels: {} },
    { id: "other", status: "running", createdAt: iso(T0 + 10_000), updatedAt: iso(T0 + 11_000), labels: {} },
  ];
  const during = scheduler.deriveObservedHostFeedback(sessions, T0 + 12_000);
  assert.equal(during.consecutiveDegradations, 1);
  assert.equal(during.backoffUntil, T0 + 45_000, "success before backoff expiry must not reset");
  assert.equal(during.phase, "backing_off");
});

test("R123r2 M-02: half-open is the first post-backoff session until it is running/idle stable; observed probe occupancy blocks a second slot", () => {
  const failed = { id: "bad", status: "error", createdAt: iso(T0), updatedAt: iso(T0), lastError: "429", labels: {} };
  const atExpiry = T0 + 45_000;
  const idleHalf = scheduler.deriveObservedHostFeedback([failed], atExpiry);
  assert.equal(idleHalf.consecutiveDegradations, 1);
  assert.equal(idleHalf.probeInFlight, false);
  assert.equal(typeof idleHalf.halfOpen, "boolean");
  const evalIdle = scheduler.evaluateElasticSchedule({
    now: atExpiry,
    hosts: [schedHost("srv-a", { sessions: [failed], signal: { sampledAt: atExpiry } })],
  }).hosts[0];
  assert.equal(evalIdle.admitted, true);
  assert.equal(evalIdle.elasticState, "half_open");
  assert.match(evalIdle.reason, /^半开试探\(净余/);

  // First new session after expiry appears and is still initializing (age 4s) -> half-open occupied, no admission.
  const probePending = { id: "probe", status: "initializing", createdAt: iso(atExpiry + 1000), updatedAt: iso(atExpiry + 1000), labels: {} };
  const nowPending = atExpiry + 5000;
  const derivedPending = scheduler.deriveObservedHostFeedback([failed, probePending], nowPending);
  assert.equal(derivedPending.probeInFlight, true);
  assert.equal(derivedPending.consecutiveDegradations, 1);
  const evalPending = scheduler.evaluateElasticSchedule({
    now: nowPending,
    hosts: [schedHost("srv-a", { runningCount: 1, running: [{ weight: "heavy" }], sessions: [failed, probePending], signal: { sampledAt: nowPending } })],
  }).hosts[0];
  assert.equal(evalPending.admitted, false);
  assert.equal(evalPending.elasticState, "half_open");
  assert.match(evalPending.reason, /试探|等待/);

  // Probe becomes running -> full health immediately (no backoff, healthy open).
  const probeRunning = { ...probePending, status: "running", updatedAt: iso(nowPending) };
  // The probe is running (feedback recovered to full health), and its own 45s pacing lock has elapsed.
  const nowRunning = atExpiry + 1000 + 45_000;
  const derivedRunning = scheduler.deriveObservedHostFeedback([failed, probeRunning], nowRunning);
  assert.equal(derivedRunning.consecutiveDegradations, 0);
  assert.equal(derivedRunning.backoffUntil, null);
  assert.equal(derivedRunning.phase, "healthy");
  const evalRunning = scheduler.evaluateElasticSchedule({
    now: nowRunning,
    hosts: [schedHost("srv-a", { runningCount: 1, running: [{ weight: "heavy" }], sessions: [failed, probeRunning], signal: { sampledAt: nowRunning } })],
  }).hosts[0];
  assert.equal(evalRunning.admitted, true);
  assert.equal(evalRunning.elasticState, "open");

  // Probe idle is also successful recovery.
  const probeIdle = { ...probePending, status: "idle", updatedAt: iso(nowRunning) };
  assert.equal(scheduler.deriveObservedHostFeedback([failed, probeIdle], nowRunning).consecutiveDegradations, 0);

  // Probe fails again -> continues the sequence at 90s (second degradation).
  const probeError = { ...probePending, status: "error", updatedAt: iso(atExpiry + 6000), lastError: "429" };
  const again = scheduler.deriveObservedHostFeedback([failed, probeError], atExpiry + 7000);
  assert.equal(again.consecutiveDegradations, 2);
  assert.equal(again.backoffMs, 90_000);
  assert.equal(again.backoffUntil, atExpiry + 6000 + 90_000);
  assert.equal(again.reason, "429");
  assert.equal(again.probeInFlight, false);
});

/* --------------------------------------------------------------------------------------------- */
/* M-03: synchronous atomic claim + reservations as pending buffer/pacing                         */
/* --------------------------------------------------------------------------------------------- */

test("R123r2 M-03: local reservation counts as pending memory buffer and 45s pacing, expires automatically and converts to observed state", () => {
  const now = T0 + 10_000;
  // 9000MB: pending heavy alone needs 8192MB (admits); an extra heavy reservation needs 10240MB
  // (rejects); a light pending task plus the heavy reservation needs 8704MB (admits).
  const baseHost = (extra = {}) => schedHost("srv-a", { signal: { sampledAt: now, availMemMB: 9000 }, ...extra });
  // Exact room for the pending heavy task alone: 6144 + 2048(heavy) + 100.
  const alone = scheduler.evaluateElasticSchedule({ now, hosts: [baseHost()], taskWeight: "heavy" }).hosts[0];
  assert.equal(alone.admitted, true);

  // A live local heavy reservation adds another 2048MB pending buffer -> no room.
  const reservation = { id: "res-1", serverId: "srv-a", taskWeight: "heavy", claimedAt: now - 1000, expiresAt: now + 44_000, probe: false, knownSessionIds: [] };
  const withReservation = scheduler.evaluateElasticSchedule({ now, hosts: [baseHost()], taskWeight: "heavy", reservations: [reservation] }).hosts[0];
  assert.equal(withReservation.admitted, false);
  assert.equal(withReservation.pendingBufferMB, 2048);
  assert.match(withReservation.reason, /可用.*需要.*含基础保留/);
  // With a light pending task the existing heavy reservation still fits: required 6144+2048+512=8704 < 10244 avail.
  const lightWithReservation = scheduler.evaluateElasticSchedule({ now, hosts: [baseHost()], taskWeight: "light", reservations: [reservation] }).hosts[0];
  assert.equal(lightWithReservation.pendingBufferMB, 2048);
  assert.equal(lightWithReservation.pendingTaskBufferMB, 512);
  assert.equal(lightWithReservation.requiredMemMB, 8704);
  assert.equal(lightWithReservation.admitted, false);
  assert.equal(lightWithReservation.elasticState, "warming", "memory fits, but the live reservation still owns the 45s pacing lock");

  // Reservation alone (even without room issue) imposes its own 45s pacing lock.
  const spacious = schedHost("srv-a", { signal: { sampledAt: now, availMemMB: 64_000 } });
  const paced = scheduler.evaluateElasticSchedule({ now, hosts: [spacious], taskWeight: "heavy", reservations: [reservation] }).hosts[0];
  assert.equal(paced.admitted, false);
  assert.equal(paced.elasticState, "warming");
  assert.equal(paced.reason, "观察中(剩44s)");

  // Expired reservation release automatically (now >= expiresAt).
  const expired = scheduler.evaluateElasticSchedule({ now: now + 44_000, hosts: [schedHost("srv-a", { signal: { sampledAt: now + 44_000, availMemMB: 6144 + 2048 + 100 } })], taskWeight: "heavy", reservations: [reservation] }).hosts[0];
  assert.equal(expired.admitted, true);
  assert.equal(expired.pendingBufferMB, 0);

  // A new observed session appears -> reservation converts to observed state (no double pending buffer).
  const observedHost = schedHost("srv-a", {
    runningCount: 1,
    running: [{ weight: "heavy" }],
    sessions: [{ id: "new-session", status: "running", createdAt: iso(now - 500), updatedAt: iso(now), labels: {} }],
    signal: { sampledAt: now, availMemMB: 64_000 },
  });
  const converted = scheduler.evaluateElasticSchedule({ now, hosts: [observedHost], taskWeight: "heavy", reservations: [{ ...reservation, knownSessionIds: ["old-session"] }] }).hosts[0];
  assert.equal(converted.pendingBufferMB, 0, "observed reservation is no longer pending");
  assert.equal(converted.elasticState, "warming", "the real new session still drives the 45s pacing lock");
});

test("R123r2 M-03: HostLoadService.tryClaimDispatch is synchronous/atomic, claim:true reserves the top host, read-only calls have zero side effects, concurrent claims never double-grab", async () => {
  let now = T0 + 200_000;
  const hosts = [{ serverId: "srv-a", label: "A桌机" }];
  const agents = { "srv-a": [] };
  const telemetryByHost = { "srv-a": buildSignal("srv-a", { cpuCores: 16, cpuAvg60s: 0.1, availMemMB: 30_000, sampledAt: now - 1000 }) };
  const { paseo } = r2PaseoWithTelemetry({ hosts, agents, telemetryByHost });
  const service = createHostLoadService({
    getSettings: () => ({ ...r2Settings(["A桌机", "srv-a"]), preferredTargetHost: undefined }),
    now: () => now,
    perHostTimeoutMs: 400,
    directoryTimeoutMs: 400,
    overallTimeoutMs: 2000,
  });
  assert.equal(typeof service.tryClaimDispatch, "function", "HostLoadService must expose sync tryClaimDispatch");
  const tool = createListHostLoadTool({ service });
  const ctx = toolContext(paseo);
  const inputParsed = tool.input.safeParse({ claim: true });
  assert.equal(inputParsed.success, true, "claim is a valid optional input");
  assert.equal(tool.input.safeParse({ intent: "dispatch" }).success, true, "intent:dispatch alias is valid too");

  // Read-only calls (with or without claim:false) leave zero reservations and no claim field.
  const before = await tool.execute({}, ctx);
  assert.equal(before.structuredContent.claim, undefined);
  assert.equal(service.getActiveReservations().length, 0);
  const inspect = await tool.execute({ claim: false }, ctx);
  assert.equal(inspect.structuredContent.claim, undefined);
  assert.equal(service.getActiveReservations().length, 0);
  assert.equal(before.structuredContent.recommendedOrder[0].serverId, "srv-a");

  // tryClaimDispatch returns synchronously (not a Promise) and grants the healthy host.
  const direct = service.tryClaimDispatch("srv-a", "heavy");
  assert.equal(typeof direct.then, "undefined", "tryClaimDispatch must be synchronous");
  assert.equal(direct.granted, true);
  assert.equal(direct.serverId, "srv-a");
  assert.equal(direct.claim.probe, false);
  assert.equal(direct.claim.expiresAt, now + 45_000);
  assert.equal(service.getActiveReservations().length, 1);

  // Immediately after claim the host is warming for further tasks (pending buffer + local pacing).
  const afterClaim = await tool.execute({}, ctx);
  assert.equal(afterClaim.structuredContent.hosts[0].elasticState, "warming");
  assert.equal(afterClaim.structuredContent.recommendedOrder.length, 0);
  const refused = await tool.execute({ claim: true }, ctx);
  assert.equal(refused.structuredContent.claim.granted, false);
  assert.equal(service.getActiveReservations().length, 1, "a refused claim never adds a second reservation");

  // Expiry releases automatically: 45s local reservation TTL.
  now += 45_000;
  assert.equal(service.getActiveReservations().length, 0);
  const released = await tool.execute({ claim: true }, ctx);
  assert.equal(released.structuredContent.claim.granted, true);
  assert.equal(released.structuredContent.claim.claim.probe, false);
  // The tool attached claim is directly the claim outcome with reservation details.
  assert.equal(released.structuredContent.claim.claim.serverId, "srv-a");
  assert.equal(service.getActiveReservations().length, 1);

  // Fresh service to test observed conversion: a new real session absorbs the reservation.
  let now2 = T0 + 300_000;
  const paseo2 = r2PaseoWithTelemetry({
    hosts,
    agents: { "srv-a": [] },
    telemetryByHost: { "srv-a": buildSignal("srv-a", { cpuCores: 16, cpuAvg60s: 0.1, availMemMB: 30_000, sampledAt: now2 - 1000 }) },
  }).paseo;
  const service2 = createHostLoadService({ getSettings: () => ({ ...r2Settings(["A桌机", "srv-a"]), preferredTargetHost: undefined }), now: () => now2, perHostTimeoutMs: 400, directoryTimeoutMs: 400, overallTimeoutMs: 2000 });
  const tool2 = createListHostLoadTool({ service: service2 });
  const claim2 = await tool2.execute({ claim: true, taskWeight: "heavy" }, toolContext(paseo2));
  assert.equal(claim2.structuredContent.claim.granted, true);
  assert.equal(service2.getActiveReservations().length, 1);
  // Target host observes the newly dispatched session before local reservation expiry.
  paseo2.hosts.client = (() => {
    const original = paseo2.hosts.client;
    return async (serverId) => {
      const client = await original(serverId);
      return {
        ...client,
        workspaces: client.workspaces,
        agents: {
          list: async () => ({
            entries: [{ agent: { id: "observed-new", status: "initializing", createdAt: iso(now2 - 500), updatedAt: iso(now2 - 500), labels: {} } }],
            pageInfo: { hasMore: false, nextCursor: null, totalCount: 1 },
          }),
        },
        dispose: async () => {},
      };
    };
  })();
  now2 += 5000;
  const observed = await tool2.execute({}, toolContext(paseo2));
  assert.equal(service2.getActiveReservations().length, 0, "reservation converts to observed state when the new session appears");
  assert.equal(observed.structuredContent.hosts[0].elasticState, "warming");
  assert.equal(observed.structuredContent.hosts[0].pendingBufferMB, 0);
});

test("R123r2 M-03: half-open probe claim is exclusive within one plugin instance; concurrent claim:true calls yield exactly one probe", async () => {
  const expireAt = T0 + 45_000;
  let now = expireAt;
  const failedSession = hostAgent("bad", "error", T0, { lastError: "429" });
  const hosts = [{ serverId: "srv-a", label: "半开主机" }];
  const agents = { "srv-a": [failedSession] };
  const telemetryByHost = { "srv-a": buildSignal("srv-a", { cpuCores: 16, cpuAvg60s: 0.1, availMemMB: 30_000, sampledAt: now - 1000 }) };
  const { paseo } = r2PaseoWithTelemetry({ hosts, agents, telemetryByHost });
  const service = createHostLoadService({
    getSettings: () => ({ ...r2Settings(["半开主机", "srv-a"]), preferredTargetHost: undefined }),
    now: () => now,
    perHostTimeoutMs: 400,
    directoryTimeoutMs: 400,
    overallTimeoutMs: 2000,
  });
  const tool = createListHostLoadTool({ service });
  const ctx = () => toolContext(paseo);
  const [first, second] = await Promise.all([
    tool.execute({ claim: true, taskWeight: "heavy" }, ctx()),
    tool.execute({ claim: true, taskWeight: "heavy" }, ctx()),
  ]);
  const outcomes = [first.structuredContent.claim, second.structuredContent.claim];
  const granted = outcomes.filter((c) => c.granted);
  assert.equal(granted.length, 1, "exactly one concurrent caller may own the single half-open probe");
  assert.equal(granted[0].serverId, "srv-a");
  assert.equal(granted[0].claim.probe, true);
  assert.equal(outcomes.filter((c) => !c.granted).length, 1);
  assert.equal(service.getActiveReservations().filter((r) => r.serverId === "srv-a").length, 1);
  const refusedReason = outcomes.find((c) => !c.granted).reason;
  assert.equal(typeof refusedReason, "string");
  assert.ok(refusedReason.length > 0);

  // A third attempt also cannot steal the slot while the local probe reservation is alive.
  const third = await tool.execute({ claim: true, taskWeight: "heavy" }, ctx());
  assert.equal(third.structuredContent.claim.granted, false);

  // Non-half-open refusal surface: a full host returns a clear refusal and no reservation.
  const fullService = createHostLoadService({
    getSettings: () => ({ ...r2Settings(["满机", "srv-full"]), preferredTargetHost: undefined }),
    now: () => T0 + 10_000,
    perHostTimeoutMs: 300,
    directoryTimeoutMs: 300,
    overallTimeoutMs: 1500,
  });
  const fullPaseo = r2PaseoWithTelemetry({ hosts: [{ serverId: "srv-full", label: "满机" }], agents: { "srv-full": [] }, telemetryByHost: { "srv-full": buildSignal("srv-full", { state: "full", cpuAvg60s: 0.9, sampledAt: T0 + 9000 }) } }).paseo;
  const fullTool = createListHostLoadTool({ service: fullService });
  const fullClaim = await fullTool.execute({ claim: true }, toolContext(fullPaseo));
  assert.equal(fullClaim.structuredContent.claim.granted, false);
  assert.equal(fullClaim.structuredContent.claim.reason, "暂无可承接主机");
  assert.equal(fullService.getActiveReservations().length, 0);
});

/* --------------------------------------------------------------------------------------------- */
/* M-04: time validity                                                                            */
/* --------------------------------------------------------------------------------------------- */

test("R123r2 M-04: future samples, huge clock, NaN/Infinity now and rollback resurrection are never trusted as valid", () => {
  const futureHost = (now, sampledAt, runningCount = 0) => schedHost("srv-a", { runningCount, signal: { sampledAt }, telemetry: buildSignal("srv-a", { sampledAt, availMemMB: 40_000 }) });
  // Future 1h.
  const future = scheduler.evaluateElasticSchedule({ now: T0 + 1000, hosts: [futureHost(T0 + 1000, T0 + 3_601_000)] }).hosts[0];
  assert.notEqual(future.telemetryStatus, "valid");
  assert.notEqual(future.elasticState, "open");
  assert.equal(future.admitted, true, "zero-running missing/invalid time may only get the conservative degraded 1-slot");
  assert.equal(future.elasticState, "degraded");
  assert.equal(future.score, undefined);
  const futureBusy = scheduler.evaluateElasticSchedule({ now: T0 + 1000, hosts: [futureHost(T0 + 1000, T0 + 3_601_000, 1)] }).hosts[0];
  assert.equal(futureBusy.admitted, false);

  // Huge finite now (~8.988e307).
  const huge = scheduler.evaluateElasticSchedule({ now: 8.988e307, hosts: [futureHost(8.988e307, T0)] }).hosts[0];
  assert.equal(huge.telemetryStatus, "stale");
  assert.equal(huge.elasticState, "degraded");
  assert.equal(huge.score, undefined);

  // Stale then clock rollback far before sampledAt must not resurrect the signal as fresh/open.
  const stale = scheduler.evaluateElasticSchedule({ now: T0 + 100_000, hosts: [futureHost(T0 + 100_000, T0)] }).hosts[0];
  assert.equal(stale.telemetryStatus, "stale");
  const rolledBack = scheduler.evaluateElasticSchedule({ now: T0 - 100_000, hosts: [futureHost(T0 - 100_000, T0)] }).hosts[0];
  assert.notEqual(rolledBack.telemetryStatus, "valid");
  assert.notEqual(rolledBack.elasticState, "open");
  assert.equal(rolledBack.score, undefined);

  // NaN / Infinity now must not be coerced to zero and trusted.
  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const bad = scheduler.evaluateElasticSchedule({ now: badNow, hosts: [futureHost(badNow, T0)] }).hosts[0];
    assert.notEqual(bad.telemetryStatus, "valid", `now=${String(badNow)} must not be valid`);
    assert.notEqual(bad.elasticState, "open");
    assert.equal(bad.score, undefined);
  }

  // A small central skew allowance is still accepted when within the defined tolerance.
  const table = telemetry.HOST_TELEMETRY_TIMING;
  assert.ok(table && typeof table.maxFutureSkewMs === "number" && table.maxFutureSkewMs >= 0 && table.maxFutureSkewMs <= 10_000);
  const tinySkew = scheduler.evaluateElasticSchedule({ now: T0 - Math.min(1000, table.maxFutureSkewMs), hosts: [futureHost(T0 - Math.min(1000, table.maxFutureSkewMs), T0)] }).hosts[0];
  assert.equal(tinySkew.telemetryStatus, "valid");
  assert.equal(tinySkew.elasticState, "open");
});

/* --------------------------------------------------------------------------------------------- */
/* M-05: CPU cold start and fixed 4-window conservative denominator                               */
/* --------------------------------------------------------------------------------------------- */

function cpuSnap(busy, idle) {
  return [{ model: "test-cpu", speed: 1000, times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }];
}

test("R123r2 M-05: CPU baseline is unknown/warm-up (not 0%), missing windows use conservative denominator and a single spike weighs at most 1/4", () => {
  const avg = telemetry.createCpuRollingAverager();
  let busy = 0;
  let idle = 0;
  assert.equal(avg.ready, false);
  const baseline = avg.record(cpuSnap(busy, idle));
  assert.equal(avg.ready, false, "baseline is not a measured window");
  assert.equal(baseline, 1, "unknown warm-up is conservatively treated as 100% busy, never 0%");
  assert.deepEqual([...avg.windows], []);

  // Four real idle windows: after 1/2/3 windows the missing ones are conservative 100%, only the fourth is a true 0%.
  const values = [];
  for (let i = 0; i < 4; i += 1) {
    idle += 100; // 0% busy window
    values.push(avg.record(cpuSnap(busy, idle)));
    assert.equal(avg.ready, i === 3);
  }
  assert.deepEqual(values, [0.75, 0.5, 0.25, 0]);
  assert.equal(avg.average, 0);

  // A single 100% spike among zeros can only contribute 1/4 to the true 60s average.
  const spike = telemetry.createCpuRollingAverager();
  let b = 0;
  let d = 0;
  spike.record(cpuSnap(b, d));
  const spikeValues = [];
  for (let i = 0; i < 4; i += 1) {
    if (i === 0) b += 100; // 100% busy
    else d += 100; // 0% busy
    spikeValues.push(spike.record(cpuSnap(b, d)));
  }
  assert.deepEqual(spikeValues, [1, 0.75, 0.5, 0.25]);
  assert.equal(spike.ready, true);
  assert.equal(spike.average, 0.25);
  d += 100;
  assert.equal(spike.record(cpuSnap(b, d)), 0, "fifth idle window evicts the spike");
});

function publisherHarness({ feed, memory, settings, paseo, transport }) {
  let now = T0;
  const writes = [];
  const pub = telemetry.createHostTelemetryPublisher({
    serverId: "srv-target",
    transport: transport ?? {
      async read() {
        return null;
      },
      async write(api, signal) {
        writes.push({ at: now, signal: structuredClone(signal) });
        return true;
      },
    },
    getPaseo: () => paseo ?? null,
    now: () => now,
    sampleCpuTimes: () => feed.now(),
    sampleMemory: async () => memory ?? { availMemMB: 20_000, basis: "linux-memavailable", fallback: false },
    getActivity: settings?.getActivity,
    getSettings: () => ({ hostRole: "interactive", paused: false }),
  });
  return {
    pub,
    writes,
    get now() {
      return now;
    },
    setNow(v) {
      now = v;
    },
    async step(busyDelta, idleDelta, advance = 15_000) {
      feed.add(busyDelta, idleDelta);
      now += advance;
      return pub.sampleNow();
    },
  };
}

function newFeed() {
  const counters = { busy: 100, idle: 900 };
  return {
    counters,
    now: () => cpuSnap(counters.busy, counters.idle),
    add(busyDelta, idleDelta) {
      counters.busy += busyDelta;
      counters.idle += idleDelta;
    },
  };
}

test("R123r2 M-05/S-04: publisher never publishes the baseline 0%; warm-up is silent, startup saturation stays full, and retry after refusal truly writes", async () => {
  const feed = newFeed();
  const h = publisherHarness({ feed });
  const warm = await h.pub.sampleNow();
  assert.equal(warm.published, false, "baseline sample must not publish a 0% open signal");
  assert.equal(warm.skippedReason, "cpu_warmup");
  assert.equal(h.writes.length, 0);
  assert.notEqual(h.pub.state, "open", "warm-up state is conservative");
  assert.equal(h.pub.lastPublished, null);

  // Four idle windows: silent for the first three, first publish only when the 60s average is real (0%).
  for (let i = 0; i < 3; i += 1) {
    const r = await h.step(0, 100);
    assert.equal(r.published, false);
    assert.equal(r.skippedReason, "cpu_warmup");
  }
  assert.equal(h.writes.length, 0);
  const ready = await h.step(0, 100);
  assert.equal(ready.published, true);
  assert.equal(ready.signal.cpuAvg60s, 0);
  assert.equal(ready.signal.state, "open");
  assert.equal(h.writes.length, 1);
  h.pub.dispose();

  // Startup under 100% CPU: after warm-up the first real signal is full, never open.
  const hotFeed = newFeed();
  const hot = publisherHarness({ feed: hotFeed });
  await hot.pub.sampleNow();
  let last;
  for (let i = 0; i < 4; i += 1) last = await hot.step(100, 0);
  assert.equal(last.published, true);
  assert.equal(last.signal.cpuAvg60s, 1);
  assert.equal(last.signal.state, "full");
  assert.equal(hot.writes.length, 1);
  assert.equal(scheduler.evaluateElasticSchedule({ now: hot.now, hosts: [schedHost("srv-target", { telemetry: last.signal, signal: { sampledAt: hot.now }, runningCount: 0 })] }).hosts[0].admitted, false);
  hot.pub.dispose();

  // S-04 mutation-killer: first write refused -> lastPublished stays null; retry truly writes and then updates lastPublished.
  const retryFeed = newFeed();
  let allowWrite = false;
  const retryWrites = [];
  const retry = publisherHarness({
    feed: retryFeed,
    transport: {
      async read() {
        return null;
      },
      async write(api, signal) {
        if (!allowWrite) return false;
        retryWrites.push(structuredClone(signal));
        return true;
      },
    },
  });
  await retry.pub.sampleNow();
  for (let i = 0; i < 4; i += 1) await retry.step(30, 70);
  assert.equal(retryWrites.length, 0);
  assert.equal(retry.pub.lastPublished, null, "refused write must not update lastPublished");
  allowWrite = true;
  const retried = await retry.step(30, 70);
  assert.equal(retried.published, true, "next sample after refusal actually writes");
  assert.equal(retryWrites.length, 1, "a real second write occurred");
  assert.equal(retried.signal.cpuAvg60s, 0.3);
  assert.equal(retry.pub.lastPublished !== null, true, "lastPublished updates only after a successful write");
  assert.equal(retry.pub.lastPublished.cpuAvg60s, 0.3);
  retry.pub.dispose();
});

/* --------------------------------------------------------------------------------------------- */
/* M-06: taskWeight pending buffer in admission and net memory                                   */
/* --------------------------------------------------------------------------------------------- */

test("R123r2 M-06/O-01: pending taskWeight is included in required memory (light differs from heavy) and denial explains available/required incl. base reserve", () => {
  const now = T0 + 5000;
  const base = telemetry.getHostRoleProfile("interactive").baseReserveMB;
  assert.equal(base, 6144);
  const host = () => schedHost("srv-a", { signal: { sampledAt: now, availMemMB: base + 600, cpuCores: 8, cpuAvg60s: 0.2 } });
  const heavyDefault = scheduler.evaluateElasticSchedule({ now, hosts: [host()] }).hosts[0];
  assert.equal(heavyDefault.taskWeight, "heavy");
  assert.equal(heavyDefault.admitted, false, "heavy pending needs 2048MB but only 600MB sits above the base reserve");
  assert.equal(heavyDefault.elasticState, "full");
  assert.match(heavyDefault.reason, /可用/);
  assert.match(heavyDefault.reason, /需要/);
  assert.match(heavyDefault.reason, /含基础保留/);
  assert.doesNotMatch(heavyDefault.reason, /余0\.0GB<0\.0GB/);
  assert.equal(heavyDefault.runningBufferMB, 0);
  assert.equal(heavyDefault.pendingTaskBufferMB, 2048);
  assert.equal(heavyDefault.requiredMemMB, base + 2048);

  const light = scheduler.evaluateElasticSchedule({ now, hosts: [host()], taskWeight: "light" }).hosts[0];
  assert.equal(light.taskWeight, "light");
  assert.equal(light.admitted, true, "light pending only needs 512MB of the 600MB headroom");
  assert.equal(light.pendingTaskBufferMB, 512);
  assert.equal(light.requiredMemMB, base + 512);
  assert.ok(Math.abs(light.netFreeMemGB - (600 - 512) / 1024) < 1e-9, "net memory deducts pending task buffer too");
  assert.equal(light.reason, "可承接(净余6.4核/0.1GB)");
  const heavyExplicit = scheduler.evaluateElasticSchedule({ now, hosts: [host()], taskWeight: "heavy" }).hosts[0];
  assert.deepEqual(heavyExplicit.reason, heavyDefault.reason);
  assert.equal(light.admitted !== heavyExplicit.admitted, true);
});

/* --------------------------------------------------------------------------------------------- */
/* S-01: transport filters and fail-over                                                          */
/* --------------------------------------------------------------------------------------------- */

test("R123r2 S-01: archivingAt/background are excluded, preferred background never wins, and write failure falls through to the next resident candidate", async () => {
  const entries = [
    { id: "w-archiving", workspaceDirectory: "C:\\work\\archiving", archivingAt: iso(T0) },
    { id: "w-bg-pref", workspaceDirectory: "C:\\work\\preferred-bg", background: true },
    { id: "w-bg", workspaceDirectory: "C:\\work\\bg", background: true },
    { id: "w-a", workspaceDirectory: "C:\\work\\a" },
    { id: "w-b", workspaceDirectory: "C:\\work\\b" },
  ];
  assert.equal(transport.selectTelemetryWorkspace(entries)?.id, "w-a", "archivingAt and all background:true entries are skipped");
  assert.equal(transport.selectTelemetryWorkspace(entries, "C:\\work\\preferred-bg")?.id, "w-a", "preferred background workspace is still excluded");
  assert.equal(transport.selectTelemetryWorkspace([entries[0], entries[1], entries[2]]), null);
  // 0.22.4 descriptor has no archivedAt; archivingAt non-empty is the authoritative archiving signal, null/empty is active.
  assert.equal(transport.selectTelemetryWorkspace([{ id: "w-null", workspaceDirectory: "C:\\work\\null", archivingAt: null }, entries[3]])?.id, "w-null");

  const attempts = [];
  const api = {
    workspaces: {
      list: async () => ({ entries, pageInfo: { hasMore: false, nextCursor: null } }),
      ref: (id) => ({
        setMetadata: async (patch) => {
          attempts.push(id);
          if (id === "w-a") throw new Error("EACCES C:\\Users\\alice\\secret token=abc123");
          writes.push({ id, patch });
        },
      }),
      create: async () => {
        throw new Error("must not create");
      },
      open: async () => {
        throw new Error("must not open");
      },
    },
  };
  const writes = [];
  const signal = telemetry.buildHostTelemetrySignal({ serverId: "srv-target", state: "open", role: "interactive", cpuCores: 8, cpuAvg60s: 0.2, availMemMB: 20_000, sampledAt: T0 });
  const tr = transport.createWorkspaceMetadataTelemetryTransport();
  assert.equal(await tr.write(api, signal), true, "first candidate failing must fall through, not abort");
  assert.deepEqual(attempts, ["w-a", "w-b"], "writes attempted in candidate order until success");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id, "w-b");
  assert.deepEqual(Object.keys(writes[0].patch), [transport.HOST_TELEMETRY_METADATA_KEY]);
});

/* --------------------------------------------------------------------------------------------- */
/* S-02: real runningCount from local API when available; startup handle absence documented      */
/* --------------------------------------------------------------------------------------------- */

test("R123r2 S-02: publisher uses real local running sessions from the captured Paseo API for working keepalive", async () => {
  const feed2 = newFeed();
  let listed2 = 0;
  const paseo2 = { agents: { list: async () => { listed2 += 1; return { entries: [{ agent: { id: "r", status: "running", labels: {} } }], pageInfo: { hasMore: false, nextCursor: null } }; } } };
  const h2 = publisherHarness({ feed: feed2, paseo: paseo2 });
  await h2.pub.sampleNow(); // baseline
  for (let i = 0; i < 4; i += 1) await h2.step(30, 70); // windows at +15..+60; ready publish at +60
  assert.equal(h2.writes.length, 1);
  assert.equal(listed2 > 0, true, "publisher queried the real local agents list");
  const baselineAt = h2.pub.lastPublished.sampledAt;
  const results = [];
  for (let i = 0; i < 4; i += 1) results.push(await h2.step(30, 70)); // +15,+30,+45,+60
  const at45 = results.find((r) => h2.writes.some((w) => w.at === baselineAt + 45_000));
  assert.equal(at45?.decision?.publish ?? false, false, "working host does not use the 45s idle heartbeat");
  const at60 = h2.writes.find((w) => w.at === baselineAt + 60_000);
  assert.ok(at60, "real runningCount>0 triggers the 60s working keepalive");
  assert.equal(h2.writes.some((w) => w.at === baselineAt + 45_000), false);
  h2.pub.dispose();
});

/* --------------------------------------------------------------------------------------------- */
/* S-03: sparse idle heartbeat <= TTL/2 and controller still ranks by hardware after 4 idle min  */
/* --------------------------------------------------------------------------------------------- */

test("R123r2 S-03: centralized timing table, idle heartbeat every <=TTL/2, and controller still ranks by hardware after 4 idle minutes", () => {
  const table = telemetry.HOST_TELEMETRY_TIMING;
  assert.ok(table, "HOST_TELEMETRY_TIMING table must exist");
  assert.equal(table.ttlMs, 90_000);
  assert.ok(table.idleHeartbeatMs > 0 && table.idleHeartbeatMs <= table.ttlMs / 2, `idle heartbeat ${table.idleHeartbeatMs} must be <= TTL/2`);
  assert.equal(table.workingKeepaliveMs, 60_000);
  assert.equal(table.minPublishIntervalMs, 30_000);
  assert.equal(table.cpuSampleIntervalMs, 15_000);
  assert.equal(table.maxFutureSkewMs <= 10_000, true);
  assert.equal(table.idleHeartbeatMs, 45_000);

  const baseA = buildSignal("srv-high", { cpuCores: 16, cpuAvg60s: 0.1, availMemMB: 30_000, sampledAt: T0 });
  const baseB = buildSignal("srv-low", { cpuCores: 4, cpuAvg60s: 0.1, availMemMB: 10_000, sampledAt: T0 });
  const baselines = new Map([
    ["srv-high", { sampledAt: baseA.sampledAt, state: baseA.state, netFreeMemBucketGB: baseA.netFreeMemBucketGB, cpuAvg60s: baseA.cpuAvg60s }],
    ["srv-low", { sampledAt: baseB.sampledAt, state: baseB.state, netFreeMemBucketGB: baseB.netFreeMemBucketGB, cpuAvg60s: baseB.cpuAvg60s }],
  ]);
  const last = { "srv-high": baseA, "srv-low": baseB };
  const heartbeats = { "srv-high": [], "srv-low": [] };
  for (let elapsed = 15_000; elapsed <= 240_000; elapsed += 15_000) {
    for (const [id, base] of [["srv-high", baseA], ["srv-low", baseB]]) {
      const signal = { ...base, sampledAt: T0 + elapsed };
      const d = telemetry.evaluateTelemetryDeadband({ signal, lastPublished: baselines.get(id), working: false });
      if (d.publish) {
        assert.ok(d.reasons.includes("idle_heartbeat"), "idle steady publish is the sparse heartbeat");
        baselines.set(id, { sampledAt: signal.sampledAt, state: signal.state, netFreeMemBucketGB: signal.netFreeMemBucketGB, cpuAvg60s: signal.cpuAvg60s });
        last[id] = signal;
        heartbeats[id].push(elapsed);
      }
    }
  }
  assert.deepEqual(heartbeats["srv-high"], [45_000, 90_000, 135_000, 180_000, 225_000], "sparse idle heartbeats every 45s, not 0 writes and not every 15s");
  assert.equal(heartbeats["srv-low"].length, 5);
  // At T0+240_000 the controller receives the T0+225_000 heartbeat: age 15s <=90s TTL, still valid.
  const end = T0 + 240_000;
  const result = scheduler.evaluateElasticSchedule({
    now: end,
    hosts: [
      schedHost("srv-high", { telemetry: last["srv-high"], signal: { sampledAt: last["srv-high"].sampledAt } }),
      schedHost("srv-low", { telemetry: last["srv-low"], signal: { sampledAt: last["srv-low"].sampledAt } }),
    ],
  });
  assert.equal(result.hosts.every((h) => h.telemetryStatus === "valid"), true, "idle heartbeat keeps telemetry fresh for the controller");
  assert.deepEqual(result.recommendedOrder.map((h) => h.serverId), ["srv-high", "srv-low"], "hardware ranking still works after 4 idle minutes");

  // Working hosts at 45s do NOT use idle heartbeat; they wait for the 60s working keepalive.
  const workingSignal = { ...baseA, sampledAt: T0 + 45_000 };
  const workingAt45 = telemetry.evaluateTelemetryDeadband({ signal: workingSignal, lastPublished: baselines.get("srv-high"), working: true });
  // lastPublished in loop is at T0+225000; use a fresh baseline at T0 for clarity.
  const freshBase = { sampledAt: T0, state: baseA.state, netFreeMemBucketGB: baseA.netFreeMemBucketGB, cpuAvg60s: baseA.cpuAvg60s };
  assert.equal(telemetry.evaluateTelemetryDeadband({ signal: { ...baseA, sampledAt: T0 + 45_000 }, lastPublished: freshBase, working: true }).publish, false);
  assert.equal(telemetry.evaluateTelemetryDeadband({ signal: { ...baseA, sampledAt: T0 + 60_000 }, lastPublished: freshBase, working: true }).reasons.includes("working_keepalive"), true);
  void workingAt45;
});

/* --------------------------------------------------------------------------------------------- */
/* O-02: Windows fallback distinguishable + conservative + circuit breaker                       */
/* --------------------------------------------------------------------------------------------- */

test("R123r2 O-02: fallback memory basis is visible in the signal, treated conservatively by scheduler, and Windows query failure has bounded backoff", async () => {
  assert.equal(typeof telemetry.computeWindowsQueryBackoffMs, "function", "Windows query circuit backoff helper must exist");
  const delays = [1, 2, 3, 4, 5, 6].map((n) => telemetry.computeWindowsQueryBackoffMs(n));
  assert.equal(delays.every((v) => Number.isFinite(v) && v >= 30_000 && v <= 300_000), true);
  assert.equal(delays[1] > delays[0], true, "consecutive failures back off");
  assert.equal(delays.at(-1), 300_000, "bounded/capped circuit open window");
  assert.equal(delays.at(-2), 300_000);

  const fallbackSample = await telemetry.sampleAvailableMemMB({ platform: "win32", runWindowsQuery: async () => { throw new Error("denied at C:\\Users\\alice\\secret"); }, freememBytes: () => 4 * 1024 * 1024 * 1024 });
  assert.equal(fallbackSample.fallback, true);
  assert.equal(fallbackSample.basis, "fallback-os-freemem");
  const signal = telemetry.buildHostTelemetrySignal({
    serverId: "srv-fb",
    state: "open",
    role: "interactive",
    cpuCores: 8,
    cpuAvg60s: 0.1,
    availMemMB: 64_000,
    sampledAt: T0,
    memoryBasis: fallbackSample.basis,
  });
  assert.equal(signal.memoryBasis, "fallback-os-freemem", "fallback basis is carried in the outward signal without internal paths/secrets");
  assert.doesNotMatch(JSON.stringify(signal), /alice|secret|denied/i);
  const parsed = telemetry.hostTelemetrySignalSchema.parse({ ...signal });
  assert.equal(parsed.memoryBasis, "fallback-os-freemem");
  const nativeSignal = telemetry.buildHostTelemetrySignal({ serverId: "srv-native", state: "open", role: "interactive", cpuCores: 8, cpuAvg60s: 0.1, availMemMB: 64_000, sampledAt: T0, memoryBasis: "windows-min-avail-commit" });
  assert.equal(nativeSignal.memoryBasis, "windows-min-avail-commit");

  // Fallback period is conservatively degraded even though stale-free state says open and memory appears ample.
  const degraded = scheduler.evaluateElasticSchedule({ now: T0, hosts: [schedHost("srv-fb", { telemetry: signal })] }).hosts[0];
  assert.equal(degraded.admitted, true);
  assert.equal(degraded.elasticState, "degraded", "fallback memory cannot unlock normal open admission");
  assert.equal(degraded.reason, "内存回退降级(0在跑可接1路)");
  assert.equal(degraded.score, undefined);
  const degradedBusy = scheduler.evaluateElasticSchedule({ now: T0, hosts: [schedHost("srv-fb", { runningCount: 2, telemetry: signal })] }).hosts[0];
  assert.equal(degradedBusy.admitted, false);
  assert.equal(degradedBusy.reason, "内存回退降级(2在跑暂缓)");
  const native = scheduler.evaluateElasticSchedule({ now: T0, hosts: [schedHost("srv-native", { telemetry: nativeSignal })] }).hosts[0];
  assert.equal(native.elasticState, "open");
  assert.equal(native.admitted, true);

  // Publisher carries the fallback basis in what it writes.
  const feed = newFeed();
  let now = T0;
  const writes = [];
  const pub = telemetry.createHostTelemetryPublisher({
    serverId: "srv-target",
    transport: { async read() { return null; }, async write(api, sig) { writes.push(sig); return true; } },
    now: () => now,
    sampleCpuTimes: () => feed.now(),
    sampleMemory: async () => fallbackSample,
    getActivity: () => ({ runningCount: 0, activeFollowers: 0 }),
    getSettings: () => ({ hostRole: "interactive", paused: false }),
  });
  await pub.sampleNow();
  for (let i = 0; i < 4; i += 1) { feed.add(0, 100); now += 15_000; await pub.sampleNow(); }
  assert.equal(writes.length, 1);
  assert.equal(writes[0].memoryBasis, "fallback-os-freemem");
  pub.dispose();
});

/* --------------------------------------------------------------------------------------------- */
/* O-03: sampling/timer exceptions degrade, never unhandled rejection                            */
/* --------------------------------------------------------------------------------------------- */

test("R123r2 O-03: sample exceptions resolve as degraded results and the timer chain catches failures without unhandled rejection", async () => {
  let calls = 0;
  let timerCallback = null;
  const pub = telemetry.createHostTelemetryPublisher({
    serverId: "srv-target",
    transport: { async read() { return null; }, async write() { return true; } },
    now: () => {
      calls += 1;
      if (calls <= 3) throw new Error("clock exploded at C:\\Users\\alice\\secret token=abc123");
      return T0 + calls * 1000;
    },
    setTimer: (callback) => {
      timerCallback = callback;
      return 1;
    },
    clearTimer: () => {},
    sampleCpuTimes: () => cpuSnap(0, 0),
    sampleMemory: async () => ({ availMemMB: 20_000, basis: "linux-memavailable", fallback: false }),
    getSettings: () => ({ hostRole: "interactive", paused: false }),
  });
  // Direct sample must resolve, not reject, and must not leak the raw error text.
  const direct = await pub.sampleNow();
  assert.equal(direct.published, false);
  assert.equal(direct.skippedReason, "sample_error");
  assert.doesNotMatch(JSON.stringify(direct), /alice|secret|exploded|abc123/);

  let unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    pub.start();
    assert.equal(typeof timerCallback, "function", "publisher registered a timer");
    const first = timerCallback;
    first();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(unhandled.length, 0, "a throwing sample inside the timer chain must not become an unhandled rejection");
    assert.equal(calls >= 2, true);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    pub.dispose();
  }
});

/* --------------------------------------------------------------------------------------------- */
/* Prompt / engines                                                                               */
/* --------------------------------------------------------------------------------------------- */

test("R123r2 prompt: mounted guidance tells the controller to call list_host_load with claim:true once, and correctness does not depend on it", () => {
  const mounted = ORCHESTRATOR_CORE_RULES;
  assert.match(mounted, /claim/);
  assert.match(mounted, /claim:true|claim:\s*true/);
  assert.match(mounted, /调用一次|调用 1 次|一次/);
  assert.match(mounted, /不调用|未调用|未照做/);
  assert.match(mounted, /下次扫描|下一次扫描/);
  assert.match(mounted, /真实硬件余量/);
  assert.match(mounted, /45s/);
  assert.match(mounted, /节拍锁/);
  assert.match(mounted, /推荐理由/);
  assert.ok(mounted.length <= 15399);
  assert.ok(Buffer.byteLength(mounted, "utf8") <= 33812);
  const base = crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "主控" });
  const rendered = buildCrossHostPrompt(base);
  assert.ok(rendered.length <= 15680);
  assert.ok(Buffer.byteLength(rendered, "utf8") <= 34429);
  const unmounted = renderOrchestratorCoreRules(formatForceWaitLabel(120), { includeListHostLoadTool: false });
  assert.equal(unmounted.includes("claim:true"), false);
  assert.equal(unmounted.includes("list_host_load"), false);
});

test("R123r2 engines: package.json declares the actual Node requirement for native .ts imports", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.ok(pkg.engines && typeof pkg.engines.node === "string", "package.json engines.node must be declared");
  assert.match(pkg.engines.node, /22\.18|>=22|>=23|>=24/);
});

test("R123r2 S-02 docs: public PluginServerContext exposes no startup Paseo handle; limitation is documented as deploy note", () => {
  const contracts = readFileSync(join(root, "node_modules", "@getpaseo", "plugin", "dist", "server", "contracts.d.ts"), "utf8");
  const start = contracts.indexOf("export interface PluginServerContext");
  const block = contracts.slice(start, contracts.indexOf("export type PluginServerContribution", start));
  assert.equal(/paseo\s*[?:]/.test(block), false, "PluginServerContext has no paseo handle at contribute() startup");
  assert.equal(/agents\s*[?:]/.test(block), false, "PluginServerContext cannot enumerate running sessions at startup");
  const overview = readFileSync(join(root, "OVERVIEW.md"), "utf8");
  assert.match(overview, /R123 r2/);
  assert.match(overview, /启动时拿不到/);
  const requirements = readFileSync(join(root, "REQUIREMENTS.md"), "utf8");
  assert.match(requirements, /R123 r2/);
  assert.match(requirements, /启动时拿不到/);
});
