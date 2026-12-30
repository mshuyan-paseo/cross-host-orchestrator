import assert from "node:assert/strict";
import { test } from "node:test";
import contribute from "../index.server.ts";

function createFixedServicePaseo() {
  return {
    hosts: {
      list: async () => ({ self: { serverId: "srv-local", label: "local" }, hosts: [] }),
      client: async () => { throw new Error("remote client unused by server-hook tests"); },
    },
    agents: {
      subscribe: () => () => {},
      list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }),
      ref: () => ({ subscribe: () => () => {}, applyConfig: async () => ({ notice: null }) }),
    },
  };
}

function createMockServer() {
  const hooks = [];
  const settingsListeners = [];
  const defaultValues = {
    enabled: true,
    controllerLabel: "",
    controllerNodeHint: "",
    localHostPathStyle: "posix",
    controllerFallbackProjectDir: "",
    enforceLocalReportPaths: true,
    targetHosts: [],
    pathMappings: [],
    extraNotes: "",
    notificationDeliveryEnabled: true,
    notificationForceWaitSeconds: 600,
  };
  let settingsState = { status: "ready", revision: "1", values: defaultValues };
  const settings = {
    read: async () => settingsState,
    subscribe: (listener) => {
      settingsListeners.push(listener);
      return () => {
        const index = settingsListeners.indexOf(listener);
        if (index !== -1) settingsListeners.splice(index, 1);
      };
    },
  };
  return {
    hooks,
    settingsListeners,
    settings,
    setSettings: (values) => {
      settingsState = { status: "ready", revision: String(Number(settingsState.revision) + 1), values: { ...defaultValues, ...values } };
      for (const listener of settingsListeners) {
        listener(settingsState);
      }
    },
    server: {
      paseo: createFixedServicePaseo(),
      registerSettings: () => settings,
      addHook: (name, handler) => {
        hooks.push({ name, handler });
        return () => {
          const index = hooks.findIndex((h) => h.name === name && h.handler === handler);
          if (index !== -1) hooks.splice(index, 1);
        };
      },
    },
  };
}

test("server hook is registered", () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  assert.ok(hook);
});

test("134-D: no recovery-only agent.create.after hook and no host observation/polling", async () => {
  const mock = createMockServer();
  const cleanup = contribute(mock.server);
  // R252 (REQ-38): the ONLY agent.create.after hook is the managed-workspace reclaim cancel/state
  // cleanup observer. The retired recovery-only hook must not return, and the R252 hook performs
  // no host observation/polling.
  const createAfterHooks = mock.hooks.filter((h) => h.name === "agent.create.after");
  assert.equal(createAfterHooks.length, 1, "only the R252 managed-workspace reclaim cancel hook is registered");
  assert.equal(createAfterHooks[0].handler.toString().includes("child-notify-recovery"), false);
  const { paseo, calls } = hostsCapablePaseo();
  const open = mock.hooks.find((h) => h.name === "agent.open.before");
  await open.handler(
    { request: { agentId: "a", reason: "refresh", background: false, purpose: "interactive", labels: {}, capabilities: {} } },
    { paseo },
  );
  const turn = mock.hooks.find((h) => h.name === "agent.turn.before");
  await turn.handler({ agent: { id: "a" }, turnId: "t" }, { paseo });
  await flushMicro(); await flushMicro();
  assert.equal(calls.observe, 0, "retired recovery must not observe hosts");
  assert.equal(calls.list, 0, "retired recovery must not poll hosts.list");
  cleanup();
});

// ---- hosts-capable Paseo double + microtask flush (retained for the 134-D no-recovery assertion) ----

const flushMicro = () => new Promise((resolve) => setImmediate(resolve));

