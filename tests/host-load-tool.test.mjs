import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostLoadService } from "../server/host-load.ts";
import { createListHostLoadTool } from "../server/host-load-tool.ts";

const SELF = "srv-self";
const ctrl = "ctrl-root-9";

function target(label, serverId) {
  return { label, serverId, os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" };
}

function settings(...hosts) {
  return {
    enabled: true,
    targetHosts: hosts.map(([label, serverId]) => target(label, serverId)),
    pathMappings: [],
    notificationDeliveryEnabled: true,
    notificationForceWaitSeconds: 120,
  };
}

function host(serverId, label, status = "online", enabled = true) {
  return { registrationId: `reg-${serverId}`, serverId, label, enabled, status, error: null, source: { id: "s", key: "k" }, metadata: {} };
}

function agent(id, status, labels = {}) {
  return { id, status, labels };
}

function api(entries) {
  return { entries: entries.map((a) => ({ agent: a })), pageInfo: { hasMore: false, nextCursor: null, totalCount: entries.length } };
}

function contextFor(paseo, overrides = {}) {
  const controller = new AbortController();
  return {
    agent: { id: ctrl, background: false, parentAgentId: null, metadata: {}, provider: "dsh-managed", cwd: "C:\\workspace", workspaceId: "ws-1", title: "主控" },
    paseo,
    notifications: { send: async () => ({ status: "sent" }) },
    signal: controller.signal,
    ...overrides,
  };
}

test("R115 list_host_load is a read-only tool with empty strict input schema", () => {
  const service = createHostLoadService({ getSettings: () => settings() });
  const tool = createListHostLoadTool({ service });
  assert.equal(tool.name, "list_host_load");
  assert.equal(typeof tool.title, "string");
  assert.match(tool.description, /只读/);
  assert.match(tool.description, /推荐/);
  assert.match(tool.description, /实时/);
  assert.equal(typeof tool.execute, "function");
  // strict empty object: no mutating options exist at all.
  const parsed = tool.input.safeParse({});
  assert.equal(parsed.success, true);
  assert.equal(tool.input.safeParse({ serverId: "srv-a" }).success, false);
  assert.equal(tool.input.safeParse({ force: true }).success, false);
});

test("R115 list_host_load returns the full unified snapshot and explicitly bypasses the cache", async () => {
  let counts = { "srv-company": 3, "srv-home": 2, "srv-laptop": 0 };
  const disposed = [];
  const lists = {};
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: SELF, label: "本机" },
        hosts: [host("srv-company", "公司-pc"), host("srv-home", "家-pc"), host("srv-laptop", "公司-笔记本")],
      }),
      client: async (serverId) => ({
        agents: {
          list: async () => {
            lists[serverId] = (lists[serverId] ?? 0) + 1;
            const n = counts[serverId];
            const entries = Array.from({ length: n }, (_, i) =>
              agent(`${serverId}-${i}`, "running", i === 0 && serverId !== "srv-laptop" ? { "paseo.parent-agent-id": ctrl } : {}),
            );
            return api(entries);
          },
        },
        dispose: async () => {
          disposed.push(serverId);
        },
      }),
    },
    agents: { list: async () => api([]) },
  };
  let now = 1000;
  const service = createHostLoadService({
    getSettings: () => settings(["公司-pc", "srv-company"], ["家-pc", "srv-home"], ["公司-笔记本", "srv-laptop"]),
    now: () => now,
    cacheTtlMs: 2500,
    perHostTimeoutMs: 300,
    directoryTimeoutMs: 300,
    overallTimeoutMs: 2000,
    maxConcurrency: 4,
  });
  const tool = createListHostLoadTool({ service });
  const first = await tool.execute({}, contextFor(paseo));
  assert.equal(first.isError, undefined);
  const sc = first.structuredContent;
  // R123 r2 M-01: only the zero-running laptop (degraded one-slot, no telemetry) is admitted;
  // legacy recommendation/skew fields are derived from admitted hosts only.
  assert.equal(sc.imbalanced, false);
  assert.equal(sc.imbalanceKind, null);
  assert.equal(sc.hasSlack, false);
  assert.equal(sc.loadGap, 0);
  assert.deepEqual(sc.recommendedTargets, [{ label: "公司-笔记本", serverId: "srv-laptop", runningCount: 0 }]);
  assert.deepEqual(sc.idleTargets, [{ label: "公司-笔记本", serverId: "srv-laptop", runningCount: 0 }]);
  assert.deepEqual(sc.lowLoadTargets, [{ label: "公司-笔记本", serverId: "srv-laptop", runningCount: 0 }]);
  assert.deepEqual(sc.canAcceptTargets, sc.lowLoadTargets);
  assert.deepEqual(sc.hosts.map((h) => [h.label, h.runningCount, h.controllerRunningCount, h.totalRunningCount]), [
    ["公司-笔记本", 0, 0, 0],
    ["家-pc", 2, 1, 2],
    ["公司-pc", 3, 1, 3],
  ]);
  assert.match(first.text, /\[跨主机实时负载\]/);
  assert.match(first.text, /公司-笔记本: 0在跑\(仅会话数观测\)/);
  assert.match(first.text, /\[弹性调度\] 任务重量:heavy；推荐:1\.公司-笔记本\(未装采集降级\(0在跑可接1路\)\)/);
  assert.match(first.text, /家-pc:未装采集降级\(2在跑暂缓\)/);
  assert.doesNotMatch(first.text, /【可承接主机】|推荐立即派给|\(空闲\)/);
  assert.match(first.text, /"recommendedTargets"/);
  assert.match(first.text, /"idleTargets"/);
  assert.match(first.text, /"lowLoadTargets"/);
  assert.match(first.text, /"canAcceptTargets"/);
  assert.deepEqual([...new Set(disposed)].sort(), ["srv-company", "srv-home", "srv-laptop"]);
  assert.equal(disposed.length, 3, "every remote client released exactly once");

  // Within TTL another tool call still performs a fresh live scan (explicit query is real-time).
  now += 100;
  counts = { "srv-company": 1, "srv-home": 1, "srv-laptop": 1 };
  const second = await tool.execute({}, contextFor(paseo));
  assert.equal(second.isError, undefined);
  assert.equal(second.structuredContent.imbalanced, false);
  assert.equal(second.structuredContent.hasSlack, false, "all 1-running hosts are evenly loaded");
  assert.deepEqual(second.structuredContent.lowLoadTargets, []);
  assert.deepEqual(second.structuredContent.canAcceptTargets, []);
  assert.deepEqual(second.structuredContent.hosts.map((h) => h.runningCount), [1, 1, 1]);
  assert.equal(lists["srv-company"], 2, "tool explicit query bypassed the warm cache");
  assert.equal(disposed.length, 6, "released again after the fresh scan");
});

