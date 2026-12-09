import assert from "node:assert/strict";
import { test } from "node:test";
import contribute from "../index.server.ts";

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
  assert.equal(result.tools.length, 1);
  assert.equal(result.tools[0].name, "list_target_projects");
  assert.equal(typeof result.tools[0].execute, "function");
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
  assert.equal(result.tools.length, 1);
  assert.equal(result.tools[0].name, "list_target_projects");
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
  assert.equal(result.tools.length, 2);
  assert.equal(result.tools[0], existingTool);
  assert.equal(result.tools[1].name, "list_target_projects");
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