function hostsCapablePaseo() {
  const calls = { observe: 0, list: 0 };
  const directory = {
    self: { serverId: "srv-local", label: "local" },
    hosts: [
      {
        registrationId: "h", serverId: "srv-remote", label: "remote", source: { id: "s", key: "k" },
        metadata: {}, enabled: true, status: "online", targetDescription: "", lastOnlineAt: null,
        nextRetryAt: null, error: null, connectedAt: new Date().toISOString(),
      },
    ],
  };
  const paseo = {
    hosts: {
      list: async () => { calls.list++; return directory; },
      observe: () => { calls.observe++; return { ready: Promise.resolve(directory), subscribe: () => () => {}, release: async () => {} }; },
      client: async () => { throw new Error("not used in this test"); },
    },
    agents: { ref: () => ({ refresh: async () => null, send: async () => {} }) },
  };
  return { paseo, calls };
}

test("server hook injects prompt for interactive root session", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const request = {
    provider: "claude",
    background: false,
    purpose: "interactive",
    labels: {},
    appendSystemPrompt: [],
  };
  const result = await hook.handler({ request }, { paseo: {} });
  assert.ok(result.appendSystemPrompt.length > 0);
  assert.match(result.appendSystemPrompt[0], /角色与边界/);
});

test("server hook does not inject for background task", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const request = {
    provider: "claude",
    background: true,
    purpose: "interactive",
    labels: {},
    appendSystemPrompt: [],
  };
  const result = await hook.handler({ request }, { paseo: {} });
  assert.equal(result, undefined);
});

test("server hook unsubscribes and disposes", () => {
  const { server, settingsListeners } = createMockServer();
  const cleanup = contribute(server);
  cleanup();
  assert.equal(settingsListeners.length, 0);
});

test("server hook does not inject after settings change to disabled", async () => {
  const mock = createMockServer();
  contribute(mock.server);
  const hook = mock.hooks.find((h) => h.name === "agent.open.before");
  mock.setSettings({ enabled: false });
  const request = {
    provider: "claude",
    background: false,
    purpose: "interactive",
    labels: {},
    appendSystemPrompt: [],
  };
  const result = await hook.handler({ request }, { paseo: {} });
  assert.equal(result, undefined);
});

test("server hook safely handles settings.read() rejection", async () => {
  const hooks = [];
  const settings = {
    read: async () => {
      throw new Error("settings read failed");
    },
    subscribe: () => () => {},
  };
  const server = {
    paseo: createFixedServicePaseo(),
    registerSettings: () => settings,
    addHook: (name, handler) => {
      hooks.push({ name, handler });
      return () => {};
    },
  };
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const request = {
    provider: "claude",
    background: false,
    purpose: "interactive",
    labels: {},
    appendSystemPrompt: [],
  };
  const result = await hook.handler({ request }, { paseo: {} });
  assert.equal(result, undefined);
});

function makeToolPaseo() {
  return {
    hosts: {
      list: async () => ({ self: { serverId: "srv-self", label: "controller" }, hosts: [] }),
      client: async () => {
        throw new Error("remote client should not be called for self query");
      },
    },
    projects: {
      list: async () => ({
        requestId: "r",
        projects: [
          { projectId: "p-misc", projectDisplayName: "杂项", projectRootPath: "/e/ai-workspace/杂项", projectKind: "directory" },
        ],
      }),
    },
    workspaces: {
      list: async () => ({
        requestId: "r",
        entries: [],
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      }),
    },
  };
}

function makeToolContext(paseo) {
  return {
    agent: { id: "agent-1", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/e", title: null, background: false, metadata: {} },
    paseo,
    signal: new AbortController().signal,
  };
}

test("server hook injects appendSystemPrompt and list_target_projects tool together", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const request = {
    provider: "claude",
    background: false,
    purpose: "interactive",
    labels: {},
    appendSystemPrompt: ["existing instruction"],
    tools: [],
  };
  const result = await hook.handler({ request }, { paseo: {} });
  assert.deepEqual(result.appendSystemPrompt.slice(0, 1), ["existing instruction"]);
  assert.match(result.appendSystemPrompt[1], /角色与边界/);
  // Dispatch 106-B + R115: the open attaches all four plugin tools by default.
  assert.equal(result.tools.length, 4);
  assert.deepEqual(result.tools.map((t) => t.name), ["list_target_projects", "list_host_load", "archive_remote_agent", "archive_remote_workspace"]);
  for (const tool of result.tools) assert.equal(typeof tool.execute, "function");
});