test("R115 list_host_load reports offline hosts without recommending them and never leaks errors", async () => {
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: SELF, label: "本机" },
        hosts: [host("srv-a", "A"), host("srv-off", "Offline", "offline"), host("srv-throw", "Throw")],
      }),
      client: async (serverId) => ({
        agents: {
          list: async () => {
            if (serverId === "srv-throw") throw new Error("boom at D:\\secret\\token.txt key=abcd1234");
            return api([agent("a1", "running"), agent("a2", "idle")]);
          },
        },
        dispose: async () => {},
      }),
    },
    agents: { list: async () => api([]) },
  };
  const service = createHostLoadService({
    getSettings: () => settings(["A", "srv-a"], ["Offline", "srv-off"], ["Throw", "srv-throw"]),
    cacheTtlMs: 2500,
    perHostTimeoutMs: 250,
    directoryTimeoutMs: 250,
    overallTimeoutMs: 1500,
    maxConcurrency: 4,
  });
  const tool = createListHostLoadTool({ service });
  const result = await tool.execute({}, contextFor(paseo));
  assert.equal(result.isError, undefined);
  const byLabel = Object.fromEntries(result.structuredContent.hosts.map((h) => [h.label, h]));
  assert.equal(byLabel.Offline.online, false);
  assert.equal(byLabel.Offline.runningCount, null);
  assert.equal(byLabel.Throw.status, "error");
  assert.equal(byLabel.Throw.runningCount, null);
  assert.doesNotMatch(byLabel.Throw.error, /secret|token\.txt|abcd1234/);
  assert.deepEqual(result.structuredContent.recommendedTargets, [], "A is observed with 1 running but no telemetry -> conservative unavailable for dispatch");
  assert.equal(byLabel.A.runningCount, 1);
  assert.equal(byLabel.A.reason, "未装采集降级(1在跑暂缓)");
  assert.equal(result.structuredContent.imbalanced, false);
  assert.equal(result.structuredContent.hasSlack, false, "only one reachable host: no relative low-load candidate");
  assert.deepEqual(result.structuredContent.lowLoadTargets, []);
  assert.doesNotMatch(result.text, /secret|token\.txt|abcd1234/);
});

