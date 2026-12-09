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