test("server hook safely merges when request.tools is undefined", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const request = {
    provider: "claude",
    background: false,
    purpose: "interactive",
    labels: {},
  };
  assert.equal(request.tools, undefined);
  const result = await hook.handler({ request }, { paseo: {} });
  assert.equal(result.tools.length, 4);
  assert.equal(result.tools[0].name, "list_target_projects");
  assert.equal(result.tools[1].name, "list_host_load");
  assert.ok(result.appendSystemPrompt.length > 0);
});

test("server hook preserves pre-existing tools", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const existingTool = { name: "other_tool", description: "x", input: {}, execute: async () => ({}) };
  const request = {
    provider: "claude",
    background: false,
    purpose: "interactive",
    labels: {},
    tools: [existingTool],
  };
  const result = await hook.handler({ request }, { paseo: {} });
  assert.equal(result.tools.length, 5);
  assert.equal(result.tools[0], existingTool);
  assert.deepEqual(result.tools.slice(1).map((t) => t.name), ["list_target_projects", "list_host_load", "archive_remote_agent", "archive_remote_workspace"]);
});

test("background and worker sessions get no tools injected", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  for (const request of [
    { provider: "claude", background: true, purpose: "interactive", labels: {} },
    { provider: "claude", background: false, purpose: "interactive", labels: { "orchestrator.role": "worker" } },
    { provider: "claude", background: false, purpose: "interactive", labels: { "paseo.parent-agent-id": "parent-1" } },
  ]) {
    const result = await hook.handler({ request }, { paseo: {} });
    assert.equal(result, undefined);
  }
});

test("injected tool reads the latest settings after a settings change", async () => {
  const mock = createMockServer();
  contribute(mock.server);
  const hook = mock.hooks.find((h) => h.name === "agent.open.before");
  const request = { provider: "claude", background: false, purpose: "interactive", labels: {} };
  const result = await hook.handler({ request }, { paseo: {} });
  const tool = result.tools.find((t) => t.name === "list_target_projects");
  const paseo = makeToolPaseo();

  const before = await tool.execute({}, makeToolContext(paseo));
  assert.equal(before.isError, undefined);
  assert.equal(before.structuredContent.recommendedFallback.source, "registered_misc");

  mock.setSettings({ controllerFallbackProjectDir: "/e/ai-workspace/杂项" });
  const after = await tool.execute({}, makeToolContext(paseo));
  assert.equal(after.structuredContent.recommendedFallback.source, "configured");
  assert.equal(after.structuredContent.recommendedFallback.projectId, "p-misc");
});

// ---- CH-D1: open.before wiring — refresh attaches immediately, first open stays deferred ----

function makeDeliveryPaseo() {
  const counters = { queueSubscribe: 0, timelineSubscribe: 0, refresh: 0 };
  const queueListeners = new Set();
  const promoteCalls = [];
  const handle = {
    get status() { return "running"; },
    refresh: async () => { counters.refresh++; return { agent: { id: "agent-1", status: "running" } }; },
    queue: {
      subscribe: (listener) => {
        counters.queueSubscribe++;
        queueListeners.add(listener);
        return () => queueListeners.delete(listener);
      },
      list: async () => ({ held: false, items: [] }),
      promote: async (messageId, behavior) => {
        promoteCalls.push({ messageId, behavior });
        return { promoted: true };
      },
    },
    timeline: {
      subscribe: () => {
        counters.timelineSubscribe++;
        const unsubscribe = () => {};
        unsubscribe.ready = Promise.resolve();
        return unsubscribe;
      },
    },
    subscribe: () => () => {},
  };
  return {
    counters,
    promoteCalls,
    emitQueue: (state) => { for (const listener of [...queueListeners]) listener(state); },
    paseo: { agents: { ref: () => handle } },
  };
}

