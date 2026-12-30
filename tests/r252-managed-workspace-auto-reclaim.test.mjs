import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * R252 (REQ-38) — managed workspace auto-reclaim.
 *
 * Every test loads the R252 production modules lazily through `load()` so the pre-implementation
 * red baseline (commit 7ac4939b, old production code without these modules) reports explicit
 * per-test assertion failures instead of one import-time crash.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

async function load(relativePath) {
  try {
    return await import(relativePath);
  } catch (error) {
    return { __loadError: error };
  }
}

const contract = await load("../shared/managed-workspace.ts");
const guard = await load("../server/workspace-active-agents.ts");
const reclaimMod = await load("../server/managed-workspace-reclaim.ts");
const taggerMod = await load("../server/managed-workspace-tagger.ts");
const archiveMod = await import("../server/remote-archive-tools.ts");
const deliveryMod = await import("../server/notification-delivery.ts");
const promptMod = await import("../shared/prompt.ts");
const targetMod = await import("../server/target-host-client.ts");
const settingsMod = await import("../shared/settings.ts");
const { default: contribute } = await import("../index.server.ts");

function need(mod, label) {
  assert.equal(mod.__loadError, undefined, `${label} must be loadable: ${mod.__loadError?.message ?? "unknown import failure"}`);
  return mod;
}

const flushAsync = async (rounds = 6) => {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function createFakeClock(start = 1_700_000_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  const unrefCalls = { count: 0 };
  return {
    now: () => now,
    setNow: (value) => { now = value; },
    setTimer(callback, ms) {
      const id = nextId++;
      const handle = {
        id,
        due: now + ms,
        delay: ms,
        callback,
        unref() { unrefCalls.count += 1; },
      };
      timers.set(id, handle);
      return handle;
    },
    clearTimer(handle) {
      if (handle && typeof handle === "object" && typeof handle.id === "number") timers.delete(handle.id);
    },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = [...timers.values()].filter((timer) => timer.due <= now).sort((a, b) => a.due - b.due || a.id - b.id);
        if (due.length === 0) break;
        const timer = due[0];
        timers.delete(timer.id);
        timer.callback();
      }
    },
    pending: () => [...timers.values()].sort((a, b) => a.due - b.due || a.id - b.id),
    size: () => timers.size,
    unrefCalls,
  };
}

const poisonContextPaseo = new Proxy({}, {
  get() { throw new Error("hook-scoped context.paseo must never be captured or touched"); },
});

function createHookBus() {
  const hooks = [];
  return {
    hooks,
    addHook(name, handler) {
      const entry = { name, handler };
      hooks.push(entry);
      return () => {
        const index = hooks.indexOf(entry);
        if (index !== -1) hooks.splice(index, 1);
      };
    },
    handlers(name) {
      return hooks.filter((hook) => hook.name === name).map((hook) => hook.handler);
    },
    async fire(name, payload) {
      let last;
      for (const handler of hooks.filter((hook) => hook.name === name).map((hook) => hook.handler)) {
        last = await handler(payload, { paseo: poisonContextPaseo });
      }
      return last;
    },
  };
}

const MANAGED_KEY = "cross-host-orchestrator";

function managedMarker(overrides = {}) {
  return {
    managed: true,
    version: 1,
    reclaimPolicy: "when-empty",
    source: "hook-local",
    createdAt: "2026-12-30T00:00:00.000Z",
    ...overrides,
  };
}

function metadataWith(inner, extras = {}) {
  return { ...extras, [MANAGED_KEY]: inner };
}

function workspaceSnapshot(id, metadata, overrides = {}) {
  return {
    id,
    projectId: null,
    name: "杂项",
    title: null,
    status: "done",
    archivingAt: null,
    metadata,
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
    ...overrides,
  };
}

function createReclaimHarness(overrides = {}) {
  const mod = need(reclaimMod, "server/managed-workspace-reclaim.ts");
  const clock = overrides.clock ?? createFakeClock(overrides.start ?? 1_700_000_000_000);
  const bus = createHookBus();
  const state = {
    agentRefreshCalls: [],
    listCalls: [],
    workspaceRefreshCalls: [],
    archiveCalls: [],
    workspaceListCalls: [],
    stdout: [],
    stderr: [],
  };
  const paseo = {
    get hosts() {
      throw new Error("managed workspace reclaim must never touch hosts or remote clients");
    },
    agents: {
      ref(id) {
        return {
          async refresh() {
            state.agentRefreshCalls.push(id);
            if (overrides.agentRefreshImpl) return await overrides.agentRefreshImpl(id, state);
            return (overrides.agentsById ?? {})[id] ?? null;
          },
        };
      },
      async list(options) {
        state.listCalls.push(clone(options));
        if (overrides.listImpl) return await overrides.listImpl(options, state);
        return { requestId: "r", entries: [], pageInfo: { hasMore: false, nextCursor: null } };
      },
    },
    workspaces: {
      ref(id) {
        return {
          async refresh() {
            state.workspaceRefreshCalls.push(id);
            if (overrides.refreshWorkspaceImpl) return await overrides.refreshWorkspaceImpl(id, state);
            const workspace = overrides.workspace;
            return typeof workspace === "function" ? workspace(id, state) : workspace;
          },
        };
      },
      async archive(id, options) {
        state.archiveCalls.push({ id, options: clone(options) });
        if (overrides.archiveImpl) return await overrides.archiveImpl(id, options, state);
        return { requestId: "r", workspaceId: id, archivedAt: "2026-12-31T00:00:00.000Z", error: null };
      },
      async list(options) {
        state.workspaceListCalls.push(clone(options));
        if (overrides.workspacesListImpl) return await overrides.workspacesListImpl(options, state);
        return { requestId: "r", entries: [], pageInfo: { hasMore: false, nextCursor: null } };
      },
    },
  };
  const service = mod.createManagedWorkspaceReclaim({
    paseo,
    addHook: bus.addHook,
    now: overrides.now ?? clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: (line) => { state.stdout.push(line); },
    logError: (line) => { state.stderr.push(line); },
    ...(overrides.options ?? {}),
  });
  return { clock, bus, state, service, paseo };
}

function makeTaggerRemoteApi(state, { serverId = "srv-remote", setMetadataImpl, disposeImpl } = {}) {
  let disposeCount = 0;
  const api = {
    workspaces: {
      ref(workspaceId) {
        return {
          async setMetadata(patch) {
            const entry = { serverId, workspaceId, patch: clone(patch) };
            state.setMetadataCalls.push(entry);
            if (setMetadataImpl) return await setMetadataImpl(workspaceId, patch, state, entry);
          },
        };
      },
    },
    async dispose() {
      disposeCount += 1;
      state.disposeCalls.push({ serverId, count: disposeCount });
      if (disposeImpl) return await disposeImpl(disposeCount, state);
    },
  };
  return { api, getDisposeCount: () => disposeCount };
}

function createTaggerHarness(overrides = {}) {
  const mod = need(taggerMod, "server/managed-workspace-tagger.ts");
  const bus = createHookBus();
  const state = {
    hostsListCalls: 0,
    hostsClientCalls: [],
    setMetadataCalls: [],
    disposeCalls: [],
    timelineRefetchCalls: [],
    timelinePagesCalls: [],
    stdout: [],
    stderr: [],
    delayCalls: [],
    instances: [],
  };
  let role = overrides.role ?? "controller";
  const defaultNow = Date.parse("2026-12-31T12:00:00.000Z");
  const directory = overrides.directory ?? {
    self: { serverId: "srv-controller", label: "controller" },
    hosts: [{ registrationId: "reg-1", serverId: "srv-remote", label: "remote", enabled: true, status: "online" }],
  };
  const paseo = {
    hosts: {
      async list() {
        state.hostsListCalls += 1;
        if (overrides.hostsListImpl) return await overrides.hostsListImpl(state);
        return typeof directory === "function" ? directory(state) : directory;
      },
      async client(serverId) {
        state.hostsClientCalls.push(serverId);
        if (overrides.clientImpl) return await overrides.clientImpl(serverId, state);
        throw new Error(`no route to ${serverId}`);
      },
    },
    agents: {
      ref(agentId) {
        return {
          timeline: {
            async refetch(options) {
              state.timelineRefetchCalls.push({ agentId, options: clone(options) });
              if (overrides.timelineRefetchImpl) return await overrides.timelineRefetchImpl(agentId, options, state);
              return { entries: [] };
            },
            ...(overrides.timelinePagesImpl ? {
              pages(options) {
                state.timelinePagesCalls.push({ agentId, options: clone(options) });
                return overrides.timelinePagesImpl(agentId, options, state);
              },
            } : {}),
          },
        };
      },
    },
  };
  const service = mod.createManagedWorkspaceTagger({
    paseo,
    addHook: bus.addHook,
    getRole: () => role,
    now: overrides.now ?? (() => defaultNow),
    log: (line) => { state.stdout.push(line); },
    logError: (line) => { state.stderr.push(line); },
    delay: overrides.delay ?? (async (ms) => { state.delayCalls.push(ms); }),
    ...(overrides.timeoutMs !== undefined ? { timeoutMs: overrides.timeoutMs } : {}),
    ...(overrides.retryDelayMs !== undefined ? { retryDelayMs: overrides.retryDelayMs } : {}),
    ...(overrides.maxProcessedCallIds !== undefined ? { maxProcessedCallIds: overrides.maxProcessedCallIds } : {}),
    ...(overrides.disposeTimeoutMs !== undefined ? { disposeTimeoutMs: overrides.disposeTimeoutMs } : {}),
    ...(overrides.options ?? {}),
  });
  return {
    bus,
    state,
    service,
    setRole: (next) => { role = next; },
  };
}

