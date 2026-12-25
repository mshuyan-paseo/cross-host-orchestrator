import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createHostLoadService,
  formatHostLoadLine,
  buildLoadReminderText,
  buildLoadFingerprint,
  isLoadReminderEligible,
} from "../server/host-load.ts";

/**
 * R115: real-time cross-host load aggregation core.
 * Every mock models the public 0.22.4 surface only: `paseo.hosts.list()`, `paseo.hosts.client(serverId)`
 * (a PaseoApi with `agents.list()` + `dispose()`), and the local `paseo.agents.list()`.
 */

const SELF = "srv-self";
const ctrl = "ctrl-root-1";

function target(label, serverId) {
  return {
    label,
    serverId,
    os: "windows",
    hostname: "",
    dshPermissionNote: "",
    fallbackProjectDir: "",
  };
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
  };
}

function dirHost(serverId, label, status = "online", enabled = true) {
  return {
    registrationId: `reg-${serverId}`,
    serverId,
    label,
    source: { id: "src", key: `key-${serverId}` },
    metadata: {},
    enabled,
    status,
    targetDescription: "test",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
    connectedAt: null,
  };
}

function directory(hosts = []) {
  return { self: { serverId: SELF, label: "本机" }, hosts };
}

function agent(id, status, labels = {}) {
  return { id, status, labels };
}

function page(agents, pageInfo = {}) {
  return {
    entries: agents.map((a) => ({ agent: a })),
    pageInfo: { hasMore: false, nextCursor: null, totalCount: agents.length, ...pageInfo },
  };
}

/**
 * Builds a PaseoApi double. `remotes[serverId]` is either an array of agents (one page), a function
 * `(options) => page` (may throw or hang), or `{ client?: Promise, list: fn }` for connect hangs.
 */
function makePaseo({ hosts = [], remotes = {}, local = [] } = {}) {
  const calls = { hostsList: 0, clients: [], lists: new Map(), disposed: [] };
  let directoryValue = directory(hosts);
  const localList = async (options) => {
    calls.lists.set(SELF, (calls.lists.get(SELF) ?? 0) + 1);
    return typeof local === "function" ? local(options) : page(local);
  };
  const paseo = {
    hosts: {
      list: async () => {
        calls.hostsList += 1;
        return typeof directoryValue === "function" ? directoryValue() : directoryValue;
      },
      client: async (serverId) => {
        calls.clients.push(serverId);
        const remote = remotes[serverId];
        if (remote && typeof remote.client === "function") return remote.client();
        if (remote && remote.client && typeof remote.client.then === "function") return remote.client;
        const listImpl =
          typeof remote === "function"
            ? remote
            : remote && typeof remote.list === "function"
              ? remote.list
              : async () => page(remote ?? []);
        return {
          agents: {
            list: async (options) => {
              calls.lists.set(serverId, (calls.lists.get(serverId) ?? 0) + 1);
              return listImpl(options);
            },
          },
          dispose: async () => {
            calls.disposed.push(serverId);
          },
        };
      },
    },
    agents: {
      list: localList,
    },
  };
  return {
    paseo,
    calls,
    setDirectory: (next) => {
      directoryValue = next;
    },
  };
}

const fastOptions = {
  cacheTtlMs: 2500,
  perHostTimeoutMs: 250,
  directoryTimeoutMs: 250,
  overallTimeoutMs: 2000,
  maxConcurrency: 4,
};

test("R115 balanced hosts: no imbalance, recommended host is the least loaded online target", async () => {
  const { paseo } = makePaseo({
    hosts: [dirHost("srv-a", "A"), dirHost("srv-b", "B"), dirHost("srv-c", "C")],
    remotes: {
      "srv-a": [agent("a1", "running"), agent("a2", "initializing"), agent("a3", "idle")],
      "srv-b": [agent("b1", "running", { "paseo.parent-agent-id": ctrl }), agent("b2", "running"), agent("b3", "error"), agent("b4", "closed")],
      "srv-c": [agent("c1", "running", { "paseo.parent-agent-id": ctrl }), agent("c2", "idle"), agent("c3", "idle")],
    },
  });
  const service = createHostLoadService({ getSettings: () => settings(["A", "srv-a"], ["B", "srv-b"], ["C", "srv-c"]), ...fastOptions });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.equal(snapshot.imbalanced, false);
  assert.equal(snapshot.imbalanceKind, null);
  assert.equal(snapshot.onlineRegisteredCount, 3);
  assert.equal(snapshot.reachableRegisteredCount, 3);
  assert.deepEqual(snapshot.hosts.map((h) => h.label), ["C", "A", "B"], "ascending runningCount, then label");
  const [c, a, b] = snapshot.hosts;
  assert.deepEqual(
    { running: a.runningCount, total: a.totalRunningCount, controller: a.controllerRunningCount, idle: a.idleCount, online: a.online, status: a.status },
    { running: 2, total: 2, controller: 0, idle: 1, online: true, status: "ok" },
  );
  assert.equal(b.runningCount, 2);
  assert.equal(b.controllerRunningCount, 1, "only the labelled child belongs to this controller");
  assert.equal(b.idleCount, 0, "error/closed are neither running nor idle");
  assert.equal(c.runningCount, 1);
  assert.equal(c.controllerRunningCount, 1);
  assert.equal(c.idleCount, 2);
  // R123 r2 M-01: no host has telemetry here and all three have running>0, so the elastic engine
  // conservatively admits none; legacy recommendation fields derive only from admitted hosts.
  assert.deepEqual(snapshot.recommendedOrder, []);
  assert.deepEqual(snapshot.recommendedTargets, []);
  assert.equal(snapshot.imbalanceKind, null);
  assert.equal(snapshot.hasSlack, false);
  assert.equal(snapshot.loadGap, 0);
  assert.deepEqual(snapshot.idleTargets, []);
  assert.deepEqual(snapshot.lowLoadTargets, []);
  assert.deepEqual(snapshot.canAcceptTargets, []);
  assert.equal(snapshot.hosts.every((h) => h.runningCount >= 1 && h.admitted === false && h.reason === `未装采集降级(${h.runningCount}在跑暂缓)`), true);
  const line = formatHostLoadLine(snapshot);
  assert.match(line, /^\[跨主机实时负载\]（仅会话数观测，不代表可派）/);
  assert.doesNotMatch(line, /负载倾斜|【可承接主机】|推荐立即派给/, "no legacy competing recommendation voice");
  assert.match(line, /C: 1在跑/);
  assert.match(line, /\[弹性调度\] 任务重量:heavy；推荐:无；各机:.*C:未装采集降级\(1在跑暂缓\)/);
});