test("CH-D1: a refresh open attaches the delivery subscriptions immediately", async () => {
  const mock = createMockServer();
  const { counters, paseo } = makeDeliveryPaseo();
  mock.server.paseo = paseo;
  contribute(mock.server);
  const hook = mock.hooks.find((h) => h.name === "agent.open.before");
  const request = {
    agentId: "agent-1", provider: "antigravity", background: false, purpose: "interactive",
    labels: {}, reason: "refresh",
  };
  const result = await hook.handler({ request }, { paseo });
  assert.ok(result, "refresh of a controller session still injects the rules");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(counters.queueSubscribe, 1, "reason=refresh must attach at open to cover the current turn");
  assert.equal(counters.timelineSubscribe, 1);
});

test("CH-D1: a first open (reason=create) never attaches before turn.before", async () => {
  const mock = createMockServer();
  const { counters, paseo } = makeDeliveryPaseo();
  mock.server.paseo = paseo;
  contribute(mock.server);
  const hook = mock.hooks.find((h) => h.name === "agent.open.before");
  const request = {
    agentId: "agent-1", provider: "antigravity", background: false, purpose: "interactive",
    labels: {}, reason: "create",
  };
  const result = await hook.handler({ request }, { paseo });
  assert.ok(result);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(counters.queueSubscribe, 0, "first open must stay register-only (no Unknown agent regression)");
  assert.equal(counters.timelineSubscribe, 0);
  assert.equal(counters.refresh, 0);
  const turnHook = mock.hooks.find((h) => h.name === "agent.turn.before");
  assert.ok(turnHook, "turn.before hook is registered");
  await turnHook.handler({ agent: { id: "agent-1" }, turnId: "t" }, { paseo });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(counters.queueSubscribe, 1, "turn.before attaches as before");
});

test("CH-D1: an open without a reason field stays deferred (strictly opt-in refresh)", async () => {
  const mock = createMockServer();
  const { counters, paseo } = makeDeliveryPaseo();
  mock.server.paseo = paseo;
  contribute(mock.server);
  const hook = mock.hooks.find((h) => h.name === "agent.open.before");
  const request = {
    agentId: "agent-1", provider: "antigravity", background: false, purpose: "interactive", labels: {},
  };
  await hook.handler({ request }, { paseo });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(counters.queueSubscribe, 0);
});

// ---- P4-6 (R3-01): CH-L2 wiring — settings.subscribe must trigger settingsChanged() ----