function createWorkspaceItem({
  callId = "call-1",
  serverId,
  workspaceId = "wks_abcdef0123456789",
  metadata,
  input,
  output,
  name = "mcp__paseo__create_workspace",
  mcp = { server: "paseo", tool: "create_workspace" },
  status = "completed",
  type = "tool_call",
} = {}) {
  const args = {};
  if (serverId !== undefined) args.serverId = serverId;
  if (metadata !== undefined) args.metadata = metadata;
  return {
    type,
    callId,
    name,
    status,
    error: null,
    ...(mcp ? { mcp } : {}),
    detail: {
      type: "unknown",
      input: input ?? args,
      output: output ?? { workspaceId },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Shared contract
// ---------------------------------------------------------------------------------------------

test("R252-01 metadata contract: accepts only plain managed when-empty markers and detects opt-out", () => {
  const m = need(contract, "shared/managed-workspace.ts");
  assert.equal(m.MANAGED_WORKSPACE_METADATA_KEY, "cross-host-orchestrator");
  const valid = metadataWith({ managed: true });
  assert.equal(m.isManagedWorkspaceMetadata(valid), true);
  assert.equal(m.isManagedWorkspaceMetadata(metadataWith({ managed: true, reclaimPolicy: "when-empty" })), true);
  assert.equal(m.isManagedWorkspaceMetadata(metadataWith({ managed: true, version: 99, extra: "ignored" })), true);
  assert.equal(m.isManagedWorkspaceMetadata(metadataWith({ managed: true, reclaimPolicy: "keep" })), false);
  assert.equal(m.isManagedWorkspaceMetadata(metadataWith({ managed: true, reclaimPolicy: "other" })), false);
  assert.equal(m.isManagedWorkspaceMetadata(metadataWith({ managed: true, reclaimPolicy: null })), false);
  assert.equal(m.isManagedWorkspaceMetadata(metadataWith({ managed: false })), false);
  assert.equal(m.isManagedWorkspaceMetadata(metadataWith({ managed: "true" })), false);
  assert.equal(m.isManagedWorkspaceMetadata(metadataWith({ managed: 1 })), false);
  assert.equal(m.isManagedWorkspaceMetadata({}), false);
  assert.equal(m.isManagedWorkspaceMetadata(metadataWith([true])), false);
  assert.equal(m.isManagedWorkspaceMetadata(metadataWith(null)), false);
  assert.equal(m.isManagedWorkspaceMetadata(metadataWith("managed")), false);
  assert.equal(m.isManagedWorkspaceMetadata(null), false);
  assert.equal(m.isManagedWorkspaceMetadata(undefined), false);
  assert.equal(m.isManagedWorkspaceMetadata([]), false);
  assert.equal(m.isManagedWorkspaceMetadata("cross-host-orchestrator"), false);
  assert.equal(m.isManagedWorkspaceMetadata({ [MANAGED_KEY]: { managed: true }, other: { managed: true } }), true);

  assert.equal(m.isManagedWorkspaceOptOut(metadataWith({ managed: false })), true);
  assert.equal(m.isManagedWorkspaceOptOut(metadataWith({ managed: false, reclaimPolicy: "when-empty" })), true);
  assert.equal(m.isManagedWorkspaceOptOut(metadataWith({ managed: true, reclaimPolicy: "keep" })), true);
  assert.equal(m.isManagedWorkspaceOptOut(metadataWith({ reclaimPolicy: "keep" })), true);
  assert.equal(m.isManagedWorkspaceOptOut(valid), false);
  assert.equal(m.isManagedWorkspaceOptOut({}), false);
  assert.equal(m.isManagedWorkspaceOptOut(null), false);
  assert.equal(m.isManagedWorkspaceOptOut(undefined), false);
  assert.equal(m.isManagedWorkspaceOptOut([]), false);
  assert.equal(m.isManagedWorkspaceOptOut(metadataWith([false])), false);
  assert.equal(m.isManagedWorkspaceOptOut(metadataWith("keep")), false);
});

test("R252-02 buildManagedWorkspaceMetadata normalizes JSON-safe fields and skips blank strings", () => {
  const m = need(contract, "shared/managed-workspace.ts");
  const built = m.buildManagedWorkspaceMetadata({
    source: "hook-local",
    createdByAgentId: "  agent-1  ",
    createdByServerId: "   ",
    createdAt: "",
    extra: "never-copied",
  });
  assert.deepEqual(built, {
    managed: true,
    version: 1,
    reclaimPolicy: "when-empty",
    source: "hook-local",
    createdByAgentId: "agent-1",
  });
  assert.equal(JSON.parse(JSON.stringify(built)).managed, true);
  const full = m.buildManagedWorkspaceMetadata({
    source: "controller-timeline",
    createdByAgentId: "ctrl-1",
    createdByServerId: "srv-controller",
    createdAt: "2026-12-31T12:00:00.000Z",
  });
  assert.deepEqual(full, {
    managed: true,
    version: 1,
    reclaimPolicy: "when-empty",
    source: "controller-timeline",
    createdByAgentId: "ctrl-1",
    createdByServerId: "srv-controller",
    createdAt: "2026-12-31T12:00:00.000Z",
  });
  assert.equal(m.buildManagedWorkspaceMetadata({ source: "explicit-metadata" }).source, "explicit-metadata");
  assert.equal(m.buildManagedWorkspaceMetadata({ source: "unknown" }).source, "explicit-metadata");
  assert.deepEqual(Object.keys(built).sort(), ["createdByAgentId", "managed", "reclaimPolicy", "source", "version"]);
});

test("R252-03 extractCreateWorkspaceCall parses standard MCP completed calls", () => {
  const m = need(contract, "shared/managed-workspace.ts");
  const item = {
    type: "tool_call",
    callId: "call-77",
    name: "mcp__paseo__create_workspace",
    status: "completed",
    error: null,
    mcp: { server: "paseo", tool: "create_workspace" },
    detail: {
      type: "unknown",
      input: { serverId: "  srv-remote  ", metadata: { "cross-host-orchestrator": { managed: true } } },
      output: { workspaceId: "wks_abcdef0123456789" },
    },
  };
  const parsed = m.extractCreateWorkspaceCall(item);
  assert.deepEqual(parsed, {
    callId: "call-77",
    serverId: "srv-remote",
    explicitMetadata: { "cross-host-orchestrator": { managed: true } },
    workspaceId: "wks_abcdef0123456789",
  });
  assert.deepEqual(m.extractCreateWorkspaceCall(item), parsed);
  const noServer = createWorkspaceItem({ callId: "call-78", input: {}, output: { workspaceId: "wks_1234567890abcdef" } });
  assert.equal(m.extractCreateWorkspaceCall(noServer).serverId, null);
  const blankServer = createWorkspaceItem({ callId: "call-79", input: { serverId: "   " } });
  assert.equal(m.extractCreateWorkspaceCall(blankServer).serverId, null);
  const nonStringServer = createWorkspaceItem({ callId: "call-80", input: { serverId: 12 } });
  assert.equal(m.extractCreateWorkspaceCall(nonStringServer).serverId, null);
});

test("R252-04 extractCreateWorkspaceCall matches allowed direct tool names/case and rejects unrelated or non-completed items", () => {
  const m = need(contract, "shared/managed-workspace.ts");
  const allowedNames = [
    "create_workspace",
    "CREATE_WORKSPACE",
    "paseo__create_workspace",
    "mcp__paseo__create_workspace",
    "paseo:create_workspace",
    "paseo.create_workspace",
    "MCP__PASEO__CREATE_WORKSPACE",
  ];
  for (const name of allowedNames) {
    const item = createWorkspaceItem({ callId: `call-${name}`, name, mcp: null, serverId: "srv-remote" });
    const parsed = m.extractCreateWorkspaceCall(item);
    assert.ok(parsed, `expected direct tool name ${name} to be accepted`);
    assert.equal(parsed.callId, `call-${name}`);
  }
  const rejectedNames = [
    "paseo__create_workspace_backup",
    "create_workspace_extra",
    "other__create_workspace",
    "paseo__create_workspace2",
    "my_create_workspace",
    "create_workspace ",
    " call_mcp_tool",
    "mcp__other__create_workspace",
  ];
  for (const name of rejectedNames) {
    const item = createWorkspaceItem({ callId: `bad-${name}`, name, mcp: null, serverId: "srv-remote" });
    assert.equal(m.extractCreateWorkspaceCall(item), null, `unexpected match for name ${JSON.stringify(name)}`);
  }
  const mcpOther = createWorkspaceItem({ callId: "c1", mcp: { server: "other", tool: "create_workspace" } });
  assert.equal(m.extractCreateWorkspaceCall(mcpOther), null);
  const mcpPaseoAlias = createWorkspaceItem({ callId: "c2", name: "provider_alias", mcp: { server: "paseo", tool: "create_workspace" } });
  assert.equal(m.extractCreateWorkspaceCall(mcpPaseoAlias).callId, "c2", "Paseo MCP identity wins even when the display name is provider-specific");
  const mcpPaseoWrongTool = createWorkspaceItem({ callId: "c3", mcp: { server: "paseo", tool: "archive_workspace" } });
  assert.equal(m.extractCreateWorkspaceCall(mcpPaseoWrongTool), null, "explicit Paseo MCP identity with another tool must not fall back to the bare name");
  for (const status of ["running", "failed", "canceled", "completed-ish"]) {
    const item = createWorkspaceItem({ callId: `status-${status}`, status });
    assert.equal(m.extractCreateWorkspaceCall(item), null, `status ${status} must not be treated as completed`);
  }
  assert.equal(m.extractCreateWorkspaceCall({ ...createWorkspaceItem(), type: "assistant_message" }), null);
  for (const value of [null, undefined, [], "tool_call", 42, {}]) {
    assert.equal(m.extractCreateWorkspaceCall(value), null);
  }
  assert.equal(m.extractCreateWorkspaceCall({ ...createWorkspaceItem(), callId: "  " }), null);
});

test("R252-05 extractCreateWorkspaceCall unwraps call_mcp_tool paseo/create_workspace arguments", () => {
  const m = need(contract, "shared/managed-workspace.ts");
  const wrapper = {
    type: "tool_call",
    callId: "call-wrapper",
    name: "call_mcp_tool",
    status: "completed",
    error: null,
    detail: {
      type: "unknown",
      input: {
        ServerName: "paseo",
        ToolName: "create_workspace",
        Arguments: { serverId: " srv-r ", metadata: { custom: "x" } },
      },
      output: { content: [{ type: "text", text: JSON.stringify({ workspaceId: "wks_0011223344556677" }) }] },
    },
  };
  assert.deepEqual(m.extractCreateWorkspaceCall(wrapper), {
    callId: "call-wrapper",
    serverId: "srv-r",
    explicitMetadata: { custom: "x" },
    workspaceId: "wks_0011223344556677",
  });
  const wrongServer = { ...wrapper, detail: { ...wrapper.detail, input: { ...wrapper.detail.input, ServerName: "other" } } };
  assert.equal(m.extractCreateWorkspaceCall(wrongServer), null);
  const wrongTool = { ...wrapper, detail: { ...wrapper.detail, input: { ...wrapper.detail.input, ToolName: "archive_workspace" } } };
  assert.equal(m.extractCreateWorkspaceCall(wrongTool), null);
  const stringArgs = {
    ...wrapper,
    detail: { ...wrapper.detail, input: { ServerName: "paseo", ToolName: "create_workspace", Arguments: JSON.stringify({ serverId: "srv-r2", metadata: { a: 1 } }) } },
  };
  assert.equal(m.extractCreateWorkspaceCall(stringArgs).serverId, "srv-r2");
  assert.deepEqual(m.extractCreateWorkspaceCall(stringArgs).explicitMetadata, { a: 1 });
  const noArgs = { ...wrapper, detail: { ...wrapper.detail, input: { ServerName: "paseo", ToolName: "create_workspace" } } };
  assert.equal(m.extractCreateWorkspaceCall(noArgs).serverId, null);
});

test("R252-06 extractCreateWorkspaceCall accepts object, structuredContent, JSON string and content text outputs and rejects invalid workspace ids", () => {
  const m = need(contract, "shared/managed-workspace.ts");
  const workspaceId = "wks_0123456789abcdef";
  const outputForms = [
    { workspaceId },
    { structuredContent: { workspaceId } },
    { structuredContent: JSON.stringify({ workspaceId }) },
    JSON.stringify({ workspaceId }),
    JSON.stringify({ structuredContent: { workspaceId } }),
    { content: [{ type: "text", text: JSON.stringify({ workspaceId }) }] },
    { content: [{ type: "text", text: JSON.stringify({ structuredContent: { workspaceId } }) }] },
    { content: [{ type: "text", text: "not-json" }, { type: "text", text: JSON.stringify({ workspaceId }) }] },
  ];
  for (const output of outputForms) {
    const parsed = m.extractCreateWorkspaceCall(createWorkspaceItem({ output }));
    assert.ok(parsed, `output form ${JSON.stringify(output)} must extract`);
    assert.equal(parsed.workspaceId, workspaceId);
  }
  const acceptedIds = ["wks_0123456789abcdef", "wks_abc", "wks_Remote_1", "wks_A".repeat(1)];
  for (const id of acceptedIds) {
    assert.equal(m.extractCreateWorkspaceCall(createWorkspaceItem({ output: { workspaceId: id } })).workspaceId, id, `id ${id} should be accepted`);
  }
  const badIds = [
    "",
    "   ",
    "wks_",
    "ws_0123456789abcdef",
    "wks_ has space",
    " wks_0123456789abcdef",
    "wks_0123456789abcdef ",
    "wks_0123\n456789abcdef",
    "wks_\u200B0123456789abcdef",
    123,
    null,
    undefined,
    { id: "wks_0123456789abcdef" },
    ["wks_0123456789abcdef"],
  ];
  for (const id of badIds) {
    assert.equal(m.extractCreateWorkspaceCall(createWorkspaceItem({ output: { workspaceId: id } })), null, `id ${JSON.stringify(id)} must be rejected`);
  }
  for (const output of [null, undefined, [], "plain text", 42, { workspaceId: { nested: true } }, { content: [{ text: "not json" }] }, { structuredContent: null }]) {
    const item = createWorkspaceItem();
    item.detail.output = output;
    assert.equal(m.extractCreateWorkspaceCall(item), null, `output ${JSON.stringify(output)} must be rejected`);
  }
});

function makeGuardApi(listImpl) {
  const calls = [];
  return {
    calls,
    api: {
      agents: {
        async list(options) {
          calls.push(clone(options));
          return await listImpl(options, calls.length);
        },
      },
    },
  };
}

test("R252-07 listActiveAgentsFailClosed pins immutable sort, raw cursor pass-through and agent id dedupe", async () => {
  const g = need(guard, "server/workspace-active-agents.ts");
  const { QueryDeadline } = targetMod;
  const { api, calls } = makeGuardApi(async (options) => {
    const cursor = options.page.cursor;
    if (cursor === undefined) {
      return {
        requestId: "r1",
        entries: [
          { agent: { id: "a-1", title: "First", status: "idle" } },
          { agent: { id: "a-1", title: "Duplicate", status: "idle" } },
        ],
        pageInfo: { hasMore: true, nextCursor: "  c1\t" },
      };
    }
    assert.equal(cursor, "  c1\t", "valid raw cursor must be passed through untrimmed");
    return {
      requestId: "r2",
      entries: [
        { agent: { id: "a-1", title: "Duplicate across pages", status: "idle" } },
        { agent: { id: "a-2", title: "", status: "running" } },
      ],
      pageInfo: { hasMore: false, nextCursor: "ignored-tail" },
    };
  });
  const deadline = new QueryDeadline(1000);
  try {
    const result = await g.listActiveAgentsFailClosed(api, "wks_0123456789abcdef", deadline, 1000, "managed-workspace-reclaim");
    assert.equal(result.ok, true);
    assert.deepEqual(result.agents, [
      { id: "a-1", title: "First", status: "idle" },
      { id: "a-2", title: "a-2", status: "running" },
    ]);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], {
      filter: { workspaceId: "wks_0123456789abcdef", includeArchived: false, includeBackground: true },
      sort: [{ key: "created_at", direction: "asc" }],
      page: { limit: 200 },
    });
    assert.deepEqual(calls[1], {
      filter: { workspaceId: "wks_0123456789abcdef", includeArchived: false, includeBackground: true },
      sort: [{ key: "created_at", direction: "asc" }],
      page: { limit: 200, cursor: "  c1\t" },
    });
  } finally {
    deadline.dispose();
  }
});

test("R252-08 listActiveAgentsFailClosed rejects malformed results, pageInfo, hasMore and blank or repeated cursors", async () => {
  const g = need(guard, "server/workspace-active-agents.ts");
  const { QueryDeadline } = targetMod;
  const anomalies = [
    ["result null", async () => null],
    ["result array", async () => []],
    ["result string", async () => "ok"],
    ["entries missing", async () => ({ pageInfo: { hasMore: false } })],
    ["entries object", async () => ({ entries: {}, pageInfo: { hasMore: false } })],
    ["entries null", async () => ({ entries: null, pageInfo: { hasMore: false } })],
    ["entry null", async () => ({ entries: [null], pageInfo: { hasMore: false } })],
    ["entry without agent id", async () => ({ entries: [{ agent: { status: "idle" } }], pageInfo: { hasMore: false } })],
    ["entry blank agent id", async () => ({ entries: [{ agent: { id: "  ", status: "idle" } }], pageInfo: { hasMore: false } })],
    ["pageInfo missing", async () => ({ entries: [] })],
    ["pageInfo null", async () => ({ entries: [], pageInfo: null })],
    ["pageInfo array", async () => ({ entries: [], pageInfo: [] })],
    ["pageInfo string", async () => ({ entries: [], pageInfo: "done" })],
    ["hasMore missing", async () => ({ entries: [], pageInfo: { nextCursor: null } })],
    ["hasMore string", async () => ({ entries: [], pageInfo: { hasMore: "false", nextCursor: null } })],
    ["hasMore number", async () => ({ entries: [], pageInfo: { hasMore: 0, nextCursor: null } })],
    ["hasMore null", async () => ({ entries: [], pageInfo: { hasMore: null, nextCursor: null } })],
    ["nextCursor missing", async () => ({ entries: [], pageInfo: { hasMore: true } })],
    ["nextCursor null", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: null } })],
    ["nextCursor number", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: 7 } })],
    ["nextCursor empty", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "" } })],
    ["nextCursor ascii spaces", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: " \t\n " } })],
    ["nextCursor NEL U+0085", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "\u0085" } })],
    ["nextCursor zero width space U+200B", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "\u200B" } })],
    ["nextCursor Mongolian vowel separator U+180E", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "\u180E" } })],
    ["nextCursor NBSP", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "\u00A0\u3000" } })],
    ["nextCursor bidi format char", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "\u200E\u202E" } })],
  ];
  for (const [label, listImpl] of anomalies) {
    const { api, calls } = makeGuardApi(listImpl);
    const deadline = new QueryDeadline(1000);
    try {
      const result = await g.listActiveAgentsFailClosed(api, "wks_0123456789abcdef", deadline, 1000, "managed-workspace-reclaim");
      assert.equal(result.ok, false, `${label} must fail closed`);
      assert.equal(result.result.isError, true, `${label} must report isError`);
      assert.match(result.result.text, /fail-closed/, `${label} must explain fail-closed`);
      assert.equal(calls.length, 1, `${label} must stop after the malformed page`);
    } finally {
      deadline.dispose();
    }
  }
  const repeated = makeGuardApi(async (options) => {
    if (options.page.cursor === undefined) return { entries: [], pageInfo: { hasMore: true, nextCursor: "loop" } };
    return { entries: [], pageInfo: { hasMore: true, nextCursor: "loop" } };
  });
  const deadline = new QueryDeadline(1000);
  try {
    const result = await g.listActiveAgentsFailClosed(repeated.api, "wks_0123456789abcdef", deadline, 1000, "managed-workspace-reclaim");
    assert.equal(result.ok, false);
    assert.match(result.result.text, /重复/);
    assert.match(result.result.text, /游标/);
    assert.equal(repeated.calls.length, 2);
  } finally {
    deadline.dispose();
  }
});

test("R252-09 listActiveAgentsFailClosed times out and propagates listing errors as fail-closed", async () => {
  const g = need(guard, "server/workspace-active-agents.ts");
  const { QueryDeadline } = targetMod;
  const hangApi = makeGuardApi(async () => new Promise(() => {}));
  const hangDeadline = new QueryDeadline(25);
  try {
    const started = Date.now();
    const result = await g.listActiveAgentsFailClosed(hangApi.api, "wks_0123456789abcdef", hangDeadline, 25, "managed-workspace-reclaim");
    assert.equal(result.ok, false);
    assert.match(result.result.text, /25 毫秒/);
    assert.match(result.result.text, /fail-closed/);
    assert.ok(Date.now() - started < 1000, "listing timeout must be bounded");
  } finally {
    hangDeadline.dispose();
  }
  const errorApi = makeGuardApi(async () => { throw new Error("listing failed at C:\\Users\\alice\\private token=supersecret"); });
  const errorDeadline = new QueryDeadline(1000);
  try {
    const result = await g.listActiveAgentsFailClosed(errorApi.api, "wks_0123456789abcdef", errorDeadline, 1000, "managed-workspace-reclaim");
    assert.equal(result.ok, false);
    assert.equal(result.result.text.includes("alice"), false, "listing error text must be sanitized");
    assert.equal(result.result.text.includes("supersecret"), false, "listing error credentials must be redacted");
    assert.match(result.result.text, /fail-closed/);
  } finally {
    errorDeadline.dispose();
  }
});

test("R252-10 remote archive workspace tool fails closed on missing pageInfo or non-boolean hasMore", async () => {
  for (const pageInfo of [undefined, null, [], { hasMore: "false" }, { hasMore: 1 }]) {
    const archiveCalls = [];
    const api = {
      agents: {
        list: async () => ({ requestId: "r", entries: [], ...(pageInfo === undefined ? {} : { pageInfo }) }),
      },
      workspaces: {
        ref: () => ({ refresh: async () => workspaceSnapshot("wks_0123456789abcdef", {}) }),
        archive: async (id, options) => { archiveCalls.push({ id, options }); return { archivedAt: "2026-12-31T00:00:00.000Z", error: null }; },
      },
    };
    const context = {
      agent: { id: "ctrl" },
      signal: new AbortController().signal,
      paseo: {
        hosts: { list: async () => ({ self: { serverId: "srv-local", label: "local" }, hosts: [] }), client: async () => { throw new Error("unused"); } },
        agents: api.agents,
        workspaces: api.workspaces,
        dispose: async () => {},
      },
    };
    const tool = archiveMod.createArchiveRemoteWorkspaceTool({ timeoutMs: 500 });
    const result = await tool.execute({ workspaceId: "wks_0123456789abcdef" }, context);
    assert.equal(result.isError, true, `pageInfo ${JSON.stringify(pageInfo)} must be rejected`);
    assert.match(result.text, /fail-closed/);
    assert.equal(archiveCalls.length, 0, `pageInfo ${JSON.stringify(pageInfo)} must never reach archive`);
  }
});

test("R252-11 reclaim and tagger modules export required default timers and budgets", () => {
  const r = need(reclaimMod, "server/managed-workspace-reclaim.ts");
  const t = need(taggerMod, "server/managed-workspace-tagger.ts");
  assert.equal(r.DEFAULT_ARCHIVE_RECLAIM_DELAY_MS, 30_000);
  assert.equal(r.DEFAULT_ORPHAN_EMPTY_GRACE_MS, 300_000);
  assert.equal(r.DEFAULT_STARTUP_SWEEP_DELAY_MS, 30_000);
  assert.equal(r.DEFAULT_SWEEP_INTERVAL_MS, 300_000);
  assert.equal(r.DEFAULT_RECLAIM_TIMEOUT_MS, 15_000);
  assert.equal(r.DEFAULT_CALLER_VERIFY_TIMEOUT_MS, 500);
  assert.equal(r.RECLAIM_FAILURE_LOG_EVERY, 10);
  assert.equal(t.DEFAULT_TAGGER_TIMEOUT_MS, 10_000);
  assert.equal(t.DEFAULT_TAGGER_RETRY_DELAY_MS, 2_000);
  assert.equal(t.DEFAULT_TAGGER_MAX_PROCESSED_CALL_IDS, 500);
  assert.equal(typeof r.createManagedWorkspaceReclaim, "function");
  assert.equal(typeof t.createManagedWorkspaceTagger, "function");
});

