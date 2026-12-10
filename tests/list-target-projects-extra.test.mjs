import assert from "node:assert/strict";
import { test } from "node:test";
import { createListTargetProjectsTool } from "../server/target-projects-tool.ts";
import { DEFAULT_CROSS_HOST_SETTINGS } from "../shared/settings.ts";

const settings = { ...DEFAULT_CROSS_HOST_SETTINGS, enabled: true };

function project(overrides = {}) {
  return { projectId: "p-1", projectDisplayName: "repo", projectRootPath: "/e/ai-workspace/repo", projectKind: "git", ...overrides };
}

function workspace(overrides = {}) {
  return {
    id: "ws-1", projectId: "p-1", projectDisplayName: "repo", projectRootPath: "/e/ai-workspace/repo",
    workspaceDirectory: "/e/ai-workspace/repo", name: "repo", title: null, workspaceKind: "checkout",
    projectKind: "git", status: "done", activityAt: null, archivingAt: null, ...overrides,
  };
}

function emptyPageInfo() {
  return { nextCursor: null, prevCursor: null, hasMore: false };
}

function makeContext(paseo) {
  return {
    agent: { id: "a", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/e", title: null, background: false, metadata: {} },
    paseo,
    signal: new AbortController().signal,
  };
}

function makeTool() {
  return createListTargetProjectsTool({ getSettings: () => settings });
}

function selfHosts(label = "controller") {
  return { list: async () => ({ self: { serverId: "srv-self", label }, hosts: [] }) };
}

test("workspace list follows the cursor across pages so no active workspace is dropped", async () => {
  const calls = [];
  const pages = [
    { entries: [workspace({ id: "ws-a" })], nextCursor: "c1", hasMore: true },
    { entries: [workspace({ id: "ws-b" })], nextCursor: "c2", hasMore: true },
    { entries: [workspace({ id: "ws-c" })], nextCursor: null, hasMore: false },
  ];
  const paseo = {
    hosts: selfHosts(),
    projects: { list: async () => ({ requestId: "r", projects: [project()] }) },
    workspaces: {
      list: async (options) => {
        const cursor = options?.page?.cursor ?? null;
        calls.push(cursor);
        const idx = cursor === null ? 0 : Number(cursor.slice(1));
        const p = pages[idx];
        return { requestId: "r", entries: p.entries, pageInfo: { nextCursor: p.nextCursor, prevCursor: null, hasMore: p.hasMore } };
      },
    },
  };
  const result = await makeTool().execute({}, makeContext(paseo));
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [null, "c1", "c2"]);
  const active = result.structuredContent.projects[0].activeWorkspaces;
  assert.deepEqual(active.map((w) => w.workspaceId), ["ws-a", "ws-b", "ws-c"]);
  assert.equal("warnings" in result.structuredContent, false);
});

/** Serves scripted pages by request cursor and records every cursor that was asked for. */
function pagedWorkspaces(calls, pageFor) {
  return {
    list: async (options) => {
      const cursor = options?.page?.cursor ?? null;
      calls.push(cursor);
      const page = pageFor(cursor);
      return { requestId: "r", entries: page.entries, pageInfo: { nextCursor: page.nextCursor, prevCursor: null, hasMore: page.hasMore } };
    },
  };
}

test("a cursor the host already served stops paging without duplicating workspaces and is reported", async () => {
  const calls = [];
  const pages = {
    null: { entries: [workspace({ id: "ws-a" })], nextCursor: "c1", hasMore: true },
    c1: { entries: [workspace({ id: "ws-b" })], nextCursor: "c1", hasMore: true },
  };
  const paseo = {
    hosts: selfHosts(),
    projects: { list: async () => ({ requestId: "r", projects: [project()] }) },
    workspaces: pagedWorkspaces(calls, (cursor) => pages[cursor]),
  };
  const result = await makeTool().execute({}, makeContext(paseo));
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [null, "c1"]);
  const payload = result.structuredContent;
  assert.deepEqual(payload.projects[0].activeWorkspaces.map((w) => w.workspaceId), ["ws-a", "ws-b"]);
  assert.equal(payload.warnings.length, 1);
  assert.match(payload.warnings[0], /第 2 页后返回了重复的分页游标/);
  assert.match(JSON.parse(result.text).warnings[0], /列表可能不完整/);
});