test("CH-L2 wiring: saving a smaller force wait recomputes via settings.subscribe and interrupts once", async (t) => {
  const mock = createMockServer(); // defaults: delivery enabled, force wait 600s
  const { counters, paseo, emitQueue, promoteCalls } = makeDeliveryPaseo();
  mock.server.paseo = paseo;
  const cleanup = contribute(mock.server);
  t.after(() => cleanup()); // dispose clears every real timer even if an assertion fails
  const openHook = mock.hooks.find((h) => h.name === "agent.open.before");
  // A refresh replay attaches immediately; the mock agent is registered and running.
  const request = {
    agentId: "agent-1", provider: "antigravity", background: false, purpose: "interactive",
    labels: {}, reason: "refresh",
  };
  const result = await openHook.handler({ request }, { paseo });
  assert.ok(result, "refresh of a controller session still injects the rules");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(counters.queueSubscribe, 1, "the controller is attached and running");

  // An agent-sourced item already 120s old: past the 3s grace, but the 600s force deadline is
  // still ~480s ahead, so nothing may be promoted yet.
  emitQueue({
    held: false,
    items: [{
      id: "m1", seq: 1, enqueuedAt: new Date(Date.now() - 120000).toISOString(),
      text: "sub-session result", sender: { kind: "agent_notification", agentId: "child-1" },
      held: false, state: "queued",
    }],
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(promoteCalls.length, 0, "the 600s deadline has not been reached");

  // The user saves a smaller wait. The settings.subscribe callback must call settingsChanged(),
  // which re-arms the force deadline; it is already past, so the delay clamps to 0 and the
  // interrupt fires on the next timers phase (before this test's own 0ms flush timers).
  mock.setSettings({ notificationForceWaitSeconds: 30 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(promoteCalls.length, 1,
    "settings.subscribe → settingsChanged must flush the already-due delivery immediately");
  assert.equal(promoteCalls[0].messageId, "m1");
  assert.equal(promoteCalls[0].behavior, "interrupt");
});

// ---- W5: agent.open.before honours the provider's session capabilities ----

function openCapabilityRequest(capabilities) {
  return {
    agentId: "agent-1",
    provider: "antigravity",
    background: false,
    purpose: "interactive",
    labels: {},
    appendSystemPrompt: ["existing instruction"],
    tools: [],
    capabilities,
  };
}

test("W5: tools=false keeps the orchestrator rules but attaches no tool and no tool guidance", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const result = await hook.handler(
    { request: openCapabilityRequest({ tools: false, disabledTools: [], appendSystemPrompt: true }) },
    { paseo: {} },
  );
  assert.ok(result, "the core rules must still be injected");
  // The original tools list is left untouched; the plugin's tool is not added to it.
  assert.deepEqual(result.tools, []);
  assert.deepEqual(result.appendSystemPrompt.slice(0, 1), ["existing instruction"]);
  assert.doesNotMatch(result.appendSystemPrompt[1], /list_target_projects/);
  assert.doesNotMatch(result.appendSystemPrompt[1], /archive_remote_agent/);
  assert.doesNotMatch(result.appendSystemPrompt[1], /archive_remote_workspace/);
  assert.doesNotMatch(result.appendSystemPrompt[1], /list_host_load/);
  assert.doesNotMatch(result.appendSystemPrompt[1], /recommendedFallback/);
  assert.match(result.appendSystemPrompt[1], /角色与边界/);
  assert.match(result.appendSystemPrompt[1], /含空项目/);
});

test("W5: disabledTools blocks list_target_projects and its prompt guidance", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const result = await hook.handler(
    { request: openCapabilityRequest({ tools: true, disabledTools: ["list_target_projects"], appendSystemPrompt: true }) },
    { paseo: {} },
  );
  assert.ok(result);
  // Dispatch 106-B + R115: disabling one tool leaves the other three attached.
  assert.deepEqual(result.tools.map((t) => t.name), ["list_host_load", "archive_remote_agent", "archive_remote_workspace"]);
  assert.doesNotMatch(result.appendSystemPrompt[1], /list_target_projects/);
  assert.match(result.appendSystemPrompt[1], /archive_remote_agent/);
  assert.match(result.appendSystemPrompt[1], /archive_remote_workspace/);
  assert.match(result.appendSystemPrompt[1], /角色与边界/);
});

test("W5: appendSystemPrompt=false attaches the tool without appending instructions", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const result = await hook.handler(
    { request: openCapabilityRequest({ tools: true, disabledTools: [], appendSystemPrompt: false }) },
    { paseo: {} },
  );
  assert.ok(result);
  assert.equal(result.tools.length, 4);
  assert.deepEqual(result.tools.map((t) => t.name), ["list_target_projects", "list_host_load", "archive_remote_agent", "archive_remote_workspace"]);
  assert.deepEqual(result.appendSystemPrompt, ["existing instruction"]);
});

test("W5: the full default capabilities attach the tool and the complete rules", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const result = await hook.handler(
    { request: openCapabilityRequest({ tools: true, disabledTools: [], appendSystemPrompt: true }) },
    { paseo: {} },
  );
  assert.equal(result.tools.length, 4);
  assert.deepEqual(result.tools.map((t) => t.name), ["list_target_projects", "list_host_load", "archive_remote_agent", "archive_remote_workspace"]);
  assert.match(result.appendSystemPrompt[1], /必须先调用本插件提供的 `list_target_projects`/);
  assert.match(result.appendSystemPrompt[1], /recommendedFallback/);
  assert.match(result.appendSystemPrompt[1], /archive_remote_agent/);
  assert.match(result.appendSystemPrompt[1], /archive_remote_workspace/);
});

test("W5: with both capabilities off nothing is attached, but the controller is still tracked", async () => {
  const mock = createMockServer();
  const { counters, paseo } = makeDeliveryPaseo();
  mock.server.paseo = paseo;
  contribute(mock.server);
  const hook = mock.hooks.find((h) => h.name === "agent.open.before");
  const request = { ...openCapabilityRequest({ tools: false, disabledTools: [], appendSystemPrompt: false }), reason: "refresh" };
  const result = await hook.handler({ request }, { paseo });
  assert.equal(result, undefined);
  // trackController still ran: the refresh replay attached the delivery subscriptions.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(counters.queueSubscribe, 1);
  assert.equal(counters.timelineSubscribe, 1);
});