// ---------------------------------------------------------------------------------------------
// Channel A — target host workspace.create.before tagging
// ---------------------------------------------------------------------------------------------

test("R252-20 workspace.create.before tags a confirmed parent-linked worker subagent via fixed service paseo", async () => {
  const fixedNow = 1_700_000_100_000;
  const h = createReclaimHarness({
    start: fixedNow,
    agentsById: { "child-1": { agent: { id: "child-1", parentAgentId: "root-1", labels: {} } } },
  });
  try {
    const request = {
      source: { kind: "managed_directory" },
      title: "child workspace",
      callerAgentId: "child-1",
      metadata: { custom: "keep-me", nested: { count: 2 } },
    };
    const originalMetadata = clone(request.metadata);
    const result = await h.bus.fire("workspace.create.before", { request });
    assert.deepEqual(h.state.agentRefreshCalls, ["child-1"]);
    assert.deepEqual(result.metadata, {
      custom: "keep-me",
      nested: { count: 2 },
      "cross-host-orchestrator": {
        managed: true,
        version: 1,
        reclaimPolicy: "when-empty",
        source: "hook-local",
        createdByAgentId: "child-1",
        createdAt: new Date(fixedNow).toISOString(),
      },
    });
    assert.equal(result.source.kind, "managed_directory");
    assert.equal(result.title, "child workspace");
    assert.deepEqual(request.metadata, originalMetadata, "original request metadata must not be mutated");
  } finally {
    h.service.dispose();
  }
});

test("R252-21 workspace.create.before recognizes parent label and both worker role labels", async () => {
  const fixedNow = 1_700_000_200_000;
  const snapshots = {
    "by-parent-label": { agent: { id: "by-parent-label", labels: { "paseo.parent-agent-id": "root-x" } } },
    "by-orchestrator-role": { agent: { id: "by-orchestrator-role", labels: { "orchestrator.role": "worker" } } },
    "by-dsh-role": { agent: { id: "by-dsh-role", labels: { "dsh-orchestrator.role": "worker" } } },
  };
  const h = createReclaimHarness({ start: fixedNow, agentsById: snapshots });
  try {
    for (const callerId of Object.keys(snapshots)) {
      const result = await h.bus.fire("workspace.create.before", { request: { callerAgentId: callerId, source: { kind: "directory", path: "/e/work" } } });
      assert.ok(result && typeof result === "object", `${callerId} must be tagged`);
      const marker = result.metadata["cross-host-orchestrator"];
      assert.equal(marker.managed, true, callerId);
      assert.equal(marker.source, "hook-local", callerId);
      assert.equal(marker.createdByAgentId, callerId, callerId);
      assert.equal(marker.createdAt, new Date(fixedNow).toISOString(), callerId);
      assert.equal(result.source.path, "/e/work", "unrelated request fields must survive");
      assert.equal(result.callerAgentId, callerId);
    }
    assert.deepEqual(h.state.agentRefreshCalls, ["by-parent-label", "by-orchestrator-role", "by-dsh-role"]);
  } finally {
    h.service.dispose();
  }
});

test("R252-22 workspace.create.before never tags human missing caller or ordinary root sessions including refresh failure or timeout", async () => {
  const start = 1_700_000_300_000;
  const h = createReclaimHarness({
    start,
    agentsById: {
      "root-no-marker": { agent: { id: "root-no-marker", parentAgentId: null, labels: { role: "controller" } } },
      "root-empty-parent": { agent: { id: "root-empty-parent", parentAgentId: "   ", labels: { "paseo.parent-agent-id": "  ", "orchestrator.role": "controller" } } },
      "worker-other": { agent: { id: "worker-other", labels: { "orchestrator.role": "Worker", "dsh-orchestrator.role": "worker-ish" } } },
    },
    options: { callerVerifyTimeoutMs: 25 },
  });
  try {
    const cases = [
      { request: { source: { kind: "managed_directory" }, metadata: { keep: true } }, expectRefCalls: [] },
      { request: { callerAgentId: "   ", source: { kind: "managed_directory" }, metadata: { keep: true } }, expectRefCalls: [] },
      { request: { callerAgentId: "root-no-marker", source: { kind: "managed_directory" }, metadata: { keep: true } }, expectRefCalls: ["root-no-marker"] },
      { request: { callerAgentId: "root-empty-parent", source: { kind: "managed_directory" }, metadata: { keep: true } }, expectRefCalls: ["root-empty-parent"] },
      { request: { callerAgentId: "worker-other", source: { kind: "managed_directory" }, metadata: { keep: true } }, expectRefCalls: ["worker-other"] },
      { request: { callerAgentId: "missing-agent", source: { kind: "managed_directory" }, metadata: { keep: true } }, expectRefCalls: ["missing-agent"] },
    ];
    const beforeCalls = h.state.agentRefreshCalls.length;
    for (const entry of cases) {
      const result = await h.bus.fire("workspace.create.before", { request: entry.request });
      assert.equal(result, undefined, `must not modify request for ${JSON.stringify(entry.request)}`);
      assert.equal(entry.request.metadata["cross-host-orchestrator"], undefined);
    }
    assert.deepEqual(h.state.agentRefreshCalls.slice(beforeCalls), ["root-no-marker", "root-empty-parent", "worker-other", "missing-agent"]);
  } finally {
    h.service.dispose();
  }
  const failing = createReclaimHarness({
    start,
    options: { callerVerifyTimeoutMs: 25 },
    agentRefreshImpl: async (id) => {
      if (id === "throw-sync") throw new Error("refresh failed at C:\\Users\\alice\\private token=supersecret");
      if (id === "reject-async") return Promise.reject(new Error("refresh rejected"));
      return new Promise(() => {});
    },
  });
  try {
    for (const caller of ["throw-sync", "reject-async", "hang-forever"]) {
      const started = Date.now();
      const result = await failing.bus.fire("workspace.create.before", { request: { callerAgentId: caller, source: { kind: "managed_directory" }, metadata: { keep: true } } });
      assert.equal(result, undefined, `${caller} must not block or tag`);
      assert.ok(Date.now() - started < 500, `${caller} refresh must be bounded by the 500ms-class budget`);
    }
    assert.deepEqual(failing.state.agentRefreshCalls, ["throw-sync", "reject-async", "hang-forever"]);
    assert.equal(failing.state.stderr.length, 0, "caller verification failures stay silent");
    const malformedMetadata = await failing.bus.fire("workspace.create.before", { request: { callerAgentId: "hang-forever", metadata: ["not", "an", "object"] } });
    assert.equal(malformedMetadata, undefined, "malformed metadata must be passed through untouched");
  } finally {
    failing.service.dispose();
  }
});

test("R252-23 workspace.create.before normalizes explicit managed metadata without caller refresh and preserves other metadata keys", async () => {
  const fixedNow = 1_700_000_400_000;
  const h = createReclaimHarness({ start: fixedNow, agentsById: { root: { agent: { id: "root", labels: {} } } } });
  try {
    const minimal = await h.bus.fire("workspace.create.before", {
      request: {
        source: { kind: "managed_directory" },
        metadata: { other: { keep: 1 }, "cross-host-orchestrator": { managed: true, customIgnored: "drop" } },
      },
    });
    assert.deepEqual(minimal.metadata, {
      other: { keep: 1 },
      "cross-host-orchestrator": {
        managed: true,
        version: 1,
        reclaimPolicy: "when-empty",
        source: "explicit-metadata",
        createdAt: new Date(fixedNow).toISOString(),
      },
    });
    assert.equal(h.state.agentRefreshCalls.length, 0, "explicit managed fast path never refreshes the caller");
    const withCaller = await h.bus.fire("workspace.create.before", {
      request: {
        source: { kind: "managed_directory" },
        callerAgentId: "root",
        metadata: { keep: "yes", "cross-host-orchestrator": { managed: true, reclaimPolicy: "when-empty" } },
      },
    });
    assert.equal(h.state.agentRefreshCalls.length, 0);
    assert.deepEqual(withCaller.metadata, {
      keep: "yes",
      "cross-host-orchestrator": {
        managed: true,
        version: 1,
        reclaimPolicy: "when-empty",
        source: "explicit-metadata",
        createdByAgentId: "root",
        createdAt: new Date(fixedNow).toISOString(),
      },
    });
    const alreadyNormalized = await h.bus.fire("workspace.create.before", {
      request: {
        source: { kind: "managed_directory" },
        metadata: {
          "cross-host-orchestrator": {
            managed: true,
            version: 1,
            reclaimPolicy: "when-empty",
            source: "controller-timeline",
            createdByAgentId: "ctrl-1",
            createdByServerId: "srv-controller",
            createdAt: "2026-12-01T00:00:00.000Z",
          },
        },
      },
    });
    assert.deepEqual(alreadyNormalized.metadata["cross-host-orchestrator"], {
      managed: true,
      version: 1,
      reclaimPolicy: "when-empty",
      source: "controller-timeline",
      createdByAgentId: "ctrl-1",
      createdByServerId: "srv-controller",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
  } finally {
    h.service.dispose();
  }
});

test("R252-24 workspace.create.before respects managed false and reclaimPolicy keep opt-outs untouched", async () => {
  const h = createReclaimHarness({
    start: 1_700_000_500_000,
    agentsById: { worker: { agent: { id: "worker", parentAgentId: "root", labels: {} } } },
  });
  try {
    const optOuts = [
      { managed: false },
      { managed: false, reclaimPolicy: "when-empty" },
      { managed: true, reclaimPolicy: "keep" },
      { reclaimPolicy: "keep" },
    ];
    for (const inner of optOuts) {
      const request = { callerAgentId: "worker", source: { kind: "managed_directory" }, metadata: { keepOther: "x", "cross-host-orchestrator": clone(inner) } };
      const original = clone(request);
      const result = await h.bus.fire("workspace.create.before", { request });
      assert.equal(result, undefined, `opt-out ${JSON.stringify(inner)} must pass through untouched`);
      assert.deepEqual(request, original);
    }
    assert.equal(h.state.agentRefreshCalls.length, 0, "opt-out is decided before any caller refresh");
  } finally {
    h.service.dispose();
  }
});

// ---------------------------------------------------------------------------------------------
// Channel B — controller cross-host tagger
// ---------------------------------------------------------------------------------------------

test("R252-30 tagger realtime callback tags cross-host workspace missing metadata with controller-timeline marker and disposes once", async () => {
  const fixedNow = Date.parse("2026-12-31T12:00:00.000Z");
  let instance;
  const h = createTaggerHarness({
    now: () => fixedNow,
    clientImpl: async (serverId, state) => {
      instance = makeTaggerRemoteApi(state, { serverId });
      state.instances.push(instance);
      return instance.api;
    },
  });
  try {
    h.service.trackControllerRoot("ctrl-1");
    const item = createWorkspaceItem({ callId: "call-remote-1", serverId: "srv-remote", workspaceId: "wks_aaaaaaaaaaaaaaaa" });
    await h.service.handleCompletedToolCall("ctrl-1", item);
    assert.deepEqual(h.state.hostsClientCalls, ["srv-remote"]);
    assert.equal(h.state.setMetadataCalls.length, 1);
    assert.deepEqual(h.state.setMetadataCalls[0], {
      serverId: "srv-remote",
      workspaceId: "wks_aaaaaaaaaaaaaaaa",
      patch: {
        "cross-host-orchestrator": {
          managed: true,
          version: 1,
          reclaimPolicy: "when-empty",
          source: "controller-timeline",
          createdByAgentId: "ctrl-1",
          createdByServerId: "srv-controller",
          createdAt: new Date(fixedNow).toISOString(),
        },
      },
    });
    assert.equal(h.state.instances.length, 1);
    assert.equal(h.state.instances[0].getDisposeCount(), 1, "remote client must be disposed exactly once");
    assert.equal(h.state.stderr.length, 0);
    assert.equal(h.state.stdout.length, 0);
    // Same callId again from realtime or fallback must be a no-op.
    await h.service.handleCompletedToolCall("ctrl-1", item);
    h.service.onToolCallCompleted("ctrl-1", item);
    await flushAsync();
    assert.equal(h.state.hostsClientCalls.length, 1);
    assert.equal(h.state.setMetadataCalls.length, 1);
    assert.equal(h.state.instances[0].getDisposeCount(), 1);
  } finally {
    h.service.dispose();
  }
});

test("R252-31 notification-delivery triggers optional onToolCallCompleted only for completed tool_call and isolates callback failures", async () => {
  const makeDeliveryHarness = (onToolCallCompleted) => {
    const hooks = [];
    const timelineListeners = new Set();
    const snapshot = { id: "ctrl-1", provider: "antigravity", status: "idle", labels: {} };
    const handle = {
      id: "ctrl-1",
      status: "idle",
      current: () => snapshot,
      refresh: async () => ({ agent: snapshot }),
      queue: {
        subscribe: () => () => {},
        promote: async () => ({ promoted: true }),
        list: async () => ({ held: false, items: [] }),
      },
      timeline: {
        subscribe: (handler) => {
          timelineListeners.add(handler);
          const unsubscribe = () => timelineListeners.delete(handler);
          unsubscribe.ready = Promise.resolve();
          return unsubscribe;
        },
      },
      subscribe: () => () => {},
    };
    const paseo = { agents: { ref: () => handle } };
    const delivery = deliveryMod.createNotificationDelivery({
      addHook: (name, handler) => {
        const entry = { name, handler };
        hooks.push(entry);
        return () => {
          const index = hooks.indexOf(entry);
          if (index !== -1) hooks.splice(index, 1);
        };
      },
      // Delivery switch is OFF on purpose: the completed-tool hook must not depend on it.
      getSettings: () => ({ notificationDeliveryEnabled: false, notificationForceWaitSeconds: 120 }),
      now: () => 0,
      setTimer: () => 0,
      clearTimer: () => {},
      log: () => {},
      logError: () => {},
      paseo,
      ...(onToolCallCompleted ? { onToolCallCompleted } : {}),
    });
    return {
      delivery,
      hooks,
      paseo,
      timelineCount: () => timelineListeners.size,
      emit: (item) => {
        for (const listener of [...timelineListeners]) {
          listener({ agentId: "ctrl-1", event: { type: "timeline", item } });
        }
      },
      fire: async (name, payload) => {
        for (const entry of hooks.filter((hook) => hook.name === name)) {
          await entry.handler(payload, { paseo, signal: new AbortController().signal });
        }
      },
    };
  };

  const calls = [];
  const h = makeDeliveryHarness((agentId, item) => calls.push({ agentId, item }));
  try {
    h.delivery.trackController("ctrl-1", h.paseo);
    await h.fire("agent.turn.before", { agent: { id: "ctrl-1" }, turnId: "t1" });
    await flushAsync();
    assert.equal(h.timelineCount(), 1, "timeline subscription must be attached independent of delivery switch");
    const completed = createWorkspaceItem({ callId: "call-1", serverId: "srv-remote" });
    h.emit(completed);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].agentId, "ctrl-1");
    assert.equal(calls[0].item, completed);
    h.emit({ ...completed, callId: "call-running", status: "running" });
    h.emit({ ...completed, callId: "call-failed", status: "failed", error: "x" });
    h.emit({ ...completed, callId: "call-canceled", status: "canceled" });
    h.emit({ type: "assistant_message", text: "not a tool" });
    assert.equal(calls.length, 1, "only completed tool_call items are forwarded");
  } finally {
    h.delivery.dispose();
  }

  const throwingCalls = [];
  let shouldThrow = true;
  const h2 = makeDeliveryHarness((agentId, item) => {
    throwingCalls.push({ agentId, item });
    if (shouldThrow) {
      shouldThrow = false;
      throw new Error("tagger callback exploded");
    }
  });
  try {
    h2.delivery.trackController("ctrl-1", h2.paseo);
    await h2.fire("agent.turn.before", { agent: { id: "ctrl-1" }, turnId: "t1" });
    await flushAsync();
    assert.doesNotThrow(() => h2.emit(createWorkspaceItem({ callId: "call-a", serverId: "srv-remote" })));
    assert.doesNotThrow(() => h2.emit(createWorkspaceItem({ callId: "call-b", serverId: "srv-remote" })));
    assert.equal(throwingCalls.length, 2, "a throwing callback must not break later timeline handling");
  } finally {
    h2.delivery.dispose();
  }
});