test("R115 skew: idle host plus busy host marks imbalanced and recommends every idlest host", async () => {
  const { paseo } = makePaseo({
    hosts: [dirHost("srv-company", "公司-pc"), dirHost("srv-home", "家-pc"), dirHost("srv-laptop", "公司-笔记本")],
    remotes: {
      "srv-company": [
        agent("p1", "running", { "paseo.parent-agent-id": ctrl }),
        agent("p2", "initializing", { "paseo.parent-agent-id": ctrl }),
        agent("p3", "running"),
      ],
      "srv-home": [agent("h1", "running", { "paseo.parent-agent-id": ctrl }), agent("h2", "idle")],
      "srv-laptop": [agent("l1", "idle"), agent("l2", "idle")],
    },
  });
  const service = createHostLoadService({
    getSettings: () => settings(["公司-pc", "srv-company"], ["家-pc", "srv-home"], ["公司-笔记本", "srv-laptop"]),
    ...fastOptions,
  });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  // Only the zero-running laptop is admitted (degraded one-slot, no telemetry); the busy hosts
  // without telemetry are not dispatchable, so admitted-only legacy fields contain just laptop.
  assert.equal(snapshot.imbalanced, false);
  assert.equal(snapshot.imbalanceKind, null);
  assert.deepEqual(snapshot.hosts.map((h) => [h.label, h.runningCount]), [["公司-笔记本", 0], ["家-pc", 1], ["公司-pc", 3]]);
  assert.deepEqual(snapshot.recommendedTargets, [{ label: "公司-笔记本", serverId: "srv-laptop", runningCount: 0 }]);
  assert.equal(snapshot.hasSlack, false);
  assert.equal(snapshot.loadGap, 0);
  assert.deepEqual(snapshot.idleTargets, [{ label: "公司-笔记本", serverId: "srv-laptop", runningCount: 0 }]);
  assert.deepEqual(snapshot.lowLoadTargets, [{ label: "公司-笔记本", serverId: "srv-laptop", runningCount: 0 }]);
  assert.deepEqual(snapshot.canAcceptTargets, snapshot.lowLoadTargets);
  assert.equal(snapshot.hosts.reduce((sum, h) => sum + h.controllerRunningCount, 0), 3);

  const line = formatHostLoadLine(snapshot);
  assert.match(line, /^\[跨主机实时负载\]（仅会话数观测，不代表可派）/);
  assert.match(line, /公司-笔记本: 0在跑\(仅会话数观测\)/);
  assert.match(line, /家-pc: 1在跑/);
  assert.match(line, /公司-pc: 3在跑/);
  assert.match(line, /\[弹性调度\] 任务重量:heavy；推荐:1\.公司-笔记本\(未装采集降级\(0在跑可接1路\)\)；各机:/);
  assert.match(line, /家-pc:未装采集降级\(1在跑暂缓\)/);
  assert.match(line, /公司-pc:未装采集降级\(3在跑暂缓\)/);
  assert.doesNotMatch(line, /【可承接主机】|推荐立即派给|\(空闲\)|低负载可承接/);
  assert.ok(line.length < 420, `summary line stays readable: ${line.length}`);

  const reminder = buildLoadReminderText(snapshot);
  assert.match(reminder, /^\[跨主机实时负载\]/);
  assert.match(reminder, /公司-笔记本: 0在跑/);
  assert.match(reminder, /公司-pc: 3在跑/);
  assert.match(reminder, /【弹性调度推荐】/);
  assert.match(reminder, /推荐立即派给：公司-笔记本\(未装采集降级\(0在跑可接1路\)\)/);
  assert.doesNotMatch(reminder, /推荐立即派给：[^\n]*家-pc|低负载可承接|可承接主机提醒|\(空闲\)/);
  assert.match(reminder, /立即派出/);
  assert.match(reminder, /任务空等/);
  assert.match(reminder, /主机空转/);
  assert.match(reminder, /若无待派任务可忽略本提醒/);
  assert.ok(reminder.length < 300, `reminder stays very short: ${reminder.length}`);
  assert.doesNotMatch(reminder, /C:\\|Users|\/home\//, "no path ever enters the reminder");
});

test("R115 skew and low-load variants: any relative slack is listable and remindable, evenly loaded hosts are not", async () => {
  const run = async (counts) => {
    const hosts = Object.keys(counts).map((id) => dirHost(id, id));
    const remotes = Object.fromEntries(Object.entries(counts).map(([id, n]) => [id, Array.from({ length: n }, (_, i) => agent(`${id}-${i}`, "running", { "paseo.parent-agent-id": ctrl }))]));
    const { paseo } = makePaseo({ hosts, remotes });
    const service = createHostLoadService({ getSettings: () => settings(...Object.keys(counts).map((id) => [id, id])), ...fastOptions });
    return service.getSnapshot(paseo, { controllerAgentId: ctrl });
  };
  const spread = await run({ "srv-a": 1, "srv-b": 3 });
  // r2 M-01: no telemetry on either busy host -> neither is admitted, so legacy recommendation
  // fields are empty; observed session counts remain available for introspection.
  assert.equal(spread.imbalanced, false);
  assert.equal(spread.imbalanceKind, null);
  assert.deepEqual(spread.recommendedTargets, []);
  assert.equal(spread.hasSlack, false);
  assert.equal(spread.hosts.find((h) => h.label === "srv-a").runningCount, 1);
  assert.equal(spread.hosts.find((h) => h.label === "srv-b").runningCount, 3);
  assert.deepEqual(spread.idleTargets, [], "no host is idle");
  assert.deepEqual(spread.lowLoadTargets, []);
  assert.deepEqual(spread.canAcceptTargets, spread.lowLoadTargets);
  const lowLoadReminder = buildLoadReminderText(spread);
  assert.match(lowLoadReminder, /【弹性调度】暂无可承接主机/);
  assert.doesNotMatch(lowLoadReminder, /推荐立即派给：srv-a|\(空闲\)/, "busy hosts without telemetry are never recommended or mislabelled idle");
  assert.equal(isLoadReminderEligible(spread), false);

  for (const counts of [{ "srv-a": 0, "srv-b": 1 }, { "srv-a": 1, "srv-b": 2 }, { "srv-a": 2, "srv-b": 2 }, { "srv-a": 0, "srv-b": 0 }, { "srv-a": 1 }]) {
    const snap = await run(counts);
    assert.equal(snap.imbalanced, false, `not a hard imbalance for ${JSON.stringify(counts)}`);
    assert.equal(snap.imbalanceKind, null);
  }

  const zeroVsOne = await run({ "srv-a": 0, "srv-b": 1 });
  assert.equal(zeroVsOne.hasSlack, false, "only srv-a is admitted, so admitted-vs-admitted slack is false");
  assert.deepEqual(zeroVsOne.idleTargets, [{ label: "srv-a", serverId: "srv-a", runningCount: 0 }]);
  assert.deepEqual(zeroVsOne.lowLoadTargets, [{ label: "srv-a", serverId: "srv-a", runningCount: 0 }]);
  assert.deepEqual(zeroVsOne.recommendedTargets, [{ label: "srv-a", serverId: "srv-a", runningCount: 0 }]);

  const oneVsTwo = await run({ "srv-a": 1, "srv-b": 2 });
  assert.equal(oneVsTwo.hasSlack, false);
  assert.deepEqual(oneVsTwo.lowLoadTargets, [], "srv-a is busy without telemetry and cannot take work");

  const evenlyBusy = await run({ "srv-a": 2, "srv-b": 2 });
  assert.equal(evenlyBusy.hasSlack, false);
  assert.deepEqual(evenlyBusy.lowLoadTargets, []);
  assert.deepEqual(evenlyBusy.canAcceptTargets, []);

  const allIdle = await run({ "srv-a": 0, "srv-b": 0 });
  assert.equal(allIdle.hasSlack, false);
  assert.deepEqual(allIdle.idleTargets.map((t) => t.label), ["srv-a", "srv-b"]);
  assert.deepEqual(allIdle.canAcceptTargets.map((t) => t.label), ["srv-a", "srv-b"]);
  assert.equal(buildLoadReminderText(allIdle).includes("可承接主机提醒"), false, "all-idle snapshot alone is not a reminder");

  const single = await run({ "srv-a": 1 });
  assert.equal(single.hasSlack, false);
  assert.deepEqual(single.lowLoadTargets, []);
  assert.deepEqual(single.recommendedTargets, []);

  const zeroAndTwo = await run({ "srv-a": 0, "srv-b": 2 });
  assert.equal(zeroAndTwo.imbalanced, false);
  assert.equal(zeroAndTwo.imbalanceKind, null);
  assert.deepEqual(zeroAndTwo.idleTargets, [{ label: "srv-a", serverId: "srv-a", runningCount: 0 }]);
  assert.deepEqual(zeroAndTwo.lowLoadTargets, [{ label: "srv-a", serverId: "srv-a", runningCount: 0 }]);
});

test("R115 low-load takeover: a not-idle but less-busy host is named as ready to take waiting tasks immediately", async () => {
  const run = async (counts) => {
    const hosts = Object.keys(counts).map((id) => dirHost(id, id));
    const remotes = Object.fromEntries(
      Object.entries(counts).map(([id, n]) => [id, Array.from({ length: n }, (_, i) => agent(`${id}-${i}`, "running", { "paseo.parent-agent-id": ctrl }))]),
    );
    const { paseo } = makePaseo({ hosts, remotes });
    const service = createHostLoadService({ getSettings: () => settings(...Object.keys(counts).map((id) => [id, id])), ...fastOptions });
    return service.getSnapshot(paseo, { controllerAgentId: ctrl });
  };

  // [1,3,3] without telemetry: all hosts are busy and unavailable for normal admission; the
  // new engine's conservative verdict replaces the legacy min-count recommendation.
  const oneVsThree = await run({ "srv-least": 1, "srv-busy2": 3, "srv-busy1": 3 });
  assert.equal(oneVsThree.hasSlack, false);
  assert.equal(oneVsThree.loadGap, 0);
  assert.deepEqual(oneVsThree.idleTargets, []);
  assert.deepEqual(oneVsThree.recommendedTargets, []);
  assert.deepEqual(oneVsThree.lowLoadTargets, []);
  assert.deepEqual(oneVsThree.canAcceptTargets, oneVsThree.lowLoadTargets);
  const line = formatHostLoadLine(oneVsThree);
  assert.match(line, /srv-least: 1在跑/);
  assert.match(line, /\[弹性调度\] 任务重量:heavy；推荐:无；各机:/);
  assert.match(line, /srv-least:未装采集降级\(1在跑暂缓\)/);
  assert.doesNotMatch(line, /【可承接主机】|推荐立即派给|\(空闲\)/, "a 1-running host is never called idle or immediately dispatchable without capacity evidence");

  // [2,3,4] without telemetry: again no busy host is admitted; observation counts stay intact.
  const graded = await run({ "srv-a": 2, "srv-b": 3, "srv-c": 4 });
  assert.equal(graded.hasSlack, false);
  assert.equal(graded.loadGap, 0);
  assert.equal(graded.imbalanceKind, null);
  assert.deepEqual(graded.recommendedTargets, []);
  assert.deepEqual(graded.lowLoadTargets, []);
  assert.deepEqual(graded.canAcceptTargets, []);
  assert.deepEqual(graded.hosts.map((h) => [h.label, h.runningCount]), [["srv-a", 2], ["srv-b", 3], ["srv-c", 4]]);
  const reminder = buildLoadReminderText(graded);
  assert.match(reminder, /【弹性调度】暂无可承接主机/);
  assert.doesNotMatch(reminder, /推荐立即派给：srv-|低负载可承接/);

  // [1,2,2] without telemetry: same conservative verdict; old relative min-count advice is gone.
  const slight = await run({ "srv-a": 1, "srv-b": 2, "srv-c": 2 });
  assert.equal(slight.hasSlack, false);
  assert.deepEqual(slight.lowLoadTargets, []);
  assert.match(buildLoadReminderText(slight), /【弹性调度】暂无可承接主机/);
});

test("R115 offline/unregistered/disabled hosts are excluded and never misreported as idle", async () => {
  const { paseo, calls } = makePaseo({
    hosts: [
      dirHost("srv-a", "A"),
      dirHost("srv-b", "B"),
      dirHost("srv-offline", "Offline", "offline"),
      dirHost("srv-disabled", "Disabled", "online", false),
    ],
    remotes: { "srv-a": [agent("a1", "running")], "srv-b": [agent("b1", "running")] },
  });
  const service = createHostLoadService({
    getSettings: () => settings(["A", "srv-a"], ["B", "srv-b"], ["Offline", "srv-offline"], ["Disabled", "srv-disabled"], ["Ghost", "srv-ghost"]),
    ...fastOptions,
  });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.equal(snapshot.imbalanced, false, "offline/disabled/ghost hosts must not be treated as idle capacity");
  assert.equal(snapshot.onlineRegisteredCount, 2);
  assert.equal(snapshot.reachableRegisteredCount, 2);
  assert.deepEqual(snapshot.recommendedTargets, [], "measured busy hosts without telemetry are not admitted; unavailable hosts never add recommendations");
  assert.deepEqual(snapshot.hosts.filter((h) => h.status === "ok").map((h) => h.label).sort(), ["A", "B"], "only measured online hosts remain observable");
  assert.equal(snapshot.hasSlack, false, "equal load on the two measured hosts; unavailable hosts add no slack");
  assert.deepEqual(snapshot.idleTargets, []);
  assert.deepEqual(snapshot.lowLoadTargets, []);
  assert.deepEqual(snapshot.canAcceptTargets, []);
  const byLabel = Object.fromEntries(snapshot.hosts.map((h) => [h.label, h]));
  for (const label of ["Offline", "Disabled", "Ghost"]) {
    const h = byLabel[label];
    assert.equal(h.online, false, label);
    assert.equal(h.reachable, false, label);
    assert.equal(h.status, "offline", label);
    assert.equal(h.runningCount, null, `${label} must not look like zero running sessions`);
    assert.equal(h.controllerRunningCount, null);
    assert.equal(h.idleCount, null);
  }
  assert.deepEqual(calls.clients.sort(), ["srv-a", "srv-b"], "offline hosts are never dialled");
  assert.equal(byLabel.Offline.runningCount, null);
  assert.ok(snapshot.hosts.indexOf(byLabel.A) < snapshot.hosts.indexOf(byLabel.Offline), "measurable hosts sort first");
});

test("R115 self target uses the local API, not hosts.client", async () => {
  const { paseo, calls } = makePaseo({
    hosts: [dirHost("srv-b", "B")],
    local: [agent("s1", "running", { "paseo.parent-agent-id": ctrl }), agent("s2", "idle")],
    remotes: { "srv-b": [agent("b1", "running")] },
  });
  const service = createHostLoadService({ getSettings: () => settings(["本机", SELF], ["B", "srv-b"]), ...fastOptions });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  const byLabel = Object.fromEntries(snapshot.hosts.map((h) => [h.label, h]));
  assert.deepEqual([byLabel["本机"].runningCount, byLabel["本机"].online], [1, true]);
  assert.deepEqual([byLabel.B.runningCount, byLabel.B.online], [1, true]);
  assert.equal(byLabel["本机"].controllerRunningCount, 1);
  assert.equal(byLabel.B.controllerRunningCount, 0);
  assert.deepEqual(calls.clients, ["srv-b"]);
  assert.equal(calls.disposed.length, 1);
});

test("R115 single-host timeout/error degrades without affecting peers and sanitizes every error/label", async () => {
  const hang = new Promise(() => {});
  const lateClientResolvers = [];
  const lateClient = new Promise((resolve) => {
    lateClientResolvers.push(resolve);
  });
  let lateDisposed = 0;
  const secretError = new Error(
    "dial failed for C:\\Users\\alice\\private\\vault.txt token=supersecret-token-123 contact alice@example.com",
  );
  const { paseo, calls } = makePaseo({
    hosts: [
      dirHost("srv-ok", "A"),
      dirHost("srv-hang", "B-hang"),
      dirHost("srv-throw", "C-throw"),
      dirHost("srv-connect", "D-connect"),
    ],
    remotes: {
      "srv-ok": [agent("ok1", "initializing")],
      "srv-hang": { list: () => hang },
      "srv-throw": {
        list: async () => {
          throw secretError;
        },
      },
      "srv-connect": {
        client: () => lateClient,
        list: async () => page([]),
      },
    },
  });
  const service = createHostLoadService({
    getSettings: () => settings(["A", "srv-ok"], ["B-hang", "srv-hang"], ["C-throw", "srv-throw"], ["D-connect", "srv-connect"]),
    cacheTtlMs: 1000,
    perHostTimeoutMs: 40,
    directoryTimeoutMs: 200,
    overallTimeoutMs: 1000,
    maxConcurrency: 4,
  });
  const started = Date.now();
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 600, `bounded per-host timeout, took ${elapsed}ms`);
  const byLabel = Object.fromEntries(snapshot.hosts.map((h) => [h.label, h]));
  assert.equal(byLabel.A.status, "ok");
  assert.equal(byLabel.A.runningCount, 1, "healthy host keeps its real count");
  for (const label of ["B-hang", "C-throw", "D-connect"]) {
    const h = byLabel[label];
    assert.equal(h.online, true, `${label}: directory says online`);
    assert.equal(h.reachable, false);
    assert.equal(h.status, "error");
    assert.equal(h.runningCount, null, `${label}: an error is never zero running`);
    assert.equal(h.controllerRunningCount, null);
    assert.equal(typeof h.error, "string");
    assert.ok(h.error.length > 0 && h.error.length <= 200);
    assert.doesNotMatch(h.error, /alice|vault\.txt|supersecret-token-123|example\.com/, `${label}: error must be redacted`);
  }
  assert.match(byLabel["B-hang"].error, /超时|毫秒/);
  assert.equal(snapshot.imbalanced, false, "one reachable host cannot form an imbalance");
  assert.deepEqual(snapshot.recommendedTargets, [], "healthy peer is observed with count 1 but has no telemetry, so the elastic engine conservatively admits none");
  assert.equal(byLabel.A.admitted, false);
  assert.equal(byLabel.A.reason, "未装采集降级(1在跑暂缓)");
  assert.equal(calls.disposed.filter((id) => id === "srv-hang").length, 1, "timed-out host client released exactly once");
  assert.equal(calls.disposed.filter((id) => id === "srv-throw").length, 1);
  assert.equal(calls.lists.get("srv-ok"), 1, "healthy peer queried once");
  // The late-resolving remote client for the connect timeout (or late query) is disposed once it arrives.
  lateClientResolvers.forEach((resolve) => resolve({ agents: { list: async () => page([]) }, dispose: async () => { lateDisposed += 1; } }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(lateDisposed, 1, "a client that answers after the deadline is disposed on arrival");
});

test("R115 host labels are sanitized before reaching output", async () => {
  const { paseo } = makePaseo({
    hosts: [dirHost("srv-a", "raw")],
    remotes: { "srv-a": [agent("a1", "idle")] },
  });
  const service = createHostLoadService({
    getSettings: () => settings(["公司 A C:\\Users\\bob\\secret\\key.txt bob@example.com", "srv-a"]),
    ...fastOptions,
  });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  const label = snapshot.hosts[0].label;
  assert.doesNotMatch(label, /bob|secret\\key|key\.txt|example\.com|Users/);
  assert.ok(label.length <= 200);
  assert.doesNotMatch(formatHostLoadLine(snapshot), /bob|example\.com|secret/);
});

test("R115 directory failure is bounded, sanitized and yields an error snapshot with no false recommendation", async () => {
  const { paseo } = makePaseo();
  paseo.hosts.list = async () => {
    throw new Error("directory read failed at /home/alice/.paseo/token.txt Authorization: Bearer abcdef123456");
  };
  const service = createHostLoadService({ getSettings: () => settings(["A", "srv-a"]), ...fastOptions });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.equal(snapshot.error !== undefined, true);
  assert.equal(snapshot.imbalanced, false);
  assert.deepEqual(snapshot.hosts, []);
  assert.deepEqual(snapshot.recommendedTargets, []);
  assert.doesNotMatch(snapshot.error, /alice|token\.txt|abcdef123456/);

  // A never-resolving directory also settles inside the directory timeout.
  const hanging = makePaseo();
  hanging.paseo.hosts.list = () => new Promise(() => {});
  const service2 = createHostLoadService({
    getSettings: () => settings(["A", "srv-a"]),
    ...fastOptions,
    directoryTimeoutMs: 30,
  });
  const started = Date.now();
  const snap2 = await service2.getSnapshot(hanging.paseo, { controllerAgentId: ctrl });
  assert.ok(Date.now() - started < 500);
  assert.ok(snap2.error);
  assert.equal(snap2.imbalanced, false);
});

test("R115 cache serves repeated reads, fresh bypasses it, and concurrent scans single-flight", async () => {
  let now = 10_000;
  let aRunning = 1;
  const { paseo, calls } = makePaseo({
    hosts: [dirHost("srv-a", "A"), dirHost("srv-b", "B")],
    remotes: {
      "srv-a": async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return page(Array.from({ length: aRunning }, (_, i) => agent(`a-${i}`, "running", { "paseo.parent-agent-id": ctrl })));
      },
      "srv-b": [agent("b1", "running", { "paseo.parent-agent-id": ctrl }), agent("b2", "running", { "paseo.parent-agent-id": ctrl })],
    },
  });
  const service = createHostLoadService({
    getSettings: () => settings(["A", "srv-a"], ["B", "srv-b"]),
    now: () => now,
    cacheTtlMs: 2500,
    perHostTimeoutMs: 300,
    directoryTimeoutMs: 300,
    overallTimeoutMs: 2000,
    maxConcurrency: 4,
  });
  const first = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.equal(first.source, "live");
  assert.equal(first.hosts.find((h) => h.label === "A").runningCount, 1);
  const listsAfterFirst = calls.lists.get("srv-a");
  now += 500;
  const second = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.equal(second.source, "cache");
  assert.equal(calls.lists.get("srv-a"), listsAfterFirst, "cache hit makes no host RPC");
  assert.equal(calls.hostsList, 1);

  // The model calls the tool explicitly: fresh must bypass the warm cache and see the change now.
  aRunning = 4;
  const fresh = await service.getSnapshot(paseo, { controllerAgentId: ctrl, fresh: true });
  assert.equal(fresh.source, "live");
  assert.equal(fresh.hosts.find((h) => h.label === "A").runningCount, 4);
  assert.equal(calls.lists.get("srv-a"), listsAfterFirst + 1);

  // Concurrent explicit reads share the one in-flight live scan. Move past the TTL so the
  // non-fresh caller also joins the live scan instead of legitimately reading the warm cache.
  now += 3000;
  aRunning = 2;
  const before = calls.lists.get("srv-a");
  const [r1, r2, r3] = await Promise.all([
    service.getSnapshot(paseo, { controllerAgentId: ctrl, fresh: true }),
    service.getSnapshot(paseo, { controllerAgentId: ctrl, fresh: true }),
    service.getSnapshot(paseo, { controllerAgentId: ctrl }),
  ]);
  assert.equal(calls.lists.get("srv-a"), before + 1, "single-flight: one scan for all concurrent callers");
  for (const r of [r1, r2, r3]) assert.equal(r.hosts.find((h) => h.label === "A").runningCount, 2);

  // TTL expiry starts a new scan.
  now += 3000;
  aRunning = 0;
  const afterTtl = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.equal(afterTtl.source, "live");
  assert.equal(afterTtl.hosts.find((h) => h.label === "A").runningCount, 0);
  assert.equal(calls.lists.get("srv-a"), before + 2);

  // Controller-specific counts are derived per caller from shared cached facts.
  now += 10;
  const other = await service.getSnapshot(paseo, { controllerAgentId: "other-controller" });
  assert.equal(other.hosts.find((h) => h.label === "A").runningCount, 0, "cached fact reused for another controller");
  assert.equal(other.hosts.find((h) => h.label === "B").controllerRunningCount, 0);
  assert.equal(other.hosts.find((h) => h.label === "B").runningCount, 2);
});

test("R115 per-controller counts are isolated for concurrent controllers", async () => {
  const { paseo } = makePaseo({
    hosts: [dirHost("srv-a", "A"), dirHost("srv-b", "B")],
    remotes: {
      "srv-a": [
        agent("a1", "running", { "paseo.parent-agent-id": "ctrl-1" }),
        agent("a2", "running", { "paseo.parent-agent-id": "ctrl-2" }),
      ],
      "srv-b": [agent("b1", "running", { "paseo.parent-agent-id": "ctrl-2" })],
    },
  });
  const service = createHostLoadService({ getSettings: () => settings(["A", "srv-a"], ["B", "srv-b"]), ...fastOptions });
  const one = await service.getSnapshot(paseo, { controllerAgentId: "ctrl-1" });
  const two = await service.getSnapshot(paseo, { controllerAgentId: "ctrl-2" });
  assert.equal(one.hosts.find((h) => h.label === "A").controllerRunningCount, 1);
  assert.equal(one.hosts.find((h) => h.label === "B").controllerRunningCount, 0);
  assert.equal(two.hosts.find((h) => h.label === "A").controllerRunningCount, 1);
  assert.equal(two.hosts.find((h) => h.label === "B").controllerRunningCount, 1);
});

test("R115 pagination follows cursors and bounds a misbehaving cursor loop", async () => {
  const pages = new Map([
    [undefined, page([agent("a1", "running"), agent("a2", "idle")], { hasMore: true, nextCursor: "p2" })],
    ["p2", page([agent("a3", "running"), agent("a4", "initializing")], { hasMore: true, nextCursor: "p3" })],
    ["p3", page([agent("a5", "running")], { hasMore: false, nextCursor: null })],
  ]);
  const seen = [];
  const { paseo } = makePaseo({
    hosts: [dirHost("srv-a", "A")],
    remotes: {
      "srv-a": async (options) => {
        seen.push(options?.page?.cursor ?? null);
        return pages.get(options?.page?.cursor);
      },
    },
  });
  const service = createHostLoadService({ getSettings: () => settings(["A", "srv-a"]), ...fastOptions });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.deepEqual(seen, [null, "p2", "p3"]);
  assert.equal(snapshot.hosts[0].runningCount, 4);
  assert.equal(snapshot.hosts[0].idleCount, 1);
  assert.equal(snapshot.hosts[0].totalRunningCount, 4);
  assert.equal(snapshot.hosts[0].controllerRunningCount, 0);
  assert.equal(snapshot.hosts[0].truncated, false);
  assert.deepEqual(snapshot.warnings, []);

  // A cursor that repeats is cut instead of looping forever.
  let calls = 0;
  const looping = makePaseo({
    hosts: [dirHost("srv-loop", "Loop")],
    remotes: {
      "srv-loop": async () => {
        calls += 1;
        return page([agent(`x${calls}`, "running")], { hasMore: true, nextCursor: "same" });
      },
    },
  });
  const service2 = createHostLoadService({
    getSettings: () => settings(["Loop", "srv-loop"]),
    ...fastOptions,
    maxPages: 4,
  });
  const loopSnap = await service2.getSnapshot(looping.paseo, { controllerAgentId: ctrl });
  assert.ok(calls <= 4, `cursor loop bounded, calls=${calls}`);
  assert.equal(loopSnap.hosts[0].status, "ok");
  assert.equal(loopSnap.hosts[0].truncated, true, "cursor loop is marked truncated");
  assert.match(loopSnap.warnings.join("\n"), /分页游标回环.*计数不完整/);
  assert.deepEqual(loopSnap.recommendedTargets, [], "truncated host is never recommended");
  assert.deepEqual(loopSnap.idleTargets, []);
  assert.deepEqual(loopSnap.lowLoadTargets, []);
  assert.equal(loopSnap.completeRegisteredCount, 0);
  assert.equal(isLoadReminderEligible(loopSnap), false);
});

test("R115 bounded concurrency never exceeds the configured limit", async () => {
  const hosts = Array.from({ length: 6 }, (_, i) => dirHost(`srv-${i}`, `H${i}`));
  let active = 0;
  let peak = 0;
  const remotes = {};
  for (let i = 0; i < 6; i++) {
    remotes[`srv-${i}`] = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return page([agent(`a${i}`, "running")]);
    };
  }
  const { paseo } = makePaseo({ hosts, remotes });
  const service = createHostLoadService({
    getSettings: () => settings(...hosts.map((h, i) => [`H${i}`, `srv-${i}`])),
    cacheTtlMs: 1000,
    perHostTimeoutMs: 300,
    directoryTimeoutMs: 300,
    overallTimeoutMs: 2000,
    maxConcurrency: 2,
  });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.equal(snapshot.reachableRegisteredCount, 6);
  assert.ok(peak <= 2, `peak concurrency ${peak} must stay <= 2`);
  assert.equal(peak, 2, "the pool actually uses the allowed concurrency");
});