// --- R51: the hook injects the fixed standard Gemini Neon lock for every controller provider ---

test("R8-V2: every controller provider injects the identical fixed Neon lock without a session context block", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const injections = [];
  for (const provider of ["antigravity", "claude", "dsh-managed", "other-executor"]) {
    const request = {
      agentId: `agent-r8v2-${provider}`,
      provider,
      background: false,
      purpose: "interactive",
      labels: {},
      appendSystemPrompt: [],
    };
    const result = await hook.handler({ request }, { paseo: {} });
    assert.ok(result.appendSystemPrompt.length > 0);
    const injected = result.appendSystemPrompt[0];
    assert.doesNotMatch(injected, /# 当前主控会话上下文/);
    assert.ok(!injected.includes(`agent-r8v2-${provider}`), "no session identity is injected");
    assert.match(injected, /角色与边界/);
    // The fixed standard Gemini Neon lock travels with the injected rules regardless of the controller provider.
    assert.ok(injected.includes("固定只允许使用 `Gemini Neon`（模型 ID：`gemini-4-neon`）"), "section three lock");
    assert.ok(injected.includes("`provider` 固定传 `antigravity/gemini-4-neon`"), "call contract lock");
    assert.ok(injected.includes("与当前主控会话使用什么执行器或模型无关"), "session independence");
    assert.ok(injected.includes("固定切换至目标主机上的 `antigravity/gemini-4-neon`（`Gemini Neon`）"), "section four lock");
    assert.ok(injected.includes("固定只允许使用 `antigravity/gemini-4-neon`（`Gemini Neon`）"), "section five lock");
    assert.ok(injected.includes('modeId: "full-access"'), "full-access mode stays explicit");
    assert.ok(injected.includes("根因未明的疑难排障/并发状态机/架构决策/高风险评审在临时 Antigravity 会话中也只用 `high`"), "R200: injected fallback caps reasoning at high from declared thinkingOptions");
    assert.ok(injected.includes("推理档位最高只允许 `high`，严禁写 `xhigh`/`max` 或更高档位"), "R200: injected fallback explicitly forbids xhigh/max");
    assert.ok(injected.includes("若该模型 `thinkingOptions` 为空则不传"), "empty thinkingOptions must omit thinkingOptionId");
    assert.ok(!injected.includes("gemini-pro-orchestrator-neon"), "retired hybrid model id must not be injected");
    assert.ok(!injected.includes("Orchestrator (Neon)"), "retired hybrid display name must not be injected");
    injections.push(injected);
  }
  assert.ok(injections.every((text) => text === injections[0]), "the injected rules are provider-independent");
});

test("R8-V2: a legacy fixture without agentId injects the fixed Neon lock without a session context block", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const request = {
    provider: "claude",
    background: false,
    purpose: "interactive",
    labels: {},
    appendSystemPrompt: [],
  };
  const result = await hook.handler({ request }, { paseo: {} });
  assert.ok(result.appendSystemPrompt.length > 0);
  assert.doesNotMatch(result.appendSystemPrompt[0], /# 当前主控会话上下文/);
  assert.match(result.appendSystemPrompt[0], /角色与边界/);
  assert.ok(result.appendSystemPrompt[0].includes("antigravity/gemini-4-neon"));
  assert.ok(!result.appendSystemPrompt[0].includes("gemini-pro-orchestrator-neon"));
});

test("R8-V2: a whitespace agentId injects the fixed Neon lock without a session context block", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const request = {
    agentId: "   ",
    provider: "antigravity",
    background: false,
    purpose: "interactive",
    labels: {},
    appendSystemPrompt: [],
  };
  const result = await hook.handler({ request }, { paseo: {} });
  assert.ok(result.appendSystemPrompt.length > 0);
  assert.doesNotMatch(result.appendSystemPrompt[0], /# 当前主控会话上下文/);
  assert.ok(result.appendSystemPrompt[0].includes("antigravity/gemini-4-neon"));
  assert.ok(!result.appendSystemPrompt[0].includes("gemini-pro-orchestrator-neon"));
});