test("R252-32 tagger works only in controller role and ignores worker role without hosts calls", async () => {
  let instance;
  const h = createTaggerHarness({
    role: "worker",
    clientImpl: async (serverId, state) => {
      instance = makeTaggerRemoteApi(state, { serverId });
      state.instances.push(instance);
      return instance.api;
    },
  });
  try {
    const item = createWorkspaceItem({ callId: "call-role-1", serverId: "srv-remote" });
    await h.service.handleCompletedToolCall("ctrl-1", item);
    await h.bus.fire("agent.turn.after", { agent: { id: "ctrl-1" }, turnId: "t1", outcome: { kind: "completed" } });
    assert.equal(h.state.hostsListCalls, 0);
    assert.equal(h.state.hostsClientCalls.length, 0);
    assert.equal(h.state.setMetadataCalls.length, 0);
    assert.equal(h.state.timelineRefetchCalls.length, 0);
    h.setRole("controller");
    h.service.trackControllerRoot("ctrl-1");
    await h.service.handleCompletedToolCall("ctrl-1", item);
    assert.equal(h.state.hostsClientCalls.length, 1);
    assert.equal(h.state.setMetadataCalls.length, 1);
    assert.equal(instance.getDisposeCount(), 1);
  } finally {
    h.service.dispose();
  }
});

test("R252-33 tagger skips local, self, explicit-managed, opt-out and unregistered calls without remote writes or extra RPCs", async () => {
  const h = createTaggerHarness({
    clientImpl: async (serverId, state) => {
      const instance = makeTaggerRemoteApi(state, { serverId });
      state.instances.push(instance);
      return instance.api;
    },
  });
  try {
    h.service.trackControllerRoot("ctrl-1");
    // No serverId: local creation, handled by target-host hook or not at all. No hosts.list call.
    await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "local-1" }));
    assert.equal(h.state.hostsListCalls, 0);
    // self serverId: skipped after directory read, no remote client.
    await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "self-1", serverId: "srv-controller" }));
    assert.equal(h.state.hostsListCalls, 1);
    assert.equal(h.state.hostsClientCalls.length, 0);
    // Explicit valid managed metadata: no directory read or remote RPC, processed.
    await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({
      callId: "explicit-1",
      serverId: "srv-remote",
      metadata: { "cross-host-orchestrator": { managed: true } },
    }));
    assert.equal(h.state.hostsListCalls, 1);
    assert.equal(h.state.hostsClientCalls.length, 0);
    // Opt-outs: skipped before directory access, processed.
    for (const [index, metadata] of [{ managed: false }, { managed: true, reclaimPolicy: "keep" }].entries()) {
      await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({
        callId: `optout-${index}`,
        serverId: "srv-remote",
        metadata: { "cross-host-orchestrator": metadata },
      }));
    }
    assert.equal(h.state.hostsListCalls, 1);
    assert.equal(h.state.hostsClientCalls.length, 0);
    // Unregistered remote host: deterministic skip, no error log, remembered.
    await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "unregistered-1", serverId: "srv-unknown" }));
    assert.equal(h.state.hostsListCalls, 2);
    assert.equal(h.state.hostsClientCalls.length, 0);
    assert.equal(h.state.stderr.length, 0);
    await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "unregistered-1", serverId: "srv-unknown" }));
    assert.equal(h.state.hostsListCalls, 2, "deterministic skip must be remembered by callId");
    // Duplicate local/explicit/self are remembered too.
    await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "self-1", serverId: "srv-controller" }));
    assert.equal(h.state.hostsListCalls, 2);
    assert.equal(h.state.setMetadataCalls.length, 0);
  } finally {
    h.service.dispose();
  }
});

test("R252-34 tagger fallback agent.turn.after scans strictly matching turn entries for tracked root and dedupes callIds", async () => {
  let timelinePayload = { entries: [] };
  let instance;
  const h = createTaggerHarness({
    timelineRefetchImpl: async () => timelinePayload,
    clientImpl: async (serverId, state) => {
      instance = makeTaggerRemoteApi(state, { serverId });
      state.instances.push(instance);
      return instance.api;
    },
  });
  try {
    h.service.trackControllerRoot("ctrl-root");
    const item1 = createWorkspaceItem({ callId: "call-1", serverId: "srv-remote", workspaceId: "wks_aaaaaaaaaaaaaaaa" });
    const item2 = createWorkspaceItem({ callId: "call-2", serverId: "srv-remote", workspaceId: "wks_bbbbbbbbbbbbbbbb" });
    const oldItem = createWorkspaceItem({ callId: "call-old", serverId: "srv-remote", workspaceId: "wks_cccccccccccccccc" });
    // Realtime delivered call-1 already.
    await h.service.handleCompletedToolCall("ctrl-root", item1);
    assert.equal(h.state.setMetadataCalls.length, 1);
    timelinePayload = {
      entries: [
        { turnId: "t1", item: { type: "user_message", text: "hello" } },
        { turnId: "t1", item: item1 },
        { turnId: "t1", item: item2 },
        { turnId: "t0", item: oldItem },
      ],
    };
    await h.bus.fire("agent.turn.after", { agent: { id: "ctrl-root" }, turnId: "t1", outcome: { kind: "completed" } });
    assert.equal(h.state.timelineRefetchCalls.length, 1);
    assert.deepEqual(h.state.timelineRefetchCalls[0], {
      agentId: "ctrl-root",
      options: { direction: "tail", limit: 1, wholeTurns: true },
    });
    assert.deepEqual(h.state.setMetadataCalls.map((call) => call.workspaceId), ["wks_aaaaaaaaaaaaaaaa", "wks_bbbbbbbbbbbbbbbb"]);
    assert.equal(h.state.setMetadataCalls.filter((call) => call.workspaceId === "wks_aaaaaaaaaaaaaaaa").length, 1, "realtime + fallback callId dedupe");
    // turnId does not match any entry: empty result, never fall back to the last entry or another turn.
    timelinePayload = {
      entries: [
        { turnId: "other", item: item2 },
        { turnId: "tail", item: oldItem },
      ],
    };
    await h.bus.fire("agent.turn.after", { agent: { id: "ctrl-root" }, turnId: "missing-turn", outcome: { kind: "completed" } });
    assert.deepEqual(h.state.setMetadataCalls.map((call) => call.workspaceId), ["wks_aaaaaaaaaaaaaaaa", "wks_bbbbbbbbbbbbbbbb"], "unmatched turn must not scan trailing entries of another turn");
    // turnId null: no timeline read and no scan at all.
    const tailItem = createWorkspaceItem({ callId: "call-tail", serverId: "srv-remote", workspaceId: "wks_dddddddddddddddd" });
    timelinePayload = { entries: [{ turnId: "x", item: oldItem }, { turnId: "y", item: tailItem }] };
    const refetchesBeforeNull = h.state.timelineRefetchCalls.length;
    await h.bus.fire("agent.turn.after", { agent: { id: "ctrl-root" }, turnId: null, outcome: { kind: "completed" } });
    assert.equal(h.state.timelineRefetchCalls.length, refetchesBeforeNull, "null turnId must not read or scan the timeline");
    assert.equal(h.state.setMetadataCalls.length, 2);
    assert.equal(h.state.stderr.length, 0);
  } finally {
    h.service.dispose();
  }
});

test("R252-35 tagger fallback uses isControllerRoot and ignores untracked agents, failed refetch is sanitized", async () => {
  let failRefetch = false;
  const h = createTaggerHarness({
    options: { isControllerRoot: (agentId) => agentId === "external-root" },
    timelineRefetchImpl: async (agentId) => {
      if (failRefetch) throw new Error("timeline failed at /home/alice/private token=supersecret");
      if (agentId === "external-root") {
        return { entries: [{ turnId: "t1", item: createWorkspaceItem({ callId: "call-ext", serverId: "srv-remote", workspaceId: "wks_eeeeeeeeeeeeeeee" }) }] };
      }
      return { entries: [] };
    },
    clientImpl: async (serverId, state) => {
      const instance = makeTaggerRemoteApi(state, { serverId });
      state.instances.push(instance);
      return instance.api;
    },
  });
  try {
    // Untracked root never triggers a timeline read.
    await h.bus.fire("agent.turn.after", { agent: { id: "stranger" }, turnId: "t1", outcome: { kind: "completed" } });
    assert.equal(h.state.timelineRefetchCalls.length, 0);
    // isControllerRoot accepted without trackControllerRoot.
    await h.bus.fire("agent.turn.after", { agent: { id: "external-root" }, turnId: "t1", outcome: { kind: "completed" } });
    assert.equal(h.state.timelineRefetchCalls.length, 1);
    assert.equal(h.state.setMetadataCalls.length, 1);
    // Tracked root, role flips to worker: fallback ignored.
    h.service.trackControllerRoot("tracked-root");
    h.setRole("worker");
    await h.bus.fire("agent.turn.after", { agent: { id: "tracked-root" }, turnId: "t1", outcome: { kind: "completed" } });
    assert.equal(h.state.timelineRefetchCalls.length, 1);
    // Role controller again, refetch fails: hook must not throw and logs sanitized stderr once.
    h.setRole("controller");
    failRefetch = true;
    await h.bus.fire("agent.turn.after", { agent: { id: "tracked-root" }, turnId: "t1", outcome: { kind: "completed" } });
    assert.equal(h.state.timelineRefetchCalls.length, 2);
    assert.equal(h.state.stderr.length, 1);
    assert.match(h.state.stderr[0], /managed-workspace-tagger/);
    assert.equal(h.state.stderr[0].includes("alice"), false);
    assert.equal(h.state.stderr[0].includes("supersecret"), false);
  } finally {
    h.service.dispose();
  }
});

test("R252-36 tagger retries one transient setMetadata failure then succeeds and disposes each client exactly once", async () => {
  let calls = 0;
  const h = createTaggerHarness({
    clientImpl: async (serverId, state) => {
      const instance = makeTaggerRemoteApi(state, {
        serverId,
        setMetadataImpl: async () => {
          calls += 1;
          if (calls === 1) throw new Error("temporary relay failure at C:\\Users\\alice\\secret token=abc");
        },
      });
      state.instances.push(instance);
      return instance.api;
    },
  });
  try {
    h.service.trackControllerRoot("ctrl-1");
    await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "call-retry", serverId: "srv-remote" }));
    assert.equal(h.state.setMetadataCalls.length, 2);
    assert.equal(h.state.instances.length, 2);
    assert.equal(h.state.instances[0].getDisposeCount(), 1);
    assert.equal(h.state.instances[1].getDisposeCount(), 1);
    assert.equal(h.state.stderr.length, 0, "a recovered transient failure must not emit an error log");
    assert.equal(h.state.stdout.length, 0);
  } finally {
    h.service.dispose();
  }
});

test("R252-37 tagger bounds failure to one retry, logs sanitized stderr once and does not remember the failed callId", async () => {
  let shouldFail = true;
  const h = createTaggerHarness({
    retryDelayMs: 2000,
    clientImpl: async (serverId, state) => {
      const instance = makeTaggerRemoteApi(state, {
        serverId,
        setMetadataImpl: async () => {
          if (shouldFail) throw new Error("setMetadata failed at C:\\Users\\alice\\private\\repo token=supersecret");
        },
      });
      state.instances.push(instance);
      return instance.api;
    },
  });
  try {
    h.service.trackControllerRoot("ctrl-1");
    const item = createWorkspaceItem({ callId: "call-fail", serverId: "srv-remote", workspaceId: "wks_ffffffffffffffff" });
    await h.service.handleCompletedToolCall("ctrl-1", item);
    assert.equal(h.state.setMetadataCalls.length, 2, "exactly one bounded retry");
    assert.equal(h.state.delayCalls.length, 1);
    assert.equal(h.state.instances.length, 2);
    assert.equal(h.state.instances[0].getDisposeCount(), 1);
    assert.equal(h.state.instances[1].getDisposeCount(), 1);
    assert.equal(h.state.stderr.length, 1, "one sanitized stderr line after the final failure");
    assert.match(h.state.stderr[0], /\[managed-workspace-tagger\]/);
    assert.equal(h.state.stderr[0].includes("alice"), false);
    assert.equal(h.state.stderr[0].includes("supersecret"), false);
    assert.equal(/token=supersecret/.test(h.state.stderr[0]), false);
    assert.equal(h.state.stdout.length, 0);
    // Failed callId is cleared from in-flight and not in the processed set: a later delivery can retry.
    shouldFail = false;
    await h.service.handleCompletedToolCall("ctrl-1", item);
    assert.equal(h.state.setMetadataCalls.length, 3);
    assert.equal(h.state.instances.length, 3);
    assert.equal(h.state.instances[2].getDisposeCount(), 1);
    assert.equal(h.state.stderr.length, 1, "success after previous failure emits no extra error");
  } finally {
    h.service.dispose();
  }
});

test("R252-38 tagger enforces timeout budget and disposes a late client exactly once", async () => {
  // Subcase 1: hosts.client answers after the budget; the late client is disposed when it arrives.
  let releaseLate;
  let lateInstance;
  let call = 0;
  let secondInstance;
  const h = createTaggerHarness({
    timeoutMs: 25,
    clientImpl: async (serverId, state) => {
      call += 1;
      if (call === 1) {
        lateInstance = makeTaggerRemoteApi(state, { serverId });
        state.instances.push(lateInstance);
        return await new Promise((resolve) => { releaseLate = () => resolve(lateInstance.api); });
      }
      secondInstance = makeTaggerRemoteApi(state, { serverId });
      state.instances.push(secondInstance);
      return secondInstance.api;
    },
  });
  try {
    h.service.trackControllerRoot("ctrl-1");
    const started = Date.now();
    await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "call-timeout-client", serverId: "srv-remote" }));
    assert.ok(Date.now() - started < 1000, "tagger attempt must be bounded by timeoutMs");
    assert.equal(h.state.setMetadataCalls.length, 1, "second attempt succeeds after first times out");
    assert.equal(secondInstance.getDisposeCount(), 1);
    assert.equal(lateInstance.getDisposeCount(), 0, "late client not yet arrived");
    releaseLate();
    await flushAsync();
    assert.equal(lateInstance.getDisposeCount(), 1, "late client must be disposed exactly once on arrival");
    assert.equal(h.state.stderr.length, 0);
  } finally {
    h.service.dispose();
  }

  // Subcase 2: setMetadata never answers; each attempt is bounded and its client disposed exactly once.
  const h2 = createTaggerHarness({
    timeoutMs: 25,
    clientImpl: async (serverId, state) => {
      const instance = makeTaggerRemoteApi(state, {
        serverId,
        setMetadataImpl: async () => await new Promise(() => {}),
      });
      state.instances.push(instance);
      return instance.api;
    },
  });
  try {
    h2.service.trackControllerRoot("ctrl-1");
    const started = Date.now();
    await h2.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "call-timeout-metadata", serverId: "srv-remote" }));
    assert.ok(Date.now() - started < 1000, "two bounded attempts must finish promptly");
    assert.equal(h2.state.setMetadataCalls.length, 2);
    assert.equal(h2.state.instances.length, 2);
    assert.equal(h2.state.instances[0].getDisposeCount(), 1);
    assert.equal(h2.state.instances[1].getDisposeCount(), 1);
    assert.equal(h2.state.stderr.length, 1);
  } finally {
    h2.service.dispose();
  }
});

test("R252-39 tagger dispose removes hooks, cancels pending retry delay and silences late completion", async () => {
  const pendingDelays = [];
  const h = createTaggerHarness({
    delay: (ms) => new Promise((resolve) => { h.state.delayCalls.push(ms); pendingDelays.push(resolve); }),
    clientImpl: async (serverId, state) => {
      const instance = makeTaggerRemoteApi(state, { serverId, setMetadataImpl: async () => { throw new Error("temporary"); } });
      state.instances.push(instance);
      return instance.api;
    },
  });
  h.service.trackControllerRoot("ctrl-1");
  const processing = h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "call-dispose", serverId: "srv-remote" }));
  await flushAsync();
  assert.equal(h.state.delayCalls.length, 1, "first attempt failed and retry delay is pending");
  assert.ok(h.bus.hooks.length > 0);
  h.service.dispose();
  assert.equal(h.bus.hooks.length, 0, "dispose removes every registered hook");
  for (const resolve of pendingDelays) resolve();
  await processing;
  await flushAsync();
  assert.equal(h.state.setMetadataCalls.length, 1, "no second attempt after dispose");
  assert.equal(h.state.instances.length, 1);
  assert.equal(h.state.instances[0].getDisposeCount(), 1);
  assert.equal(h.state.stderr.length, 0, "late continuation after dispose stays silent");
  assert.equal(h.state.stdout.length, 0);
});

test("R252-40 tagger processed callId FIFO is bounded to 500 entries", async () => {
  const h = createTaggerHarness();
  try {
    h.service.trackControllerRoot("ctrl-1");
    for (let index = 1; index <= 505; index += 1) {
      await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: `call-${index}`, serverId: "srv-unregistered" }));
    }
    assert.equal(h.state.hostsListCalls, 505);
    // Oldest ids 1..5 were evicted; 505 and 6 remain remembered.
    await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "call-505", serverId: "srv-unregistered" }));
    await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "call-6", serverId: "srv-unregistered" }));
    assert.equal(h.state.hostsListCalls, 505, "recent entries inside the FIFO window stay remembered");
    await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "call-1", serverId: "srv-unregistered" }));
    assert.equal(h.state.hostsListCalls, 506, "evicted oldest callId is processed again");
    await h.service.handleCompletedToolCall("ctrl-1", createWorkspaceItem({ callId: "call-6", serverId: "srv-unregistered" }));
    assert.equal(h.state.hostsListCalls, 507, "adding call-1 evicted call-6 from the 500-entry FIFO");
  } finally {
    h.service.dispose();
  }
});