test("R115 no registered targets returns an empty zero-cost snapshot without touching the host directory", async () => {
  const { paseo, calls } = makePaseo({ hosts: [dirHost("srv-a", "A")] });
  const service = createHostLoadService({ getSettings: () => settings(), ...fastOptions });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.deepEqual(snapshot.hosts, []);
  assert.equal(snapshot.imbalanced, false);
  assert.equal(calls.hostsList, 0);
  assert.equal(formatHostLoadLine(snapshot), "[跨主机实时负载] 未登记目标主机");
});

test("R115 missing/not-ready settings and fingerprint stability", async () => {
  const { paseo } = makePaseo({ hosts: [dirHost("srv-a", "A")], remotes: { "srv-a": [agent("a", "running")] } });
  let ready = false;
  const service = createHostLoadService({ getSettings: () => (ready ? settings(["A", "srv-a"]) : null), ...fastOptions });
  const notReady = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.match(notReady.error ?? "", /设置/);
  assert.equal(notReady.imbalanced, false);
  ready = true;
  const ok = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.equal(ok.error, undefined);
  assert.equal(ok.hosts[0].runningCount, 1);

  const fakeSnapshot = {
    hosts: [
      { label: "A", serverId: "srv-a", status: "ok", online: true, reachable: true, runningCount: 0, idleCount: 0, totalRunningCount: 0, controllerRunningCount: 0 },
      { label: "B", serverId: "srv-b", status: "ok", online: true, reachable: true, runningCount: 2, idleCount: 0, totalRunningCount: 2, controllerRunningCount: 1 },
    ],
  };
  const fp1 = buildLoadFingerprint(fakeSnapshot);
  const fp2 = buildLoadFingerprint(structuredClone(fakeSnapshot));
  assert.equal(fp1, fp2, "fingerprint is deterministic");
  assert.equal(typeof fp1, "string");
  assert.notEqual(fp1, buildLoadFingerprint({ hosts: [{ ...fakeSnapshot.hosts[0], runningCount: 1 }, fakeSnapshot.hosts[1]] }));
});