test("a cursor cycle is stopped at the first repeated cursor", async () => {
  const calls = [];
  const pages = [
    { entries: [workspace({ id: "ws-a" })], nextCursor: "c1", hasMore: true },
    { entries: [workspace({ id: "ws-b" })], nextCursor: "c2", hasMore: true },
    { entries: [workspace({ id: "ws-c" })], nextCursor: "c1", hasMore: true },
  ];
  const paseo = {
    hosts: selfHosts(),
    projects: { list: async () => ({ requestId: "r", projects: [project()] }) },
    workspaces: pagedWorkspaces(calls, (cursor) => pages[cursor === null ? 0 : Number(cursor.slice(1))]),
  };
  const result = await makeTool().execute({}, makeContext(paseo));
  assert.deepEqual(calls, [null, "c1", "c2"]);
  const payload = result.structuredContent;
  assert.deepEqual(payload.projects[0].activeWorkspaces.map((w) => w.workspaceId), ["ws-a", "ws-b", "ws-c"]);
  assert.equal(payload.warnings.length, 1);
});

test("the page cap ends paging with a warning instead of trusting an endless cursor", async () => {
  let calls = 0;
  const paseo = {
    hosts: selfHosts(),
    projects: { list: async () => ({ requestId: "r", projects: [project()] }) },
    workspaces: pagedWorkspaces([], () => {
      calls += 1;
      return { entries: [], nextCursor: "cursor-" + calls, hasMore: true };
    }),
  };
  const result = await makeTool().execute({}, makeContext(paseo));
  assert.equal(calls, 1000);
  assert.match(result.structuredContent.warnings[0], /超过 1000 页/);
});

test("projects.list is called once because the wire request has no pagination", async () => {
  let projectCalls = 0;
  const paseo = {
    hosts: selfHosts(),
    projects: { list: async () => { projectCalls += 1; return { requestId: "r", projects: [project()] }; } },
    workspaces: { list: async () => ({ requestId: "r", entries: [], pageInfo: emptyPageInfo() }) },
  };
  await makeTool().execute({}, makeContext(paseo));
  assert.equal(projectCalls, 1);
});

test("empty self label falls back to the serverId", async () => {
  const paseo = {
    hosts: selfHosts(""),
    projects: { list: async () => ({ requestId: "r", projects: [] }) },
    workspaces: { list: async () => ({ requestId: "r", entries: [], pageInfo: emptyPageInfo() }) },
  };
  const result = await makeTool().execute({}, makeContext(paseo));
  assert.equal(result.structuredContent.hostLabel, "srv-self");
});

test("empty remote host label falls back to the requested serverId", async () => {
  const remote = {
    projects: { list: async () => ({ requestId: "r", projects: [project({ projectId: "p-remote" })] }) },
    workspaces: { list: async () => ({ requestId: "r", entries: [], pageInfo: emptyPageInfo() }) },
    dispose: async () => {},
  };
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv-self", label: "controller" },
        hosts: [{
          registrationId: "reg", serverId: "srv-remote", label: "", source: { id: "git", key: "k" },
          metadata: {}, enabled: true, status: "online", targetDescription: "wss://x",
          lastOnlineAt: null, nextRetryAt: null, error: null,
        }],
      }),
      client: async () => remote,
    },
    projects: { list: async () => ({ requestId: "r", projects: [] }) },
    workspaces: { list: async () => ({ requestId: "r", entries: [], pageInfo: emptyPageInfo() }) },
  };
  const result = await makeTool().execute({ serverId: "srv-remote" }, makeContext(paseo));
  assert.equal(result.structuredContent.hostLabel, "srv-remote");
});

test("empty projectCustomName falls back to projectDisplayName, then projectId", async () => {
  const paseo = {
    hosts: selfHosts(),
    projects: { list: async () => ({ requestId: "r", projects: [
      project({ projectId: "p-empty-custom", projectCustomName: "", projectDisplayName: "显示名" }),
      project({ projectId: "p-both-blank", projectCustomName: "", projectDisplayName: "" }),
    ] }) },
    workspaces: { list: async () => ({ requestId: "r", entries: [], pageInfo: emptyPageInfo() }) },
  };
  const result = await makeTool().execute({}, makeContext(paseo));
  const projects = result.structuredContent.projects;
  assert.equal(projects.find((p) => p.projectId === "p-empty-custom").displayName, "显示名");
  assert.equal(projects.find((p) => p.projectId === "p-both-blank").displayName, "p-both-blank");
});

test("empty workspace title falls back to name then id", async () => {
  const paseo = {
    hosts: selfHosts(),
    projects: { list: async () => ({ requestId: "r", projects: [project()] }) },
    workspaces: { list: async () => ({ requestId: "r", entries: [
      workspace({ id: "ws-empty-title", title: "", name: "命名" }),
      workspace({ id: "ws-blank", title: "", name: "" }),
    ], pageInfo: emptyPageInfo() }) },
  };
  const result = await makeTool().execute({}, makeContext(paseo));
  const active = result.structuredContent.projects[0].activeWorkspaces;
  assert.equal(active.find((w) => w.workspaceId === "ws-empty-title").title, "命名");
  assert.equal(active.find((w) => w.workspaceId === "ws-blank").title, "ws-blank");
});