// ---------------------------------------------------------------------------------------------
// R252 r2 independent-review hardening (M-01 / M-02 / S-02)
// ---------------------------------------------------------------------------------------------

test("R252-41 tagger fallback rejects missing null or blank turnId and never scans unmatched trailing entries", async () => {
  let timelinePayload = {
    entries: [{ turnId: "other-turn", item: createWorkspaceItem({ callId: "call-other", serverId: "srv-remote", workspaceId: "wks_1111111111111111" }) }],
  };
  const h = createTaggerHarness({
    timelineRefetchImpl: async () => timelinePayload,
    clientImpl: async (serverId, state) => {
      const instance = makeTaggerRemoteApi(state, { serverId });
      state.instances.push(instance);
      return instance.api;
    },
  });
  try {
    h.service.trackControllerRoot("ctrl-root");
    for (const payload of [
      { agent: { id: "ctrl-root" }, outcome: { kind: "completed" } },
      { agent: { id: "ctrl-root" }, turnId: undefined, outcome: { kind: "completed" } },
      { agent: { id: "ctrl-root" }, turnId: null, outcome: { kind: "completed" } },
      { agent: { id: "ctrl-root" }, turnId: "   \t\n ", outcome: { kind: "completed" } },
    ]) {
      await h.bus.fire("agent.turn.after", payload);
    }
    assert.equal(h.state.timelineRefetchCalls.length, 0, "missing/null/blank turnId must not even read the timeline");
    assert.equal(h.state.hostsListCalls, 0);
    assert.equal(h.state.setMetadataCalls.length, 0);

    // A valid turnId whose returned page has no matching entry is an empty result: never scan the
    // trailing entry of another turn.
    await h.bus.fire("agent.turn.after", { agent: { id: "ctrl-root" }, turnId: "missing-turn", outcome: { kind: "completed" } });
    assert.equal(h.state.timelineRefetchCalls.length, 1);
    assert.deepEqual(h.state.timelineRefetchCalls[0], {
      agentId: "ctrl-root",
      options: { direction: "tail", limit: 1, wholeTurns: true },
    });
    assert.equal(h.state.hostsListCalls, 0);
    assert.equal(h.state.setMetadataCalls.length, 0);

    // Only entries strictly equal to targetTurnId are forwarded.
    const targetItem = createWorkspaceItem({ callId: "call-target", serverId: "srv-remote", workspaceId: "wks_2222222222222222" });
    timelinePayload = {
      entries: [
        { turnId: "other-turn", item: createWorkspaceItem({ callId: "call-neighbor", serverId: "srv-remote", workspaceId: "wks_3333333333333333" }) },
        { turnId: "target-turn", item: targetItem },
        { turnId: "target-turn ", item: createWorkspaceItem({ callId: "call-padded", serverId: "srv-remote", workspaceId: "wks_4444444444444444" }) },
      ],
    };
    await h.bus.fire("agent.turn.after", { agent: { id: "ctrl-root" }, turnId: "target-turn", outcome: { kind: "completed" } });
    assert.deepEqual(h.state.setMetadataCalls.map((call) => call.workspaceId), ["wks_2222222222222222"]);
    assert.equal(h.state.stderr.length, 0);
  } finally {
    h.service.dispose();
  }
});

test("R252-42 tagger fallback pages collects a multi-page turn, stops at older turns or missing hasOlder, and caps the walk", async () => {
  const clientImpl = async (serverId, state) => {
    const instance = makeTaggerRemoteApi(state, { serverId });
    state.instances.push(instance);
    return instance.api;
  };

  // (a) The target turn spans two tail pages while a newer turn shares the newest page.
  let largePulls = 0;
  const large = createTaggerHarness({
    clientImpl,
    timelinePagesImpl: () => (async function* () {
      largePulls += 1;
      yield {
        entries: [
          { seqStart: 150, turnId: "t-target", item: createWorkspaceItem({ callId: "call-late", serverId: "srv-remote", workspaceId: "wks_bbbbbbbbbbbbbbbb" }) },
          { seqStart: 200, turnId: "t-newer", item: createWorkspaceItem({ callId: "call-newer", serverId: "srv-remote", workspaceId: "wks_9999999999999999" }) },
        ],
        hasOlder: true,
      };
      largePulls += 1;
      yield {
        entries: [
          { seqStart: 100, turnId: "t-target", item: createWorkspaceItem({ callId: "call-early", serverId: "srv-remote", workspaceId: "wks_aaaaaaaaaaaaaaaa" }) },
        ],
        hasOlder: false,
      };
    })(),
  });
  try {
    large.service.trackControllerRoot("ctrl-root");
    await large.bus.fire("agent.turn.after", { agent: { id: "ctrl-root" }, turnId: "t-target", outcome: { kind: "completed" } });
    assert.equal(large.state.timelineRefetchCalls.length, 0, "pages-capable handle must not fall back to single-page refetch");
    assert.equal(large.state.timelinePagesCalls.length, 1);
    assert.deepEqual(large.state.timelinePagesCalls[0], {
      agentId: "ctrl-root",
      options: { direction: "tail", wholeTurns: true },
    });
    assert.equal(largePulls, 2);
    assert.deepEqual(large.state.setMetadataCalls.map((call) => call.workspaceId).sort(), ["wks_aaaaaaaaaaaaaaaa", "wks_bbbbbbbbbbbbbbbb"]);
    assert.equal(large.state.setMetadataCalls.some((call) => call.workspaceId === "wks_9999999999999999"), false, "newer turn entries are ignored");
    assert.equal(large.state.stderr.length, 0);
  } finally {
    large.service.dispose();
  }

  // (b) Once an older-turn entry appears after the target turn, stop even when hasOlder is true.
  let olderPulls = 0;
  const older = createTaggerHarness({
    clientImpl,
    timelinePagesImpl: () => (async function* () {
      olderPulls += 1;
      yield {
        entries: [
          { seqStart: 10, turnId: "t-older", item: createWorkspaceItem({ callId: "call-older", serverId: "srv-remote", workspaceId: "wks_5555555555555555" }) },
          { seqStart: 20, turnId: "t-current", item: createWorkspaceItem({ callId: "call-current", serverId: "srv-remote", workspaceId: "wks_6666666666666666" }) },
        ],
        hasOlder: true,
      };
      olderPulls += 1;
      yield {
        entries: [
          { turnId: "t-current", item: createWorkspaceItem({ callId: "call-after-stop", serverId: "srv-remote", workspaceId: "wks_7777777777777777" }) },
        ],
        hasOlder: false,
      };
    })(),
  });
  try {
    older.service.trackControllerRoot("ctrl-root");
    await older.bus.fire("agent.turn.after", { agent: { id: "ctrl-root" }, turnId: "t-current", outcome: { kind: "completed" } });
    assert.equal(olderPulls, 1, "must stop pulling pages at the older turn boundary");
    assert.deepEqual(older.state.setMetadataCalls.map((call) => call.workspaceId), ["wks_6666666666666666"]);
    assert.equal(older.state.stderr.length, 0);
  } finally {
    older.service.dispose();
  }

  // (c) Missing/non-true hasOlder stops after the current page; the page cap bounds an endless walk.
  let missingHasOlderPulls = 0;
  const missingHasOlder = createTaggerHarness({
    clientImpl,
    timelinePagesImpl: () => (async function* () {
      missingHasOlderPulls += 1;
      yield {
        entries: [{ turnId: "t-one", item: createWorkspaceItem({ callId: "call-one", serverId: "srv-remote", workspaceId: "wks_8888888888888888" }) }],
      };
      missingHasOlderPulls += 1;
      yield { entries: [], hasOlder: true };
    })(),
  });
  try {
    missingHasOlder.service.trackControllerRoot("ctrl-root");
    await missingHasOlder.bus.fire("agent.turn.after", { agent: { id: "ctrl-root" }, turnId: "t-one", outcome: { kind: "completed" } });
    assert.equal(missingHasOlderPulls, 1);
    assert.equal(missingHasOlder.state.setMetadataCalls.length, 1);
  } finally {
    missingHasOlder.service.dispose();
  }

  let cappedPulls = 0;
  const capped = createTaggerHarness({
    clientImpl,
    timelinePagesImpl: () => (async function* () {
      for (let index = 1; index <= 25; index += 1) {
        cappedPulls += 1;
        const suffix = String(index).padStart(16, "0");
        yield {
          entries: [{ turnId: "t-large", item: createWorkspaceItem({ callId: `call-cap-${index}`, serverId: "srv-remote", workspaceId: `wks_${suffix}` }) }],
          hasOlder: index < 25,
        };
      }
    })(),
  });
  try {
    capped.service.trackControllerRoot("ctrl-root");
    await capped.bus.fire("agent.turn.after", { agent: { id: "ctrl-root" }, turnId: "t-large", outcome: { kind: "completed" } });
    assert.equal(cappedPulls, 20, "page walk is bounded to 20 pages");
    assert.equal(capped.state.setMetadataCalls.length, 20);
    assert.equal(capped.state.stderr.length, 0);
  } finally {
    capped.service.dispose();
  }

  // (d) The fallback shares one timeout budget across the page walk and fails closed with sanitized log.
  const slow = createTaggerHarness({
    timeoutMs: 30,
    clientImpl,
    timelinePagesImpl: () => (async function* () {
      yield {
        entries: [{ turnId: "t-slow", item: createWorkspaceItem({ callId: "call-slow", serverId: "srv-remote", workspaceId: "wks_cccccccccccccccc" }) }],
        hasOlder: true,
      };
      await new Promise(() => {});
    })(),
  });
  try {
    slow.service.trackControllerRoot("ctrl-root");
    const started = Date.now();
    await slow.bus.fire("agent.turn.after", { agent: { id: "ctrl-root" }, turnId: "t-slow", outcome: { kind: "completed" } });
    assert.ok(Date.now() - started < 500, "page walk must honor the shared timeout budget");
    assert.equal(slow.state.setMetadataCalls.length, 0);
    assert.equal(slow.state.stderr.length, 1);
    assert.match(slow.state.stderr[0], /managed-workspace-tagger/);
  } finally {
    slow.service.dispose();
  }
});

test("R252-43 tagger realtime and direct handlers ignore untracked controller roots and honor isControllerRoot", async () => {
  const h = createTaggerHarness({
    options: { isControllerRoot: (agentId) => agentId === "external-root" },
    clientImpl: async (serverId, state) => {
      const instance = makeTaggerRemoteApi(state, { serverId });
      state.instances.push(instance);
      return instance.api;
    },
  });
  try {
    const normalItem = createWorkspaceItem({ callId: "call-untracked-root", serverId: "srv-remote", workspaceId: "wks_1212121212121212" });
    await h.service.handleCompletedToolCall("normal-root", normalItem);
    h.service.onToolCallCompleted("normal-root", normalItem);
    await flushAsync();
    assert.equal(h.state.hostsListCalls, 0);
    assert.equal(h.state.hostsClientCalls.length, 0);
    assert.equal(h.state.setMetadataCalls.length, 0);

    // Registering the root later lets the same call be tagged: the ignored delivery did not poison dedupe state.
    h.service.trackControllerRoot("normal-root");
    await h.service.handleCompletedToolCall("normal-root", normalItem);
    assert.equal(h.state.setMetadataCalls.length, 1);
    assert.equal(h.state.setMetadataCalls[0].workspaceId, "wks_1212121212121212");

    const predicateItem = createWorkspaceItem({ callId: "call-predicate-root", serverId: "srv-remote", workspaceId: "wks_1313131313131313" });
    h.service.onToolCallCompleted("external-root", predicateItem);
    await flushAsync();
    assert.equal(h.state.setMetadataCalls.length, 2, "isControllerRoot predicate is the same boundary as agent.turn.after");
    assert.equal(h.state.setMetadataCalls[1].workspaceId, "wks_1313131313131313");

    h.setRole("worker");
    await h.service.handleCompletedToolCall("normal-root", createWorkspaceItem({ callId: "call-worker-role", serverId: "srv-remote", workspaceId: "wks_1414141414141414" }));
    assert.equal(h.state.setMetadataCalls.length, 2);
  } finally {
    h.service.dispose();
  }
});

test("R252-44 notification-delivery gates onToolCallCompleted on verifiedRoot and drops pending-refresh or worker timelines", async () => {
  const makeDeliveryHarness = (refreshImpl) => {
    const hooks = [];
    const timelineListeners = new Set();
    const snapshot = { id: "ctrl-1", provider: "antigravity", status: "idle", labels: {} };
    const handle = {
      id: "ctrl-1",
      status: "idle",
      current: () => snapshot,
      refresh: refreshImpl,
      queue: {
        subscribe: () => () => {},
        promote: async () => ({ promoted: true }),
        list: async () => ({ held: false, items: [] }),
      },
      timeline: {
        subscribe: (handler) => {
          timelineListeners.add(handler);
          const unsubscribe = () => timelineListeners.delete(handler);
          unsubscribe.ready = Promise.resolve();
          return unsubscribe;
        },
      },
      subscribe: () => () => {},
    };
    const paseo = { agents: { ref: () => handle } };
    const delivery = deliveryMod.createNotificationDelivery({
      addHook: (name, handler) => {
        const entry = { name, handler };
        hooks.push(entry);
        return () => {
          const index = hooks.indexOf(entry);
          if (index !== -1) hooks.splice(index, 1);
        };
      },
      getSettings: () => ({ notificationDeliveryEnabled: false, notificationForceWaitSeconds: 120 }),
      now: () => 0,
      setTimer: () => 0,
      clearTimer: () => {},
      log: () => {},
      logError: () => {},
      paseo,
      onToolCallCompleted: (agentId, item) => { calls.push({ agentId, item }); },
    });
    const calls = [];
    return {
      delivery,
      hooks,
      paseo,
      calls,
      timelineCount: () => timelineListeners.size,
      emit: (item) => {
        for (const listener of [...timelineListeners]) listener({ agentId: "ctrl-1", event: { type: "timeline", item } });
      },
      fire: async (name, payload) => {
        for (const entry of hooks.filter((hook) => hook.name === name)) {
          await entry.handler(payload, { paseo, signal: new AbortController().signal });
        }
      },
    };
  };

  // Before refresh completes, verifiedRoot is false: timeline tool_call events must not leak to the tagger.
  let resolveRefresh;
  const pending = makeDeliveryHarness(() => new Promise((resolve) => { resolveRefresh = resolve; }));
  try {
    pending.delivery.trackController("ctrl-1", pending.paseo);
    await pending.fire("agent.turn.before", { agent: { id: "ctrl-1" }, turnId: "t1" });
    await flushAsync();
    assert.equal(pending.timelineCount(), 1);
    pending.emit(createWorkspaceItem({ callId: "pending-refresh-1", serverId: "srv-remote" }));
    assert.equal(pending.calls.length, 0, "worker refresh window must not forward completed tool calls");
    resolveRefresh({ agent: { id: "ctrl-1", labels: {} } });
    await flushAsync(10);
    const verifiedItem = createWorkspaceItem({ callId: "verified-root-1", serverId: "srv-remote" });
    pending.emit(verifiedItem);
    assert.equal(pending.calls.length, 1);
    assert.equal(pending.calls[0].item, verifiedItem);
  } finally {
    pending.delivery.dispose();
  }

  // A refresh revealing worker/child labels untracks and never verifies the root.
  const worker = makeDeliveryHarness(async () => ({ agent: { id: "ctrl-1", labels: { "orchestrator.role": "worker" } } }));
  try {
    worker.delivery.trackController("ctrl-1", worker.paseo);
    await worker.fire("agent.turn.before", { agent: { id: "ctrl-1" }, turnId: "t1" });
    await flushAsync(10);
    worker.emit(createWorkspaceItem({ callId: "worker-refresh-1", serverId: "srv-remote" }));
    assert.equal(worker.calls.length, 0, "worker/child identity must never forward completed tool calls");
  } finally {
    worker.delivery.dispose();
  }
});