// ---- Dispatch 106-B: each remote archive tool is gated independently by capabilities ----

test("W5: disabledTools blocks each remote archive tool independently", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");

  const withoutAgent = await hook.handler(
    { request: openCapabilityRequest({ tools: true, disabledTools: ["archive_remote_agent"], appendSystemPrompt: true }) },
    { paseo: {} },
  );
  assert.deepEqual(withoutAgent.tools.map((t) => t.name), ["list_target_projects", "list_host_load", "archive_remote_workspace"]);
  assert.doesNotMatch(withoutAgent.appendSystemPrompt[1], /archive_remote_agent/);
  assert.match(withoutAgent.appendSystemPrompt[1], /archive_remote_workspace/);

  const withoutWorkspace = await hook.handler(
    { request: openCapabilityRequest({ tools: true, disabledTools: ["archive_remote_workspace"], appendSystemPrompt: true }) },
    { paseo: {} },
  );
  assert.deepEqual(withoutWorkspace.tools.map((t) => t.name), ["list_target_projects", "list_host_load", "archive_remote_agent"]);
  assert.doesNotMatch(withoutWorkspace.appendSystemPrompt[1], /archive_remote_workspace/);
  assert.match(withoutWorkspace.appendSystemPrompt[1], /archive_remote_agent/);
});

test("W5: all four plugin tools disabled attaches none and the prompt names none", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const result = await hook.handler(
    { request: openCapabilityRequest({ tools: true, disabledTools: ["list_target_projects", "list_host_load", "archive_remote_agent", "archive_remote_workspace"], appendSystemPrompt: true }) },
    { paseo: {} },
  );
  assert.ok(result, "the core rules stay attached even without any tool");
  assert.deepEqual(result.tools, []);
  assert.doesNotMatch(result.appendSystemPrompt[1], /list_target_projects/);
  assert.doesNotMatch(result.appendSystemPrompt[1], /archive_remote_agent/);
  assert.doesNotMatch(result.appendSystemPrompt[1], /archive_remote_workspace/);
  assert.match(result.appendSystemPrompt[1], /角色与边界/);
});

test("R115: list_host_load is gated independently by provider tool policy", async () => {
  const { server, hooks } = createMockServer();
  contribute(server);
  const hook = hooks.find((h) => h.name === "agent.open.before");
  const withoutLoad = await hook.handler(
    { request: openCapabilityRequest({ tools: true, disabledTools: ["list_host_load"], appendSystemPrompt: true }) },
    { paseo: {} },
  );
  assert.deepEqual(withoutLoad.tools.map((t) => t.name), ["list_target_projects", "archive_remote_agent", "archive_remote_workspace"]);
  assert.doesNotMatch(withoutLoad.appendSystemPrompt[1], /list_host_load/, "the shared prompt never names the new tool");
  assert.match(withoutLoad.appendSystemPrompt[1], /list_target_projects/);

  const withLoad = await hook.handler(
    { request: openCapabilityRequest({ tools: true, disabledTools: [], appendSystemPrompt: false }) },
    { paseo: {} },
  );
  const loadTool = withLoad.tools.find((t) => t.name === "list_host_load");
  assert.ok(loadTool, "tools-enabled root sessions receive list_host_load");
  assert.equal(typeof loadTool.execute, "function");
  assert.equal(loadTool.input.safeParse({}).success, true);
  assert.equal(loadTool.input.safeParse({ serverId: "srv-x" }).success, false);

  const withLoadPrompt = await hook.handler(
    { request: openCapabilityRequest({ tools: true, disabledTools: [], appendSystemPrompt: true }) },
    { paseo: {} },
  );
  assert.match(withLoadPrompt.appendSystemPrompt[1], /派单前先调用 `list_host_load` 查看各在线主机实时负载，优先派给推荐\/低负载可承接主机，勿自行轮询 `list_agents`/);
});