test("R115 list_host_load exposes low-load takers even when no host is idle or hard-imbalanced", async () => {
  const counts = { "srv-laptop": 1, "srv-home": 3, "srv-company": 3 };
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: SELF, label: "本机" },
        hosts: [host("srv-laptop", "公司-笔记本"), host("srv-home", "家-pc"), host("srv-company", "公司-pc")],
      }),
      client: async (serverId) => ({
        agents: {
          list: async () =>
            api(
              Array.from({ length: counts[serverId] }, (_, i) =>
                agent(`${serverId}-${i}`, "running", i === 0 ? { "paseo.parent-agent-id": ctrl } : {}),
              ),
            ),
        },
        dispose: async () => {},
      }),
    },
    agents: { list: async () => api([]) },
  };
  const service = createHostLoadService({
    getSettings: () => settings(["公司-笔记本", "srv-laptop"], ["家-pc", "srv-home"], ["公司-pc", "srv-company"]),
    cacheTtlMs: 2500,
    perHostTimeoutMs: 250,
    directoryTimeoutMs: 250,
    overallTimeoutMs: 1500,
    maxConcurrency: 4,
  });
  const tool = createListHostLoadTool({ service });
  const result = await tool.execute({}, contextFor(paseo));
  assert.equal(result.isError, undefined);
  const sc = result.structuredContent;
  assert.deepEqual(Object.fromEntries(sc.hosts.map((h) => [h.label, h.runningCount])), { "公司-笔记本": 1, "家-pc": 3, "公司-pc": 3 });
  assert.deepEqual(sc.hosts.map((h) => h.runningCount), [1, 3, 3], "still sorted ascending by runningCount");
  // All three hosts are busy and none has telemetry: the new engine admits nobody.
  assert.equal(sc.hasSlack, false);
  assert.equal(sc.loadGap, 0);
  assert.equal(sc.imbalanced, false);
  assert.equal(sc.imbalanceKind, null);
  assert.deepEqual(sc.idleTargets, [], "no host is idle");
  assert.deepEqual(sc.recommendedTargets, []);
  assert.deepEqual(sc.lowLoadTargets, []);
  assert.deepEqual(sc.canAcceptTargets, sc.lowLoadTargets);
  assert.match(result.text, /\[弹性调度\] 任务重量:heavy；推荐:无；各机:.*公司-笔记本:未装采集降级\(1在跑暂缓\)/);
  assert.doesNotMatch(result.text, /推荐立即派给|立即派出|【可承接主机】|\(空闲\)/);
});

test("R115 list_host_load fails clearly and safely when settings are not ready or directory fails", async () => {
  let settingsValue = null;
  const service = createHostLoadService({
    getSettings: () => settingsValue,
    cacheTtlMs: 2500,
    perHostTimeoutMs: 250,
    directoryTimeoutMs: 250,
    overallTimeoutMs: 1500,
  });
  const tool = createListHostLoadTool({ service });
  let touched = 0;
  const paseo = {
    hosts: {
      list: async () => {
        touched += 1;
        throw new Error("should not be reached while settings are not ready");
      },
    },
    agents: { list: async () => api([]) },
  };
  const notReady = await tool.execute({}, contextFor(paseo));
  assert.equal(notReady.isError, true);
  assert.match(notReady.text, /设置/);
  assert.equal(touched, 0, "no host directory call before settings are ready");

  settingsValue = settings(["A", "srv-a"]);
  paseo.hosts.list = async () => {
    touched += 1;
    throw new Error("denied reading /home/alice/.paseo/config.json password=topsecret999");
  };
  const failed = await tool.execute({}, contextFor(paseo));
  assert.equal(failed.isError, true);
  assert.match(failed.text, /读取主机目录失败/);
  assert.doesNotMatch(failed.text, /alice|config\.json|topsecret999/);
  assert.equal(failed.structuredContent.error !== undefined, true);
  assert.doesNotMatch(failed.structuredContent.error, /alice|topsecret999/);
  assert.equal(failed.structuredContent.imbalanced, false);
});

test("R115 list_host_load honours host cancellation without touching hosts", async () => {
  const service = createHostLoadService({ getSettings: () => settings(["A", "srv-a"]) });
  const tool = createListHostLoadTool({ service });
  const controller = new AbortController();
  controller.abort();
  let touched = 0;
  const paseo = {
    hosts: {
      list: async () => {
        touched += 1;
        return { self: { serverId: SELF, label: "本机" }, hosts: [] };
      },
    },
    agents: { list: async () => api([]) },
  };
  const result = await tool.execute({}, contextFor(paseo, { signal: controller.signal }));
  assert.equal(result.isError, true);
  assert.match(result.text, /取消/);
  assert.equal(touched, 0);
});

test("R115 list_host_load empty registry returns a readable zero-target result", async () => {
  const service = createHostLoadService({ getSettings: () => settings() });
  const tool = createListHostLoadTool({ service });
  let touched = 0;
  const paseo = {
    hosts: {
      list: async () => {
        touched += 1;
        return { self: { serverId: SELF, label: "本机" }, hosts: [] };
      },
    },
    agents: { list: async () => api([]) },
  };
  const result = await tool.execute({}, contextFor(paseo));
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent.hosts, []);
  assert.equal(result.structuredContent.imbalanced, false);
  assert.match(result.text, /未登记目标主机/);
  assert.equal(touched, 0, "no targets -> no directory RPC");
});