test("R252-45 tagger finally bounds a hung remoteApi.dispose and releases inFlightCallIds", async () => {
  const hungDisposers = [];
  const h = createTaggerHarness({
    disposeTimeoutMs: 25,
    delay: async () => {},
    clientImpl: async (serverId, state) => {
      const instance = makeTaggerRemoteApi(state, {
        serverId,
        setMetadataImpl: async () => { throw new Error("temporary metadata failure"); },
        disposeImpl: async () => await new Promise((resolve) => { hungDisposers.push(resolve); }),
      });
      state.instances.push(instance);
      return instance.api;
    },
  });
  try {
    h.service.trackControllerRoot("ctrl-1");
    const item = createWorkspaceItem({ callId: "call-hung-dispose", serverId: "srv-remote", workspaceId: "wks_1515151515151515" });
    const started = Date.now();
    const first = await Promise.race([
      h.service.handleCompletedToolCall("ctrl-1", item).then(() => "done"),
      wait(600).then(() => "hung"),
    ]);
    assert.equal(first, "done", "hung remoteApi.dispose must not pin the finally or inFlightCallIds");
    assert.equal(need(taggerMod, "server/managed-workspace-tagger.ts").REMOTE_API_DISPOSE_TIMEOUT_MS, 2_000);
    assert.ok(Date.now() - started < 500, "bounded release must finish promptly with configured short timeout");
    assert.equal(h.state.setMetadataCalls.length, 2, "both bounded retry attempts ran and released their clients");
    assert.equal(h.state.instances.length, 2);
    assert.equal(h.state.instances[0].getDisposeCount(), 1);
    assert.equal(h.state.instances[1].getDisposeCount(), 1);
    assert.equal(h.state.stderr.length, 1);
    // Late settlement of the hung dispose promises is absorbed and never double-disposes.
    for (const resolve of hungDisposers.splice(0)) resolve();
    await flushAsync();
    assert.equal(h.state.instances[0].getDisposeCount(), 1);
    assert.equal(h.state.instances[1].getDisposeCount(), 1);
    // The failed callId was neither remembered nor stuck inFlight: a later delivery can retry again.
    const second = await Promise.race([
      h.service.handleCompletedToolCall("ctrl-1", item).then(() => "done"),
      wait(600).then(() => "hung"),
    ]);
    assert.equal(second, "done");
    assert.equal(h.state.setMetadataCalls.length, 4, "inFlightCallIds released after bounded finally");
    for (const resolve of hungDisposers.splice(0)) resolve();
    await flushAsync();
  } finally {
    for (const resolve of hungDisposers.splice(0)) resolve();
    h.service.dispose();
  }
});

// ---------------------------------------------------------------------------------------------
// Reclaim engine
// ---------------------------------------------------------------------------------------------

const WS = "wks_0123456789abcdef";

test("R252-50 reclaim archives managed workspace (including misc) after grace with force false and sanitized stdout", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot(WS, metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })), { name: "杂项", title: "杂项" });
  const h = createReclaimHarness({ start, workspace });
  try {
    await h.bus.fire("agent.archive.after", { agent: { id: "agent-1", workspaceId: WS }, archivedAt: new Date(start).toISOString() });
    assert.equal(h.state.archiveCalls.length, 0, "archive.after only schedules, it never archives synchronously");
    h.clock.advance(29_999);
    await flushAsync();
    assert.equal(h.state.workspaceRefreshCalls.length, 0, "inside the debounce window nothing is refreshed or archived");
    assert.equal(h.state.archiveCalls.length, 0);
    h.clock.advance(1);
    await flushAsync(10);
    assert.deepEqual(h.state.workspaceRefreshCalls, [WS]);
    assert.equal(h.state.listCalls.length, 1);
    assert.deepEqual(h.state.listCalls[0], {
      filter: { workspaceId: WS, includeArchived: false, includeBackground: true },
      sort: [{ key: "created_at", direction: "asc" }],
      page: { limit: 200 },
    });
    assert.equal(h.state.archiveCalls.length, 1);
    assert.deepEqual(h.state.archiveCalls[0], { id: WS, options: { force: false } });
    assert.equal(h.state.stdout.length, 1);
    assert.match(h.state.stdout[0], /^\[managed-workspace-reclaim\] auto-archived workspace=wks_0123456789abcdef/);
    assert.equal(h.state.stderr.length, 0);
    assert.equal(h.clock.pending().some((timer) => timer.delay === 30_000), false, "the fired reclaim timer must be cleared");
  } finally {
    h.service.dispose();
  }
});

test("R252-51 reclaim debounce refreshes timer on new archive and replacement agent.create.before or after cancels it", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot(WS, metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })));
  const debounce = createReclaimHarness({ start, workspace });
  try {
    await debounce.bus.fire("agent.archive.after", { agent: { id: "old-1", workspaceId: WS }, archivedAt: new Date(start).toISOString() });
    debounce.clock.advance(20_000);
    await debounce.bus.fire("agent.archive.after", { agent: { id: "old-2", workspaceId: WS }, archivedAt: new Date(start + 20_000).toISOString() });
    debounce.clock.advance(29_999);
    await flushAsync();
    assert.equal(debounce.state.archiveCalls.length, 0, "second archive.after refreshed the debounce timer");
    debounce.clock.advance(1);
    await flushAsync(10);
    assert.equal(debounce.state.archiveCalls.length, 1);
    assert.deepEqual(debounce.state.archiveCalls[0].options, { force: false });
  } finally {
    debounce.service.dispose();
  }

  for (const hookName of ["agent.create.before", "agent.create.after"]) {
    const h = createReclaimHarness({ start, workspace });
    try {
      await h.bus.fire("agent.archive.after", { agent: { id: "old", workspaceId: WS }, archivedAt: new Date(start).toISOString() });
      h.clock.advance(10_000);
      if (hookName === "agent.create.before") {
        await h.bus.fire("agent.create.before", { request: { workspaceId: WS, config: {} } });
      } else {
        await h.bus.fire("agent.create.after", { agent: { id: "replacement", workspaceId: WS } });
      }
      // The startup sweep timer is also a 30s timer due at start+30s; the cancelled reclaim timer
      // would have been due at start+10s+30s, so anything due after start+30s means it survived.
      assert.equal(h.clock.pending().some((timer) => timer.delay === 30_000 && timer.due > start + 30_000), false, `${hookName} must cancel the pending reclaim timer`);
      h.clock.advance(30_000);
      await flushAsync(10);
      assert.equal(h.state.archiveCalls.length, 0, `${hookName} must protect a replacement session inside the grace window`);
      assert.equal(h.state.workspaceRefreshCalls.length, 0);
    } finally {
      h.service.dispose();
    }
  }
});

test("R252-52 workspace archive after cancels pending reclaim timer and clears blocked state", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot(WS, metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })), { updatedAt: new Date(start).toISOString() });
  let archiveMode = "warn";
  const h = createReclaimHarness({
    start,
    workspace,
    archiveImpl: async (id) => {
      if (archiveMode === "warn") return { requestId: "r", workspaceId: id, archivedAt: null, error: null, warnings: [{ code: "worktree_dirty", message: "dirty worktree at /home/alice/repo" }] };
      return { requestId: "r", workspaceId: id, archivedAt: new Date(start + 400_000).toISOString(), error: null };
    },
    workspacesListImpl: async () => ({ requestId: "r", entries: [workspace], pageInfo: { hasMore: false, nextCursor: null } }),
  });
  try {
    // Manual archive after cancels a pending debounce timer without calling archive.
    await h.bus.fire("agent.archive.after", { agent: { id: "agent", workspaceId: WS } });
    await h.bus.fire("workspace.archive.after", { workspace: { id: WS } });
    h.clock.advance(60_000);
    await flushAsync(10);
    assert.equal(h.state.archiveCalls.length, 0, "workspace.archive.after cancels pending auto reclaim");
    assert.equal(h.clock.pending().some((timer) => timer.delay === 30_000 && timer.due > h.clock.now()), false);

    // Create a warnings block through an explicit attempt.
    const blocked = await h.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    assert.equal(blocked.status, "blocked");
    assert.equal(h.state.archiveCalls.length, 1);
    // A sweep would skip the blocked workspace even though it is old enough.
    h.clock.setNow(start + 1_000_000);
    const beforeList = h.state.workspaceListCalls.length;
    const beforeRefresh = h.state.workspaceRefreshCalls.length;
    await h.service.sweepOrphanEmptyWorkspaces();
    assert.equal(h.state.workspaceListCalls.length, beforeList + 1);
    assert.equal(h.state.workspaceRefreshCalls.length, beforeRefresh, "blocked workspace must be skipped by orphan sweep");
    // workspace.archive.after clears the blocked state; a later sweep re-evaluates (and archives once clean).
    archiveMode = "archive";
    await h.bus.fire("workspace.archive.after", { workspace: { id: WS } });
    await h.service.sweepOrphanEmptyWorkspaces();
    assert.equal(h.state.archiveCalls.length, 2, "workspace.archive.after cleared the warning block");
    assert.equal(h.state.archiveCalls[1].options.force, false);
  } finally {
    h.service.dispose();
  }
});

test("R252-53 unmanaged, opt-out and managed marker removed workspaces are never auto archived", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const variants = [
    ["no marker", { other: "keep" }, "not-managed"],
    ["managed false", metadataWith({ managed: false, reclaimPolicy: "when-empty" }), "not-managed"],
    ["reclaimPolicy keep", metadataWith({ managed: true, reclaimPolicy: "keep" }), "not-managed"],
    ["managed true plus keep", metadataWith({ managed: true, version: 1, reclaimPolicy: "keep" }), "not-managed"],
  ];
  for (const [label, metadata, expectedReason] of variants) {
    const workspace = workspaceSnapshot(WS, metadata, { createdAt: new Date(start).toISOString(), updatedAt: new Date(start).toISOString() });
    const h = createReclaimHarness({ start, workspace });
    try {
      await h.bus.fire("agent.archive.after", { agent: { id: "child", workspaceId: WS } });
      h.clock.advance(30_000);
      await flushAsync(10);
      assert.equal(h.state.archiveCalls.length, 0, `${label} must never be auto archived`);
      assert.equal(h.state.stdout.length, 0, `${label} must not log an archive line`);
      // Direct attempt also skips cleanly with a reason.
      const outcome = await h.service.reclaimWorkspaceIfManagedAndEmpty(WS);
      assert.equal(outcome.status, "skipped", label);
      assert.equal(outcome.reason, expectedReason, label);
      assert.equal(h.state.archiveCalls.length, 0, label);
    } finally {
      h.service.dispose();
    }
  }
  // Refresh null (already archived / removed / missing): clean skip, no archive call, state cleaned.
  const h = createReclaimHarness({ start, refreshWorkspaceImpl: async () => null });
  try {
    await h.bus.fire("agent.archive.after", { agent: { id: "child", workspaceId: WS } });
    h.clock.advance(30_000);
    await flushAsync(10);
    assert.equal(h.state.workspaceRefreshCalls.length, 1);
    assert.equal(h.state.listCalls.length, 0);
    assert.equal(h.state.archiveCalls.length, 0);
    assert.equal(h.state.stdout.length, 0);
    assert.equal(h.state.stderr.length, 0);
    assert.equal(h.clock.pending().some((timer) => timer.delay === 30_000 && timer.due <= h.clock.now()), false);
  } finally {
    h.service.dispose();
  }
});

test("R252-54 active sessions including background or second page block archive fail-closed", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot(WS, metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })));
  const cases = [
    {
      label: "single active session",
      listImpl: async () => ({
        requestId: "r",
        entries: [{ agent: { id: "active-1", title: "running agent", status: "running" } }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      expectedCalls: 1,
    },
    {
      label: "background session",
      listImpl: async () => ({
        requestId: "r",
        entries: [{ agent: { id: "background-1", title: null, status: "idle", background: true } }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      expectedCalls: 1,
    },
    {
      label: "second page session",
      listImpl: async (options) => {
        if (options.page.cursor === undefined) return { requestId: "r1", entries: [], pageInfo: { hasMore: true, nextCursor: "cursor-2" } };
        assert.equal(options.page.cursor, "cursor-2");
        return { requestId: "r2", entries: [{ agent: { id: "page-2-agent", title: "second page", status: "idle" } }], pageInfo: { hasMore: false, nextCursor: null } };
      },
      expectedCalls: 2,
    },
    {
      label: "duplicate ids only count once but still active",
      listImpl: async () => ({
        requestId: "r",
        entries: [
          { agent: { id: "same-id", title: "first", status: "idle" } },
          { agent: { id: "same-id", title: "duplicate", status: "running" } },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      expectedCalls: 1,
    },
  ];
  for (const entry of cases) {
    const h = createReclaimHarness({ start, workspace, listImpl: entry.listImpl });
    try {
      const outcome = await h.service.reclaimWorkspaceIfManagedAndEmpty(WS);
      assert.equal(outcome.status, "skipped", entry.label);
      assert.equal(outcome.reason, "active-agents", entry.label);
      assert.equal(outcome.activeCount, 1, `${entry.label}: duplicate ids must be deduped`);
      assert.equal(h.state.listCalls.length, entry.expectedCalls, entry.label);
      assert.equal(h.state.listCalls[0].filter.includeBackground, true, entry.label);
      assert.equal(h.state.listCalls[0].filter.includeArchived, false, entry.label);
      assert.equal(h.state.archiveCalls.length, 0, `${entry.label} must refuse archive`);
      assert.equal(h.state.stdout.length, 0);
      assert.equal(h.state.stderr.length, 0);
    } finally {
      h.service.dispose();
    }
  }
});

test("R252-55 malformed paging results pageInfo hasMore cursors and listing errors fail closed", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot(WS, metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })));
  const cases = [
    ["null result", async () => null],
    ["array result", async () => []],
    ["missing entries", async () => ({ pageInfo: { hasMore: false } })],
    ["entries not array", async () => ({ entries: "nope", pageInfo: { hasMore: false } })],
    ["null entry", async () => ({ entries: [null], pageInfo: { hasMore: false } })],
    ["entry missing id", async () => ({ entries: [{ agent: { status: "idle" } }], pageInfo: { hasMore: false } })],
    ["missing pageInfo", async () => ({ entries: [] })],
    ["null pageInfo", async () => ({ entries: [], pageInfo: null })],
    ["array pageInfo", async () => ({ entries: [], pageInfo: [] })],
    ["non-boolean hasMore", async () => ({ entries: [], pageInfo: { hasMore: "false", nextCursor: null } })],
    ["missing hasMore", async () => ({ entries: [], pageInfo: { nextCursor: null } })],
    ["hasMore true missing cursor", async () => ({ entries: [], pageInfo: { hasMore: true } })],
    ["hasMore true null cursor", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: null } })],
    ["hasMore true empty cursor", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "" } })],
    ["hasMore true unicode NEL cursor", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "\u0085" } })],
    ["hasMore true U+200B cursor", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "\u200B" } })],
    ["hasMore true U+180E cursor", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "\u180E" } })],
    ["hasMore true whitespace cursor", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: " \t " } })],
    ["hasMore true numeric cursor", async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: 12 } })],
    ["listing throws sanitized secret", async () => { throw new Error("list failed at C:\\Users\\alice\\private token=supersecret"); }],
  ];
  for (const [label, listImpl] of cases) {
    const h = createReclaimHarness({ start, workspace, listImpl });
    try {
      const outcome = await h.service.reclaimWorkspaceIfManagedAndEmpty(WS);
      assert.equal(outcome.status, "failed", `${label} must fail closed`);
      assert.equal(outcome.reason, "guard-failed", label);
      assert.equal(h.state.archiveCalls.length, 0, `${label} must not archive`);
      assert.equal(h.state.stdout.length, 0, label);
      assert.equal(h.state.stderr.length, 1, `${label} logs one throttled sanitized failure`);
      assert.equal(h.state.stderr[0].includes("alice"), false, `${label} path must be sanitized`);
      assert.equal(h.state.stderr[0].includes("supersecret"), false, `${label} credential must be redacted`);
    } finally {
      h.service.dispose();
    }
  }
  // Repeated cursor
  const repeated = createReclaimHarness({
    start,
    workspace,
    listImpl: async (options) => ({ entries: [], pageInfo: { hasMore: true, nextCursor: options.page.cursor === undefined ? "loop" : "loop" } }),
  });
  try {
    const outcome = await repeated.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.reason, "guard-failed");
    assert.equal(repeated.state.listCalls.length, 2);
    assert.equal(repeated.state.archiveCalls.length, 0);
  } finally {
    repeated.service.dispose();
  }
});

test("R252-56 reclaim paging timeout fails closed within shared budget", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot(WS, metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })));
  // Listing timeout on page 2.
  const h = createReclaimHarness({
    start,
    workspace,
    options: { reclaimTimeoutMs: 30 },
    listImpl: async (options) => {
      if (options.page.cursor === undefined) return { entries: [], pageInfo: { hasMore: true, nextCursor: "page-2" } };
      return await new Promise(() => {});
    },
  });
  try {
    const started = Date.now();
    const outcome = await h.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    const elapsed = Date.now() - started;
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.reason, "guard-failed");
    assert.ok(elapsed >= 20 && elapsed < 1000, `listing timeout must respect shared budget, elapsed=${elapsed}`);
    assert.equal(h.state.listCalls.length, 2);
    assert.equal(h.state.archiveCalls.length, 0);
    assert.equal(h.state.stderr.length, 1);
    assert.match(h.state.stderr[0], /fail-closed/);
  } finally {
    h.service.dispose();
  }
  // Refresh timeout.
  const refreshing = createReclaimHarness({
    start,
    workspace,
    options: { reclaimTimeoutMs: 30 },
    refreshWorkspaceImpl: async () => await new Promise(() => {}),
  });
  try {
    const started = Date.now();
    const outcome = await refreshing.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    assert.equal(outcome.status, "failed");
    assert.ok(Date.now() - started < 1000);
    assert.equal(refreshing.state.listCalls.length, 0);
    assert.equal(refreshing.state.archiveCalls.length, 0);
    assert.equal(refreshing.state.stderr.length, 1);
    assert.match(refreshing.state.stderr[0], /managed-workspace-reclaim/);
  } finally {
    refreshing.service.dispose();
  }
  // Archive timeout: archive was requested with force:false but never answered within budget; no success log.
  const archiving = createReclaimHarness({
    start,
    workspace,
    options: { reclaimTimeoutMs: 30 },
    archiveImpl: async () => await new Promise(() => {}),
  });
  try {
    const started = Date.now();
    const outcome = await archiving.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    assert.equal(outcome.status, "failed");
    assert.ok(Date.now() - started < 1000);
    assert.equal(archiving.state.archiveCalls.length, 1);
    assert.deepEqual(archiving.state.archiveCalls[0].options, { force: false });
    assert.equal(archiving.state.stdout.length, 0);
    assert.equal(archiving.state.stderr.length, 1);
  } finally {
    archiving.service.dispose();
  }
});