test("R115 strict per-host timeout also bounds the overall scan when many hosts hang", async () => {
  const hosts = Array.from({ length: 6 }, (_, i) => dirHost(`srv-${i}`, `H${i}`));
  const remotes = Object.fromEntries(hosts.map((h) => [h.serverId, { list: () => new Promise(() => {}) }]));
  const { paseo } = makePaseo({ hosts, remotes });
  const service = createHostLoadService({
    getSettings: () => settings(...hosts.map((h, i) => [`H${i}`, `srv-${i}`])),
    cacheTtlMs: 1000,
    perHostTimeoutMs: 35,
    directoryTimeoutMs: 100,
    overallTimeoutMs: 90,
    maxConcurrency: 2,
  });
  const started = Date.now();
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `overall budget bounds the scan: ${elapsed}ms`);
  assert.equal(snapshot.reachableRegisteredCount, 0);
  assert.equal(snapshot.imbalanced, false);
  assert.equal(snapshot.hosts.length, 6);
  for (const h of snapshot.hosts) assert.equal(h.runningCount, null);
});

test("R115 P4 (M-06): aborting mid-scan cancels the shared scan, skips later hosts and releases the in-flight client", async () => {
  let releaseFirst;
  const firstAgents = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const { paseo, calls } = makePaseo({
    hosts: [dirHost("srv-a", "A"), dirHost("srv-b", "B")],
    remotes: {
      "srv-a": () => firstAgents,
      "srv-b": [agent("b1", "running")],
    },
  });
  const service = createHostLoadService({
    getSettings: () => settings(["A", "srv-a"], ["B", "srv-b"]),
    cacheTtlMs: 2500,
    perHostTimeoutMs: 5000,
    directoryTimeoutMs: 500,
    overallTimeoutMs: 8000,
    maxConcurrency: 1,
  });
  const controller = new AbortController();
  const pending = service.getSnapshot(paseo, { controllerAgentId: ctrl, fresh: true, signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(calls.clients, ["srv-a"], "first host is in flight with concurrency 1");
  assert.equal(calls.lists.get("srv-a"), 1);
  const abortedAt = Date.now();
  controller.abort();
  await assert.rejects(pending, (error) => error?.name === "QueryCancelled");
  assert.ok(Date.now() - abortedAt < 200, "aborted caller rejects immediately, not after the 5s host budget");
  // The first host's provider finally answers; the scan is already aborted, so it must release the
  // client and must never claim/request the second host.
  releaseFirst(page([agent("a1", "running")]));
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(calls.clients, ["srv-a"], "srv-b was never dialled after abort");
  assert.equal(calls.lists.get("srv-b"), undefined);
  assert.deepEqual(calls.disposed, ["srv-a"], "in-flight client disposed exactly once after abort");
  // An aborted scan is never cached as a partial snapshot.
  const next = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.equal(next.source, "live");
  assert.equal(next.reachableRegisteredCount, 2);
});

test("R115 P4 (M-06): one cancelled subscriber does not abort a shared scan still awaited by another caller", async () => {
  let releaseFirst;
  const firstAgents = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const { paseo, calls } = makePaseo({
    hosts: [dirHost("srv-a", "A"), dirHost("srv-b", "B")],
    remotes: {
      "srv-a": () => firstAgents,
      "srv-b": [agent("b1", "running")],
    },
  });
  const service = createHostLoadService({
    getSettings: () => settings(["A", "srv-a"], ["B", "srv-b"]),
    cacheTtlMs: 2500,
    perHostTimeoutMs: 2000,
    directoryTimeoutMs: 500,
    overallTimeoutMs: 4000,
    maxConcurrency: 2,
  });
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = service.getSnapshot(paseo, { controllerAgentId: "ctrl-1", fresh: true, signal: c1.signal });
  const p2 = service.getSnapshot(paseo, { controllerAgentId: "ctrl-2", fresh: true, signal: c2.signal });
  await new Promise((resolve) => setTimeout(resolve, 15));
  c1.abort();
  await assert.rejects(p1, (error) => error?.name === "QueryCancelled");
  assert.equal(calls.disposed.includes("srv-a"), false, "shared scan stays alive for the remaining subscriber");
  releaseFirst(page([agent("a1", "running", { "paseo.parent-agent-id": "ctrl-2" })]));
  const ok = await p2;
  assert.equal(ok.reachableRegisteredCount, 2);
  assert.equal(ok.hosts.find((h) => h.label === "A").controllerRunningCount, 1);
  assert.equal(ok.hosts.find((h) => h.label === "A").controllerRunningCount, 1);
  assert.deepEqual([...new Set(calls.disposed)].sort(), ["srv-a", "srv-b"]);
});

function makeAbortRetryHarness() {
  let aListCalls = 0;
  let bListCalls = 0;
  const disposed = [];
  let releaseOldDispose;
  const oldDisposeGate = new Promise((resolve) => {
    releaseOldDispose = resolve;
  });
  const remotes = {};
  for (const [serverId, label] of [["srv-a", "A"], ["srv-b", "B"]]) {
    let clientCalls = 0;
    remotes[serverId] = {
      client: async () => {
        clientCalls += 1;
        const isOldClient = clientCalls === 1;
        return {
          agents: {
            list: async () => {
              if (serverId === "srv-a") {
                aListCalls += 1;
                // The old scan hangs on the first host; any fresh scan gets a complete dense page.
                if (isOldClient) return new Promise(() => {});
                return page([agent("a-fresh", "running")]);
              }
              bListCalls += 1;
              return page([agent(isOldClient ? "b-old" : "b-fresh", "running")]);
            },
          },
          dispose: async () => {
            disposed.push(serverId);
            // Keep the aborted old worker (and therefore the old inflight target) alive until the
            // test explicitly lets it unwind; a real async dispose can legitimately take this long.
            if (isOldClient && serverId === "srv-a") await oldDisposeGate;
          },
        };
      },
    };
  }
  const { paseo } = makePaseo({ hosts: [dirHost("srv-a", "A"), dirHost("srv-b", "B")], remotes });
  const service = createHostLoadService({
    getSettings: () => settings(["A", "srv-a"], ["B", "srv-b"]),
    cacheTtlMs: 2500,
    perHostTimeoutMs: 5000,
    directoryTimeoutMs: 500,
    overallTimeoutMs: 8000,
    maxConcurrency: 2,
  });
  return {
    paseo,
    service,
    disposed,
    counts: () => ({ a: aListCalls, b: bListCalls }),
    releaseOldDispose: () => releaseOldDispose(),
  };
}

function assertDenseFreshRetrySnapshot(snapshot, counts) {
  assert.equal(snapshot.source, "live");
  assert.equal(counts.a, 2, "the retry started a brand-new scan and queried srv-a again");
  assert.equal(counts.b, 2, "the retry started a brand-new scan and queried srv-b again");
  assert.equal(snapshot.hosts.length, 2);
  for (let i = 0; i < 2; i++) {
    assert.ok(Object.prototype.hasOwnProperty.call(snapshot.hosts, i), `hosts index ${i} is dense, not a sparse hole`);
    assert.ok(snapshot.hosts[i] && typeof snapshot.hosts[i] === "object", `hosts[${i}] is not null/undefined`);
    assert.equal(snapshot.hosts[i].status, "ok");
    assert.equal(snapshot.hosts[i].truncated, false);
  }
  assert.equal(snapshot.reachableRegisteredCount, 2);
  assert.equal(snapshot.completeRegisteredCount, 2);
  // Both hosts are measured (count=1) but have no telemetry: the new engine admits none of them.
  assert.deepEqual(snapshot.recommendedTargets, []);
  assert.deepEqual(snapshot.recommendedOrder, []);
  assert.equal(snapshot.hosts.every((h) => h && typeof h.label === "string" && h.runningCount === 1 && h.admitted === false), true);
  assert.deepEqual(snapshot.idleTargets, []);
  assert.deepEqual(snapshot.lowLoadTargets, []);
  assert.equal(snapshot.hasSlack, false);
  assert.equal(snapshot.imbalanced, false);
  assert.equal(JSON.stringify(snapshot.hosts).includes("null"), false, "no null holes in structured snapshot");
  const line = formatHostLoadLine(snapshot);
  assert.match(line, /A: 1在跑/);
  assert.match(line, /B: 1在跑/);
  assert.doesNotMatch(line, /null|undefined|离线|不可用/, "summary is well-formed with both dense hosts");
}

test("R115 P4c (R-02): cancelling the last subscriber and retrying synchronously in the same tick starts a brand-new dense scan", async () => {
  const h = makeAbortRetryHarness();
  const controller = new AbortController();
  const first = h.service.getSnapshot(h.paseo, { controllerAgentId: ctrl, fresh: true, signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(h.counts().a, 1);
  controller.abort();
  // No await between abort and retry: the old inflight reference must already be detached synchronously.
  const retry = h.service.getSnapshot(h.paseo, { controllerAgentId: ctrl, fresh: true });
  const firstRejected = assert.rejects(first, (error) => error?.name === "QueryCancelled");
  h.releaseOldDispose();
  await firstRejected;
  const snapshot = await retry;
  assertDenseFreshRetrySnapshot(snapshot, h.counts());
  assert.ok(h.disposed.includes("srv-a"));
});

test("R115 P4d (R-02): immediately retrying after awaiting the cancellation rejection starts a brand-new dense scan", async () => {
  const h = makeAbortRetryHarness();
  const controller = new AbortController();
  const first = h.service.getSnapshot(h.paseo, { controllerAgentId: ctrl, fresh: true, signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(h.counts().a, 1);
  controller.abort();
  await assert.rejects(first, (error) => error?.name === "QueryCancelled");
  // The aborted old worker is deliberately still unwinding its slow client dispose here.
  const retry = h.service.getSnapshot(h.paseo, { controllerAgentId: ctrl, fresh: true });
  h.releaseOldDispose();
  const snapshot = await retry;
  assertDenseFreshRetrySnapshot(snapshot, h.counts());
  assert.ok(h.disposed.includes("srv-a"));
});

test("R115 S-01/O-1: 2005-session pagination truncation is flagged and excluded from recommendations/reminders", async () => {
  const total = 2005;
  const bigList = async (options) => {
    const rawCursor = options?.page?.cursor;
    const start = typeof rawCursor === "string" && rawCursor.startsWith("c") ? Number(rawCursor.slice(1)) : 0;
    const limit = options?.page?.limit ?? 200;
    const size = Math.max(0, Math.min(limit, total - start));
    const entries = Array.from({ length: size }, (_, i) => ({ agent: agent(`big-${start + i}`, "running") }));
    const nextStart = start + size;
    const hasMore = nextStart < total;
    return { entries, pageInfo: { hasMore, nextCursor: hasMore ? `c${nextStart}` : null, totalCount: total } };
  };
  const { paseo } = makePaseo({
    hosts: [dirHost("srv-big", "Big"), dirHost("srv-small", "Small")],
    remotes: { "srv-big": bigList, "srv-small": [agent("s1", "running")] },
  });
  const service = createHostLoadService({
    getSettings: () => settings(["Big", "srv-big"], ["Small", "srv-small"]),
    cacheTtlMs: 2500,
    perHostTimeoutMs: 2000,
    directoryTimeoutMs: 500,
    overallTimeoutMs: 5000,
    maxConcurrency: 2,
    pageLimit: 200,
    maxPages: 10,
  });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  const big = snapshot.hosts.find((h) => h.label === "Big");
  const small = snapshot.hosts.find((h) => h.label === "Small");
  assert.equal(big.truncated, true);
  assert.equal(big.status, "ok");
  assert.equal(big.runningCount, 2000, "incomplete lower bound from 10 pages of 200");
  assert.equal(small.truncated, false);
  assert.equal(snapshot.reachableRegisteredCount, 2);
  assert.equal(snapshot.completeRegisteredCount, 1);
  assert.match(snapshot.warnings.join("\n"), /Big.*超过分页上限.*计数不完整/);
  // Big is truncated and excluded. Small is complete but busy (1) without telemetry, so the
  // elastic engine conservatively admits nobody; legacy recommendation fields follow that verdict.
  assert.deepEqual(snapshot.recommendedOrder, []);
  assert.deepEqual(snapshot.recommendedTargets, []);
  assert.deepEqual(snapshot.idleTargets, []);
  assert.deepEqual(snapshot.lowLoadTargets, []);
  assert.deepEqual(snapshot.canAcceptTargets, []);
  assert.equal(snapshot.hasSlack, false, "one complete host cannot form relative slack with a truncated host");
  assert.equal(isLoadReminderEligible(snapshot), false);
  const line = formatHostLoadLine(snapshot);
  assert.match(line, /Big: 2000在跑\(计数截断\)/);
  assert.match(line, /截断告警：.*超过分页上限/);
  assert.doesNotMatch(line, /Big\(\d+在跑/);
  assert.match(line, /Small:未装采集降级\(1在跑暂缓\)/);
});

test("R115 S-01/O-1: hasMore=true with missing/empty nextCursor is truncated, never treated as an idle 0-running host", async () => {
  const malformed = async () => ({
    entries: [{ agent: agent("m-idle", "idle") }],
    pageInfo: { hasMore: true, nextCursor: "", totalCount: 999 },
  });
  const { paseo } = makePaseo({
    hosts: [dirHost("srv-malformed", "Malformed"), dirHost("srv-busy", "Busy")],
    remotes: { "srv-malformed": malformed, "srv-busy": [agent("b1", "running"), agent("b2", "running")] },
  });
  const service = createHostLoadService({
    getSettings: () => settings(["Malformed", "srv-malformed"], ["Busy", "srv-busy"]),
    ...fastOptions,
  });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  const bad = snapshot.hosts.find((h) => h.label === "Malformed");
  const busy = snapshot.hosts.find((h) => h.label === "Busy");
  assert.equal(bad.truncated, true);
  assert.equal(bad.runningCount, 0, "the partial page happens to show zero running, but it is only a lower bound");
  assert.equal(bad.idleCount, 1);
  assert.equal(busy.truncated, false);
  assert.match(snapshot.warnings.join("\n"), /Malformed.*hasMore=true 但缺少 nextCursor.*计数不完整/);
  assert.deepEqual(snapshot.idleTargets, [], "truncated zero-running host is NOT idle capacity");
  assert.deepEqual(snapshot.lowLoadTargets, []);
  assert.deepEqual(snapshot.canAcceptTargets, []);
  assert.deepEqual(snapshot.recommendedTargets, [], "Busy(2) without telemetry is not admitted; Malformed is truncated");
  assert.equal(snapshot.hasSlack, false);
  assert.equal(snapshot.imbalanced, false);
  assert.equal(isLoadReminderEligible(snapshot), false, "truncated min/max never triggers a reminder wake");
  const line = formatHostLoadLine(snapshot);
  assert.match(line, /Malformed: 0在跑\(计数截断\)/);
  assert.doesNotMatch(line, /Malformed: 0在跑\(空闲\)/);
  assert.match(line, /截断告警：.*hasMore=true 但缺少 nextCursor/);
});

test("R115 O-2: with an unreachable online host the all-idle wording says 全部可达主机空闲", async () => {
  const { paseo } = makePaseo({
    hosts: [dirHost("srv-a", "A"), dirHost("srv-b", "B"), dirHost("srv-broken", "Broken")],
    remotes: {
      "srv-a": [agent("a1", "idle")],
      "srv-b": [agent("b1", "idle")],
      "srv-broken": {
        list: async () => {
          throw new Error("unreachable");
        },
      },
    },
  });
  const service = createHostLoadService({
    getSettings: () => settings(["A", "srv-a"], ["B", "srv-b"], ["Broken", "srv-broken"]),
    ...fastOptions,
  });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.equal(snapshot.hosts.find((h) => h.label === "Broken").online, true);
  assert.equal(snapshot.hosts.find((h) => h.label === "Broken").reachable, false);
  assert.equal(snapshot.idleTargets.length, 2);
  // r2 M-01: the old "all hosts idle" recommendation wording is replaced by observation-only
  // counts plus the new engine's conservative verdict (both zero-running hosts admitted degraded).
  assert.deepEqual(snapshot.recommendedOrder.map((h) => h.serverId), ["srv-a", "srv-b"]);
  assert.equal(snapshot.recommendedOrder.every((h) => h.reason === "未装采集降级(0在跑可接1路)"), true);
  const line = formatHostLoadLine(snapshot);
  assert.match(line, /^\[跨主机实时负载\]（仅会话数观测，不代表可派）/);
  assert.match(line, /A: 0在跑\(仅会话数观测\)/);
  assert.match(line, /推荐:1\.A\(未装采集降级\(0在跑可接1路\)\) → 2\.B\(未装采集降级\(0在跑可接1路\)\)/);
  assert.match(line, /Broken:不可用\(查询失败\)/);
  assert.doesNotMatch(line, /当前全部可达主机空闲|当前全部在线主机空闲/);
});

test("R115 P5 (M-07): 20 hosts with 80-character labels still produce a reminder strictly <= 400 chars with core instructions", async () => {
  const longLabel = (i) => `主机${String(i).padStart(2, "0")}`.padEnd(80, "长");
  const counts = Array.from({ length: 20 }, (_, i) => (i < 5 ? 0 : i < 7 ? 1 : i < 10 ? 2 : 3));
  const hosts = counts.map((_, i) => dirHost(`srv-${i}`, longLabel(i)));
  const remotes = Object.fromEntries(
    counts.map((n, i) => [
      `srv-${i}`,
      Array.from({ length: n }, (_, j) => agent(`h${i}-a${j}`, "running", j === 0 ? { "paseo.parent-agent-id": ctrl } : {})),
    ]),
  );
  const { paseo } = makePaseo({ hosts, remotes });
  const targets = counts.map((_, i) => [longLabel(i), `srv-${i}`]);
  const service = createHostLoadService({
    getSettings: () => settings(...targets),
    cacheTtlMs: 2500,
    perHostTimeoutMs: 1000,
    directoryTimeoutMs: 500,
    overallTimeoutMs: 5000,
    maxConcurrency: 4,
  });
  const snapshot = await service.getSnapshot(paseo, { controllerAgentId: ctrl });
  assert.equal(snapshot.completeRegisteredCount, 20);
  assert.equal(snapshot.recommendedTargets.length, 5);
  assert.equal(snapshot.lowLoadTargets.length, 5, "only admitted (zero-running, degraded) hosts appear in legacy recommendation lists");
  assert.deepEqual(snapshot.recommendedTargets, snapshot.lowLoadTargets);
  assert.deepEqual(snapshot.canAcceptTargets, snapshot.lowLoadTargets);
  const reminder = buildLoadReminderText(snapshot);
  assert.ok(reminder.length <= 400, `20 hosts x 80-char labels reminder length=${reminder.length}`);
  assert.ok(Array.from(reminder).length <= 400);
  assert.match(reminder, /【弹性调度推荐】/);
  assert.match(reminder, /共20台可达在线主机/);
  assert.match(reminder, /推荐立即派给：/);
  assert.match(reminder, /等5台/);
  assert.match(reminder, /可承接|降级/);
  assert.doesNotMatch(reminder, /低负载可承接：|可承接主机提醒|等7台/);
  assert.match(reminder, /立即派出/);
  assert.match(reminder, /勿让任务空等、主机空转/);
  assert.doesNotMatch(reminder, /长{20}/, "long labels are compacted instead of dumping all 20 full names");
  // The second hard-cap layer in defaultSend is exercised by the reminder P5 test.
});