test("R252-57 host warnings block archive without force, log sanitized once and stay blocked until next archive event", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot(WS, metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })));
  let archiveMode = "warn";
  const h = createReclaimHarness({
    start,
    workspace,
    archiveImpl: async (id) => {
      if (archiveMode === "warn") {
        return {
          requestId: "r",
          workspaceId: id,
          archivedAt: null,
          error: null,
          warnings: [
            {
              code: "worktree_dirty",
              message: "worktree has uncommitted changes at /home/alice/private/repo token=supersecret",
              params: { path: "/home/alice/private/repo", nested: { credential: "Bearer zzz-bearer-secret-123" } },
            },
          ],
        };
      }
      return { requestId: "r", workspaceId: id, archivedAt: new Date(start + 400_000).toISOString(), error: null };
    },
  });
  try {
    const outcome = await h.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    assert.equal(outcome.status, "blocked");
    assert.equal(outcome.workspaceId, WS);
    assert.equal(h.state.archiveCalls.length, 1);
    assert.deepEqual(h.state.archiveCalls[0], { id: WS, options: { force: false } });
    assert.equal(h.state.stderr.length, 0, "host warnings are a blocked safety outcome, not a forced retry or crash");
    assert.equal(h.state.stdout.length, 1);
    assert.match(h.state.stdout[0], /\[managed-workspace-reclaim\] archive blocked workspace=wks_0123456789abcdef/);
    assert.equal(h.state.stdout[0].includes("alice"), false);
    assert.equal(h.state.stdout[0].includes("supersecret"), false);
    assert.equal(h.state.stdout[0].includes("zzz-bearer-secret-123"), false, "Bearer credentials in warning params must be redacted");
    const serialized = JSON.stringify(outcome);
    assert.equal(serialized.includes("alice"), false);
    assert.equal(serialized.includes("supersecret"), false);
    assert.match(serialized, /\[路径已隐藏\]/);
    // Periodic orphan sweep must skip the blocked workspace entirely (no refresh/archive/log spam).
    h.clock.setNow(start + 1_000_000);
    await h.service.sweepOrphanEmptyWorkspaces();
    assert.equal(h.state.workspaceRefreshCalls.length, 1);
    assert.equal(h.state.listCalls.length, 1);
    assert.equal(h.state.archiveCalls.length, 1);
    assert.equal(h.state.stdout.length, 1);
    assert.equal(h.state.stderr.length, 0);
    // Next archive event clears the warning memory and re-evaluates after the debounce.
    archiveMode = "archive";
    await h.bus.fire("agent.archive.after", { agent: { id: "next-child", workspaceId: WS }, archivedAt: new Date(start + 1_000_000).toISOString() });
    h.clock.advance(29_999);
    await flushAsync();
    assert.equal(h.state.archiveCalls.length, 1);
    h.clock.advance(1);
    await flushAsync(10);
    assert.equal(h.state.workspaceRefreshCalls.length, 2);
    assert.equal(h.state.archiveCalls.length, 2);
    assert.deepEqual(h.state.archiveCalls[1], { id: WS, options: { force: false } });
    assert.equal(h.state.stdout.length, 2);
    assert.match(h.state.stdout[1], /^\[managed-workspace-reclaim\] auto-archived workspace=wks_0123456789abcdef/);
    assert.equal(h.state.stderr.length, 0);
  } finally {
    h.service.dispose();
  }
});

test("R252-58 consecutive failures are throttled sanitized and never retried tightly", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot(WS, metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })));
  let mode = "throw";
  const h = createReclaimHarness({
    start,
    workspace,
    archiveImpl: async (id) => {
      if (mode === "throw") throw new Error("archive failed at C:\\Users\\alice\\private\\repo token=supersecret");
      return { requestId: "r", workspaceId: id, archivedAt: null, error: "host error at /home/bob/private token=xyz", warnings: [] };
    },
  });
  try {
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const outcome = await h.service.reclaimWorkspaceIfManagedAndEmpty(WS);
      assert.equal(outcome.status, "failed", `attempt ${attempt}`);
      assert.equal(h.state.archiveCalls.length, attempt);
      const expectedLogs = attempt === 10 ? 2 : 1;
      assert.equal(h.state.stderr.length, expectedLogs, `failure log throttled at attempt ${attempt}`);
      assert.equal(h.state.stdout.length, 0);
      for (const line of h.state.stderr) {
        assert.match(line, /^\[managed-workspace-reclaim\]/);
        assert.equal(line.includes("alice"), false);
        assert.equal(line.includes("supersecret"), false);
      }
      // Only the two lifecycle timers (startup + interval) exist; failure never schedules a tight retry timer.
      assert.equal(h.clock.size(), 2, `attempt ${attempt} must not add retry timers`);
    }
    mode = "error";
    const errorOutcome = await h.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    assert.equal(errorOutcome.status, "failed");
    assert.equal(errorOutcome.reason, "archive-error");
    assert.equal(errorOutcome.error.includes("bob"), false);
    assert.equal(errorOutcome.error.includes("xyz"), false);
    assert.equal(h.state.stderr.length, 2, "11th consecutive failure stays throttled");
    assert.equal(h.state.stdout.length, 0);
  } finally {
    h.service.dispose();
  }
});

test("R252-59 reclaim is single-flight per workspace and reruns when triggered during an attempt", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot(WS, metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })));
  let listCall = 0;
  let releaseFirstList;
  const h = createReclaimHarness({
    start,
    workspace,
    listImpl: async () => {
      listCall += 1;
      if (listCall === 1) {
        return await new Promise((resolve) => {
          releaseFirstList = () => resolve({ requestId: "r1", entries: [{ agent: { id: "still-active", title: "active", status: "idle" } }], pageInfo: { hasMore: false, nextCursor: null } });
        });
      }
      return { requestId: "r2", entries: [], pageInfo: { hasMore: false, nextCursor: null } };
    },
  });
  try {
    const first = h.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    await flushAsync();
    assert.equal(h.state.workspaceRefreshCalls.length, 1);
    assert.equal(h.state.listCalls.length, 1);
    const second = h.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    assert.equal(first, second, "same-workspace callers share one in-flight promise");
    releaseFirstList();
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    assert.equal(firstOutcome.status, "archived");
    assert.equal(secondOutcome.status, "archived");
    assert.equal(h.state.workspaceRefreshCalls.length, 2, "a trigger during the attempt causes exactly one supplementary run");
    assert.equal(h.state.listCalls.length, 2);
    assert.equal(h.state.archiveCalls.length, 1, "never archives the same workspace concurrently");
    assert.deepEqual(h.state.archiveCalls[0].options, { force: false });
    assert.equal(h.state.stdout.length, 1);
  } finally {
    h.service.dispose();
  }
});

test("R252-66 reclaim aborts an in-flight attempt when creation or archive epochs advance during refresh or active-agent listing", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot(WS, metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })));
  const emptyListing = { requestId: "r", entries: [], pageInfo: { hasMore: false, nextCursor: null } };

  // (a) Replacement creation starts while the authoritative workspace refresh is in flight.
  let refreshCount = 0;
  let releaseRefresh;
  const duringRefresh = createReclaimHarness({
    start,
    workspace,
    refreshWorkspaceImpl: async () => {
      refreshCount += 1;
      if (refreshCount === 1) {
        return await new Promise((resolve) => { releaseRefresh = () => resolve(workspace); });
      }
      return workspace;
    },
  });
  try {
    const pending = duringRefresh.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    await flushAsync();
    assert.equal(duringRefresh.state.workspaceRefreshCalls.length, 1);
    await duringRefresh.bus.fire("agent.create.before", { request: { workspaceId: WS, callerAgentId: "worker" } });
    releaseRefresh();
    const outcome = await pending;
    assert.equal(outcome.status, "skipped");
    assert.equal(outcome.reason, "workspace-changed");
    assert.equal(duringRefresh.state.listCalls.length, 0, "epoch advanced during refresh: no active-agent listing or archive");
    assert.equal(duringRefresh.state.archiveCalls.length, 0);
    // A fresh invocation captures the new epoch and proceeds normally.
    const next = await duringRefresh.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    assert.equal(next.status, "archived");
    assert.equal(duringRefresh.state.archiveCalls.length, 1);
  } finally {
    duringRefresh.service.dispose();
  }

  // (b) New session confirmed while the fail-closed active-agent listing is in flight.
  let releaseAfterList;
  const duringAfterCreate = createReclaimHarness({
    start,
    workspace,
    listImpl: async () => await new Promise((resolve) => { releaseAfterList = () => resolve(emptyListing); }),
  });
  try {
    const pending = duringAfterCreate.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    await flushAsync();
    assert.equal(duringAfterCreate.state.listCalls.length, 1);
    await duringAfterCreate.bus.fire("agent.create.after", { agent: { id: "replacement-agent", workspaceId: WS } });
    releaseAfterList();
    const outcome = await pending;
    assert.equal(outcome.status, "skipped");
    assert.equal(outcome.reason, "workspace-changed");
    assert.equal(duringAfterCreate.state.archiveCalls.length, 0, "epoch advanced during listing: archive must not be called");
  } finally {
    duringAfterCreate.service.dispose();
  }

  // (c) Manual/other archive completion while active-agent listing is in flight.
  let releaseArchiveList;
  const duringArchiveHook = createReclaimHarness({
    start,
    workspace,
    listImpl: async () => await new Promise((resolve) => { releaseArchiveList = () => resolve(emptyListing); }),
  });
  try {
    const pending = duringArchiveHook.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    await flushAsync();
    assert.equal(duringArchiveHook.state.listCalls.length, 1);
    await duringArchiveHook.bus.fire("workspace.archive.after", { workspace: { id: WS } });
    releaseArchiveList();
    const outcome = await pending;
    assert.equal(outcome.status, "skipped");
    assert.equal(outcome.reason, "workspace-changed");
    assert.equal(duringArchiveHook.state.archiveCalls.length, 0, "workspace.archive.after must invalidate the in-flight attempt");
  } finally {
    duringArchiveHook.service.dispose();
  }
});

test("R252-60 orphan sweep archives only aged managed empty local workspaces based on latest valid timestamp", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const grace = 300_000;
  const byId = {
    wks_aaaaaaaaaaaaaaaa: workspaceSnapshot("wks_aaaaaaaaaaaaaaaa", metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })), {
      name: "杂项",
      createdAt: new Date(start).toISOString(),
      updatedAt: new Date(start).toISOString(),
    }),
    wks_bbbbbbbbbbbbbbbb: workspaceSnapshot("wks_bbbbbbbbbbbbbbbb", metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })), {
      createdAt: new Date(start).toISOString(),
      updatedAt: new Date(start + 200_000).toISOString(),
    }),
  };
  const clock2 = createFakeClock(start);
  const archivedIds = new Set();
  const h2 = createReclaimHarness({
    start,
    clock: clock2,
    now: () => clock2.now(),
    refreshWorkspaceImpl: async (id) => (archivedIds.has(id) ? null : byId[id] ?? null),
    archiveImpl: async (id) => {
      archivedIds.add(id);
      return { requestId: "r", workspaceId: id, archivedAt: new Date(clock2.now()).toISOString(), error: null };
    },
    workspacesListImpl: async () => ({
      requestId: "r",
      entries: Object.values(byId).filter((workspace) => !archivedIds.has(workspace.id)),
      pageInfo: { hasMore: false, nextCursor: null },
    }),
  });
  try {
    // At creation time: elapsed 0, nothing qualifies.
    await h2.service.sweepOrphanEmptyWorkspaces();
    assert.equal(h2.state.workspaceRefreshCalls.length, 0);
    assert.equal(h2.state.archiveCalls.length, 0);
    assert.deepEqual(h2.state.workspaceListCalls[0], {
      includeBackground: true,
      page: { limit: 200 },
    });
    // wks_a at exact grace boundary qualifies; wks_b updated 200s after creation is only 100s idle -> skipped.
    clock2.setNow(start + 300_000);
    await h2.service.sweepOrphanEmptyWorkspaces();
    assert.deepEqual(h2.state.workspaceRefreshCalls, ["wks_aaaaaaaaaaaaaaaa"]);
    assert.equal(h2.state.archiveCalls.length, 1);
    assert.deepEqual(h2.state.archiveCalls[0], { id: "wks_aaaaaaaaaaaaaaaa", options: { force: false } });
    assert.equal(h2.state.stdout.length, 1);
    assert.match(h2.state.stdout[0], /auto-archived workspace=wks_aaaaaaaaaaaaaaaa/);
    // One millisecond before wks_b reaches 300s idle from its latest (updatedAt) timestamp: still skipped.
    clock2.setNow(start + 200_000 + grace - 1);
    await h2.service.sweepOrphanEmptyWorkspaces();
    assert.deepEqual(h2.state.workspaceRefreshCalls, ["wks_aaaaaaaaaaaaaaaa"], "newer updatedAt resets the orphan grace window");
    assert.equal(h2.state.archiveCalls.length, 1);
    // At exact boundary from the latest timestamp: archived.
    clock2.setNow(start + 200_000 + grace);
    await h2.service.sweepOrphanEmptyWorkspaces();
    assert.deepEqual(h2.state.workspaceRefreshCalls, ["wks_aaaaaaaaaaaaaaaa", "wks_bbbbbbbbbbbbbbbb"]);
    assert.equal(h2.state.archiveCalls.length, 2);
    assert.deepEqual(h2.state.archiveCalls[1], { id: "wks_bbbbbbbbbbbbbbbb", options: { force: false } });
    assert.equal(h2.state.stderr.length, 0);
  } finally {
    h2.service.dispose();
  }
});

test("R252-61 orphan sweep fail-closed skips invalid timestamps, non-managed, blocked and already scheduled workspaces", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const validIso = new Date(start).toISOString();
  const managed = (id, overrides = {}) => workspaceSnapshot(id, metadataWith(managedMarker({ createdAt: validIso })), { createdAt: validIso, updatedAt: validIso, ...overrides });
  const byId = {
    wks_bad_missing: workspaceSnapshot("wks_bad_missing", metadataWith({ managed: true, reclaimPolicy: "when-empty", version: 1, source: "hook-local" }), { createdAt: validIso, updatedAt: validIso }),
    wks_bad_invalid: workspaceSnapshot("wks_bad_invalid", metadataWith(managedMarker({ createdAt: "not-a-date" })), { createdAt: validIso, updatedAt: validIso }),
    wks_bad_updated: managed("wks_bad_updated", { updatedAt: "garbage-date" }),
    wks_bad_created: managed("wks_bad_created", { createdAt: 12345 }),
    wks_optout: workspaceSnapshot("wks_optout", metadataWith({ managed: false, reclaimPolicy: "when-empty" }), { createdAt: validIso, updatedAt: validIso }),
    wks_plain: workspaceSnapshot("wks_plain", { unrelated: true }, { createdAt: validIso, updatedAt: validIso }),
    wks_archiving: managed("wks_archiving", { archivingAt: validIso }),
    wks_blocked: managed("wks_blocked"),
    wks_scheduled: managed("wks_scheduled"),
  };
  const clock = createFakeClock(start);
  const h = createReclaimHarness({
    start,
    clock,
    now: () => clock.now(),
    refreshWorkspaceImpl: async (id) => byId[id] ?? null,
    archiveImpl: async (id) => {
      if (id === "wks_blocked") return { requestId: "r", workspaceId: id, archivedAt: null, error: null, warnings: [{ code: "dirty", message: "dirty worktree at /home/alice/private" }] };
      return { requestId: "r", workspaceId: id, archivedAt: validIso, error: null };
    },
    workspacesListImpl: async () => ({ requestId: "r", entries: Object.values(byId), pageInfo: { hasMore: false, nextCursor: null } }),
  });
  try {
    // Produce a warnings block on wks_blocked and a pending debounce timer on wks_scheduled.
    const blockedOutcome = await h.service.reclaimWorkspaceIfManagedAndEmpty("wks_blocked");
    assert.equal(blockedOutcome.status, "blocked");
    await h.bus.fire("agent.archive.after", { agent: { id: "scheduled-child", workspaceId: "wks_scheduled" } });
    clock.setNow(start + 10_000_000);
    const beforeRefresh = [...h.state.workspaceRefreshCalls];
    const beforeArchive = h.state.archiveCalls.length;
    await h.service.sweepOrphanEmptyWorkspaces();
    assert.deepEqual(h.state.workspaceRefreshCalls, beforeRefresh, "no fail-closed or protected workspace may be refreshed for reclaim");
    assert.equal(h.state.archiveCalls.length, beforeArchive, "no invalid/protected workspace may be archived");
    assert.equal(h.state.archiveCalls.some((call) => call.id !== "wks_blocked"), false);
    assert.equal(h.state.stderr.length, 0);
  } finally {
    h.service.dispose();
  }
});

test("R252-62 workspace.create.after startup sweep and periodic local orphan sweep use unref timers", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot("wks_start_aged", metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })), {
    createdAt: new Date(start).toISOString(),
    updatedAt: new Date(start).toISOString(),
  });
  const clock = createFakeClock(start);
  const h = createReclaimHarness({
    start,
    clock,
    now: () => clock.now(),
    options: { orphanEmptyGraceMs: 300_000, startupSweepDelayMs: 30_000, sweepIntervalMs: 300_000 },
    refreshWorkspaceImpl: async (id) => (id === "wks_start_aged" ? workspace : null),
    workspacesListImpl: async () => ({ requestId: "r", entries: [workspace], pageInfo: { hasMore: false, nextCursor: null } }),
  });
  try {
    assert.equal(h.clock.pending().length, 2, "startup sweep and periodic sweep timers are armed");
    assert.ok(h.clock.unrefCalls.count >= 2, "lifecycle timers must be unref'd");
    assert.deepEqual(h.clock.pending().map((timer) => timer.delay).sort((a, b) => a - b), [30_000, 300_000]);
    clock.advance(29_999);
    await flushAsync(10);
    assert.equal(h.state.workspaceListCalls.length, 0, "startup sweep waits for startupSweepDelayMs");
    clock.advance(1);
    await flushAsync(10);
    assert.equal(h.state.workspaceListCalls.length, 1, "startup sweep runs exactly once");
    assert.equal(h.state.archiveCalls.length, 0, "workspace is not old enough for orphan grace yet");
    // Advance to the periodic sweep due at +300_000 from creation; grace boundary is reached.
    clock.advance(300_000 - 30_000 - 1);
    await flushAsync(10);
    assert.equal(h.state.workspaceListCalls.length, 1);
    assert.equal(h.state.archiveCalls.length, 0);
    clock.advance(1);
    await flushAsync(12);
    assert.equal(h.state.workspaceListCalls.length, 2, "periodic sweep fires on the low-frequency interval");
    assert.equal(h.state.archiveCalls.length, 1);
    assert.deepEqual(h.state.archiveCalls[0], { id: "wks_start_aged", options: { force: false } });
    assert.equal(h.state.stdout.length, 1);
    assert.equal(h.state.stderr.length, 0);
  } finally {
    h.service.dispose();
  }
});

test("R252-63 workspace.create.after schedules an orphan wake at grace without archiving early", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot("wks_created_wake", metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })), {
    createdAt: new Date(start).toISOString(),
    updatedAt: new Date(start).toISOString(),
  });
  const clock = createFakeClock(start);
  const h = createReclaimHarness({
    start,
    clock,
    now: () => clock.now(),
    options: { orphanEmptyGraceMs: 5_000, startupSweepDelayMs: 1_000, sweepIntervalMs: 60_000 },
    refreshWorkspaceImpl: async (id) => (id === "wks_created_wake" ? workspace : null),
    workspacesListImpl: async () => ({ requestId: "r", entries: [workspace], pageInfo: { hasMore: false, nextCursor: null } }),
  });
  try {
    // Non-managed creation does not arm an orphan wake timer.
    await h.bus.fire("workspace.create.after", { workspace: workspaceSnapshot("wks_plain_created", { other: true }) });
    assert.equal(h.clock.pending().some((timer) => timer.due === start + 5_000), false);
    await h.bus.fire("workspace.create.after", { workspace });
    assert.equal(h.clock.pending().some((timer) => timer.delay === 5_000), true, "managed creation schedules an orphan wake at grace");
    clock.advance(999);
    await flushAsync(10);
    assert.equal(h.state.workspaceListCalls.length, 0);
    clock.advance(1);
    await flushAsync(10);
    assert.equal(h.state.workspaceListCalls.length, 1, "startup sweep at 1s runs");
    assert.equal(h.state.archiveCalls.length, 0, "not yet aged");
    clock.advance(4_000 - 1);
    await flushAsync(10);
    assert.equal(h.state.archiveCalls.length, 0, "one millisecond before orphan grace still protected");
    clock.advance(1);
    await flushAsync(12);
    assert.equal(h.state.workspaceRefreshCalls.length, 1, "orphan wake sweep refreshes the aged managed workspace");
    assert.equal(h.state.archiveCalls.length, 1);
    assert.deepEqual(h.state.archiveCalls[0], { id: "wks_created_wake", options: { force: false } });
    assert.equal(h.state.stdout.length, 1);
    assert.equal(h.state.stderr.length, 0);
  } finally {
    h.service.dispose();
  }
});

test("R252-64 dispose removes hooks clears timers and silences late async continuations", async () => {
  const start = Date.parse("2026-12-31T00:00:00.000Z");
  const workspace = workspaceSnapshot(WS, metadataWith(managedMarker({ createdAt: new Date(start).toISOString() })));
  const h = createReclaimHarness({ start, workspace });
  try {
    assert.ok(h.bus.hooks.length >= 6, "reclaim registers all lifecycle hooks");
    assert.ok(h.clock.size() >= 2);
    await h.bus.fire("agent.archive.after", { agent: { id: "a", workspaceId: WS } });
    await h.bus.fire("workspace.create.after", { workspace });
    assert.ok(h.clock.size() >= 3);
    h.service.dispose();
    assert.equal(h.bus.hooks.length, 0, "dispose unregisters every hook");
    assert.equal(h.clock.size(), 0, "dispose clears every timer");
    h.clock.advance(10_000_000);
    await flushAsync(10);
    assert.equal(h.state.archiveCalls.length, 0);
    assert.equal(h.state.stdout.length, 0);
    assert.equal(h.state.stderr.length, 0);
  } finally {
    h.service.dispose();
  }

  // Late refresh resolution after dispose: silent, no listing/archive/logs.
  let resolveRefresh;
  const lateRefresh = createReclaimHarness({
    start,
    refreshWorkspaceImpl: async () => await new Promise((resolve) => { resolveRefresh = resolve; }),
  });
  try {
    const pending = lateRefresh.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    await flushAsync();
    assert.equal(lateRefresh.state.workspaceRefreshCalls.length, 1);
    lateRefresh.service.dispose();
    resolveRefresh(workspace);
    const outcome = await pending;
    assert.equal(outcome.status, "skipped");
    assert.equal(outcome.reason, "disposed");
    assert.equal(lateRefresh.state.listCalls.length, 0);
    assert.equal(lateRefresh.state.archiveCalls.length, 0);
    assert.equal(lateRefresh.state.stdout.length, 0);
    assert.equal(lateRefresh.state.stderr.length, 0);
    assert.equal(lateRefresh.clock.size(), 0);
  } finally {
    lateRefresh.service.dispose();
  }

  // Late archive resolution after dispose: silent, no success log, outcome skipped disposed.
  let resolveArchive;
  const lateArchive = createReclaimHarness({
    start,
    workspace,
    archiveImpl: async (id) => await new Promise((resolve) => {
      resolveArchive = () => resolve({ requestId: "r", workspaceId: id, archivedAt: new Date(start + 1000).toISOString(), error: null });
    }),
  });
  try {
    const pending = lateArchive.service.reclaimWorkspaceIfManagedAndEmpty(WS);
    await flushAsync(10);
    assert.equal(lateArchive.state.archiveCalls.length, 1);
    lateArchive.service.dispose();
    resolveArchive();
    const outcome = await pending;
    assert.equal(outcome.status, "skipped");
    assert.equal(outcome.reason, "disposed");
    assert.equal(lateArchive.state.stdout.length, 0);
    assert.equal(lateArchive.state.stderr.length, 0);
    assert.equal(lateArchive.clock.size(), 0);
  } finally {
    lateArchive.service.dispose();
  }
});

test("R252-65 reclaim and tagger sources never contain a forced archive literal or direct client import", () => {
  const reclaimSource = readFileSync(join(root, "server", "managed-workspace-reclaim.ts"), "utf8");
  const taggerSource = readFileSync(join(root, "server", "managed-workspace-tagger.ts"), "utf8");
  const forcedLiteral = new RegExp("force\\s*:\\s*" + "true", "i");
  assert.equal(forcedLiteral.test(reclaimSource), false, "reclaim source must never contain a forced archive literal");
  assert.match(reclaimSource, /\{\s*force:\s*false\s*\}/);
  assert.equal(/@getpaseo\/client/.test(reclaimSource), false, "reclaim must not import @getpaseo/client");
  assert.equal(/@getpaseo\/client/.test(taggerSource), false, "tagger must not import @getpaseo/client");
  assert.equal(/context\.paseo/.test(reclaimSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")), false, "reclaim must never capture hook context.paseo");
  assert.equal(/context\.paseo/.test(taggerSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")), false, "tagger must never capture hook context.paseo");
});

// ---------------------------------------------------------------------------------------------
// Prompt, wiring, docs
// ---------------------------------------------------------------------------------------------

test("R252-70 shared prompt adds metadata quick channel and program-level managed auto reclaim guidance without touching thinking tiers", () => {
  const p = promptMod;
  const core = p.ORCHESTRATOR_CORE_RULES;
  const tiers = "范围明确的只读检索、机械修改用 low 或 high；方案已定的实现、写测、常规排障用 high；根因不明的疑难、并发与状态机、架构决策、高风险评审用 max；拿不准用 high；模型未声明想要的档位时取最接近的已声明档。";
  assert.equal(p.DSH_SCHEDULING_THINKING_TIERS, tiers);
  assert.equal(createHash("sha256").update(p.DSH_SCHEDULING_THINKING_TIERS, "utf8").digest("hex"), "ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e");
  const quickChannel = 'metadata: { "cross-host-orchestrator": { managed: true } }';
  assert.ok(core.includes(quickChannel), "prompt must suggest the metadata quick channel");
  const sectionTwo = core.slice(core.indexOf("# 二、定位执行主机与工作区"), core.indexOf("# 三、执行器选型与会话管理"));
  const sectionThree = core.slice(core.indexOf("# 三、执行器选型与会话管理"), core.indexOf("# 四、供应商容错、降级与返工止损"));
  assert.ok(sectionTwo.includes(quickChannel), "section two must carry the quick-channel guidance");
  const itemFive = sectionThree.slice(sectionThree.indexOf("5. **用完即归档回收（无需用户手动管理）**"), sectionThree.indexOf("# 四、"));
  assert.ok(itemFive.includes("插件程序层已自动识别并托管跨主机新建工作区"), "section three item five must state program-level auto management");
  assert.ok(itemFive.includes("含「杂项」"), "auto reclaim applies to misc workspaces too");
  assert.ok(itemFive.includes("30 秒宽限期"), "default 30s grace must be documented");
  assert.ok(itemFive.includes("非强制方式自动软归档"), "non-forced soft archive must be documented");
  assert.ok(itemFive.includes("不删除本地磁盘目录"), "local directory preservation must be documented");
  assert.ok(itemFive.includes("人工工作区与复用已有工作区绝不受影响"), "manual and reused workspaces must be explicitly protected");
  assert.ok(itemFive.includes(quickChannel), "section three item five must mention the quick channel");
  assert.equal(/force\s*:\s*true/.test(core), false, "prompt must not offer a forced archive literal");
});

test("R252-71 index.server wires reclaim and tagger hooks and dispose cleanup", async () => {
  const bus = createHookBus();
  const settingsValues = settingsMod.crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "主控" });
  const paseo = {
    hosts: {
      list: async () => ({ self: { serverId: "srv-local", label: "local" }, hosts: [] }),
      client: async () => { throw new Error("unused"); },
    },
    agents: {
      subscribe: () => () => {},
      list: async () => ({ requestId: "r", entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({
        subscribe: () => () => {},
        applyConfig: async () => ({ notice: null }),
        refresh: async () => null,
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    workspaces: {
      ref: () => ({ refresh: async () => null }),
      archive: async (id) => ({ requestId: "r", workspaceId: id, archivedAt: null, error: null }),
      list: async () => ({ requestId: "r", entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
    },
    dispose: async () => {},
  };
  const server = {
    paseo,
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "1", values: settingsValues }),
      subscribe: () => () => {},
    }),
    addHook: (name, handler) => bus.addHook(name, handler),
    handle: () => {},
  };
  let cleanup;
  try {
    cleanup = contribute(server);
    await flushAsync();
    const names = bus.hooks.map((hook) => hook.name);
    for (const expected of ["workspace.create.before", "workspace.create.after", "agent.archive.after", "agent.create.before", "agent.create.after", "workspace.archive.after", "agent.turn.after"]) {
      assert.ok(names.includes(expected), `index.server must register ${expected}`);
    }
    assert.ok(names.filter((name) => name === "agent.create.before").length >= 3, "R252 adds an independent agent.create.before hook");
    const indexSource = readFileSync(join(root, "index.server.ts"), "utf8");
    assert.match(indexSource, /createManagedWorkspaceReclaim\(/);
    assert.match(indexSource, /createManagedWorkspaceTagger\(/);
    assert.match(indexSource, /onToolCallCompleted/);
    assert.match(indexSource, /trackControllerRoot\(/);
    assert.match(indexSource, /managedWorkspaceReclaim\.dispose\(\)/);
    assert.match(indexSource, /managedWorkspaceTagger\.dispose\(\)/);
  } finally {
    cleanup?.();
  }
  assert.equal(bus.hooks.length, 0, "cleanup must dispose every hook including R252 reclaim and tagger");
  await flushAsync();
});

test("R252-72 REQUIREMENTS CHANGELOG OVERVIEW record R252 while version stays 0.14.3", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const devVersion = pkg.version === "0.14.3";
  const versionParts = /^(\d+)\.(\d+)\.(\d+)$/.exec(pkg.version)?.slice(1).map(Number);
  const promotedVersion = Boolean(versionParts && (versionParts[0] > 0 || versionParts[1] > 14 || (versionParts[1] === 14 && versionParts[2] >= 4)));
  assert.ok(devVersion || promotedVersion, `package.json.version must be development 0.14.3 or promoted >= 0.14.4, got ${pkg.version}`);
  const requirements = readFileSync(join(root, "REQUIREMENTS.md"), "utf8").replace(/\r\n/g, "\n");
  assert.match(requirements, /^### REQ-38：/m);
  assert.ok(requirements.includes("R252-72 REQUIREMENTS CHANGELOG OVERVIEW record R252"), "REQ-38 must bind the R252 suite");
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8").replace(/\r\n/g, "\n");
  const sectionAfterHeading = (headingPattern) => {
    const heading = headingPattern.exec(changelog);
    if (!heading) return null;
    const rest = changelog.slice(heading.index + heading[0].length);
    const next = /^## /m.exec(rest);
    return rest.slice(0, next ? next.index : rest.length);
  };
  if (devVersion) {
    assert.match(changelog, /^# Changelog\n\n## Unreleased\n/);
    const unreleased = changelog.slice(changelog.indexOf("## Unreleased"), changelog.indexOf("## v0.14.3"));
    assert.ok(unreleased.includes("R252"), "Unreleased must describe R252");
    assert.ok(unreleased.includes("REQ-38"), "Unreleased must reference REQ-38");
  } else {
    const top = /^# Changelog\n\n## v(\d+\.\d+\.\d+)(?:（[^）]+）)?[ \t]*\n/.exec(changelog);
    assert.ok(top, "promoted CHANGELOG must start with a dated released-version heading");
    assert.equal(top[1], pkg.version, "promoted CHANGELOG top heading version must match package.json");
    const v0144Section = sectionAfterHeading(/^## v0\.14\.4(?:（[^）]+）)?[ \t]*$/m);
    assert.ok(v0144Section !== null, "promoted CHANGELOG must contain a ## v0.14.4 section");
    assert.ok(v0144Section.includes("R252"), "v0.14.4 section must describe R252");
    assert.ok(v0144Section.includes("REQ-38"), "v0.14.4 section must reference REQ-38");
  }
  const overview = readFileSync(join(root, "OVERVIEW.md"), "utf8").replace(/\r\n/g, "\n");
  assert.ok(overview.includes("R252"), "OVERVIEW must mention R252");
  assert.ok(overview.includes("托管工作区") && overview.includes("自动软归档"), "OVERVIEW must summarize managed workspace auto soft archive");
});
