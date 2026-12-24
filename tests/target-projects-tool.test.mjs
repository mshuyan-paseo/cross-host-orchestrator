import assert from "node:assert/strict";
import { test } from "node:test";
import { createListTargetProjectsTool } from "../server/target-projects-tool.ts";
import { DEFAULT_CROSS_HOST_SETTINGS } from "../shared/settings.ts";

function makeSettings(overrides = {}) {
  return { ...DEFAULT_CROSS_HOST_SETTINGS, enabled: true, ...overrides };
}

function makeApi({ projects = [], workspaces = [], failProjects = false } = {}) {
  const state = { disposed: 0, workspaceListOptions: [] };
  return {
    state,
    api: {
      projects: {
        list: async () => {
          if (failProjects) throw new Error("project list boom");
          return { requestId: "r", projects };
        },
      },
      workspaces: {
        // Faithful to the real Paseo 0.22.4 host workspace-directory filter:
        // background workspaces are omitted by default unless the caller asks
        // for them via includeBackground: true (top-level or filter).
        list: async (options = {}) => {
          state.workspaceListOptions.push(JSON.parse(JSON.stringify(options ?? {})));
          const includeBackground = options?.includeBackground === true || options?.filter?.includeBackground === true;
          const visible = includeBackground ? workspaces : workspaces.filter((entry) => entry.background !== true);
          return {
            requestId: "r",
            entries: visible,
            pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
          };
        },
      },
      dispose: async () => {
        state.disposed += 1;
      },
    },
  };
}

function makeContext({ self = { serverId: "srv-self", label: "controller" }, hosts = [], local, remotes = {} }) {
  const clientCalls = [];
  const paseo = {
    hosts: {
      list: async () => ({ self, hosts }),
      client: async (serverId) => {
        clientCalls.push(serverId);
        const remote = remotes[serverId];
        if (!remote) throw new Error(`no route to ${serverId}`);
        return remote.api;
      },
    },
    projects: local.api.projects,
    workspaces: local.api.workspaces,
    dispose: local.api.dispose,
  };
  return {
    clientCalls,
    context: {
      agent: { id: "a", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/e", title: null, background: false, metadata: {} },
      paseo,
      signal: new AbortController().signal,
    },
  };
}

function hostEntry(overrides = {}) {
  return {
    registrationId: "reg-1",
    serverId: "srv-remote",
    label: "win-worker",
    source: { id: "git", key: "secret-connection-key" },
    metadata: {},
    enabled: true,
    status: "online",
    targetDescription: "wss://secret.example.com/ws?token=secret-token",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
    ...overrides,
  };
}

function project(overrides = {}) {
  return {
    projectId: "p-1",
    projectDisplayName: "repo",
    projectRootPath: "/e/ai-workspace/repo",
    projectKind: "git",
    ...overrides,
  };
}

function workspace(overrides = {}) {
  return {
    id: "ws-1",
    projectId: "p-1",
    projectDisplayName: "repo",
    projectRootPath: "/e/ai-workspace/repo",
    workspaceDirectory: "/e/ai-workspace/repo",
    name: "repo",
    title: null,
    workspaceKind: "checkout",
    projectKind: "git",
    status: "done",
    activityAt: null,
    archivingAt: null,
    ...overrides,
  };
}

function makeTool(settings) {
  return createListTargetProjectsTool({ getSettings: () => settings });
}

test("self query lists all registered projects including empty ones", async () => {
  const local = makeApi({
    projects: [
      project(),
      project({ projectId: "p-empty", projectDisplayName: "空项目", projectRootPath: "/e/ai-workspace/empty", projectKind: "directory" }),
    ],
    workspaces: [workspace()],
  });
  const { context, clientCalls } = makeContext({ local });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({}, context);
  assert.equal(result.isError, undefined);
  assert.deepEqual(clientCalls, []);
  const payload = result.structuredContent;
  assert.equal(payload.serverId, "srv-self");
  assert.equal(payload.isSelf, true);
  assert.equal(payload.projects.length, 2);
  const empty = payload.projects.find((p) => p.projectId === "p-empty");
  assert.deepEqual(empty.activeWorkspaces, []);
  const busy = payload.projects.find((p) => p.projectId === "p-1");
  assert.deepEqual(busy.activeWorkspaces, [{ workspaceId: "ws-1", title: "repo", cwd: "/e/ai-workspace/repo" }]);
  assert.deepEqual(JSON.parse(result.text), payload);
});

test("explicit self serverId queries locally without opening a remote client", async () => {
  const local = makeApi({ projects: [project()] });
  const { context, clientCalls } = makeContext({ local });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({ serverId: "srv-self" }, context);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.isSelf, true);
  assert.deepEqual(clientCalls, []);
});

test("remote online query uses the remote API and disposes it exactly once", async () => {
  const local = makeApi({ projects: [project({ projectId: "p-local-only" })] });
  const remote = makeApi({
    projects: [project({ projectId: "p-remote", projectRootPath: "E:\\ai-workspace\\repo" })],
    workspaces: [workspace({ projectId: "p-remote", workspaceDirectory: "E:\\ai-workspace\\repo" })],
  });
  const { context, clientCalls } = makeContext({
    local,
    hosts: [hostEntry()],
    remotes: { "srv-remote": remote },
  });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({ serverId: "srv-remote" }, context);
  assert.equal(result.isError, undefined);
  assert.deepEqual(clientCalls, ["srv-remote"]);
  assert.equal(result.structuredContent.serverId, "srv-remote");
  assert.equal(result.structuredContent.hostLabel, "win-worker");
  assert.equal(result.structuredContent.isSelf, false);
  assert.equal(result.structuredContent.projects.length, 1);
  assert.equal(result.structuredContent.projects[0].projectId, "p-remote");
  assert.equal(remote.state.disposed, 1);
  assert.equal(local.state.disposed, 0);
});

test("remote API is disposed even when the query fails", async () => {
  const local = makeApi();
  const remote = makeApi({ failProjects: true });
  const { context } = makeContext({ local, hosts: [hostEntry()], remotes: { "srv-remote": remote } });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({ serverId: "srv-remote" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /project list boom/);
  assert.equal(remote.state.disposed, 1);
});

test("internal and archiving workspaces are excluded from active lists", async () => {
  const local = makeApi({
    projects: [project()],
    workspaces: [
      workspace(),
      workspace({ id: "ws-internal", internal: true }),
      workspace({ id: "ws-archiving", archivingAt: "2026-01-01T00:00:00Z" }),
    ],
  });
  const { context } = makeContext({ local });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({}, context);
  const active = result.structuredContent.projects[0].activeWorkspaces;
  assert.deepEqual(active.map((w) => w.workspaceId), ["ws-1"]);
});

test("CHO-01 background workspaces: the double filters background entries like the real host and list_target_projects explicitly requests includeBackground: true", async () => {
  const local = makeApi({
    projects: [project()],
    workspaces: [
      workspace(),
      workspace({ id: "ws-bg", background: true, title: "后台活跃工作区" }),
      workspace({ id: "ws-bg-archiving", background: true, archivingAt: "2026-12-24T00:00:00.000Z" }),
    ],
  });
  const remote = makeApi({
    projects: [project({ projectId: "p-remote", projectRootPath: "E:\\repo" })],
    workspaces: [
      workspace({ id: "ws-remote", projectId: "p-remote", workspaceDirectory: "E:\\repo" }),
      workspace({ id: "ws-remote-bg", projectId: "p-remote", workspaceDirectory: "E:\\repo-bg", background: true, title: "远端后台活跃工作区" }),
    ],
  });
  const { context } = makeContext({ local, hosts: [hostEntry()], remotes: { "srv-remote": remote } });
  const tool = makeTool(makeSettings());

  const localResult = await tool.execute({}, context);
  assert.equal(localResult.isError, undefined);
  assert.deepEqual(localResult.structuredContent.projects[0].activeWorkspaces.map((w) => w.workspaceId), ["ws-1", "ws-bg"], "local active background workspace is listed; internal/archiving exclusions stay intact");
  assert.equal(localResult.structuredContent.projectlessWorkspaces.length, 0);
  assert.equal(local.state.workspaceListOptions.length, 1);
  assert.equal(local.state.workspaceListOptions[0].includeBackground, true, "local list request explicitly passes includeBackground: true");

  const remoteResult = await tool.execute({ serverId: "srv-remote" }, context);
  assert.equal(remoteResult.isError, undefined);
  assert.deepEqual(remoteResult.structuredContent.projects[0].activeWorkspaces.map((w) => w.workspaceId), ["ws-remote", "ws-remote-bg"], "remote active background workspace is listed through the same path");
  assert.equal(remote.state.workspaceListOptions.length, 1);
  assert.equal(remote.state.workspaceListOptions[0].includeBackground, true, "remote list request explicitly passes includeBackground: true");
  assert.equal(remote.state.disposed, 1);
});

test("workspace title and cwd fall back sensibly", async () => {
  const local = makeApi({
    projects: [project()],
    workspaces: [
      workspace({ id: "ws-titled", title: "自定义标题", workspaceDirectory: undefined, project: { checkout: { cwd: "/e/ai-workspace/repo/sub" } } }),
      workspace({ id: "ws-bare", title: null, workspaceDirectory: undefined }),
    ],
  });
  const { context } = makeContext({ local });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({}, context);
  const active = result.structuredContent.projects[0].activeWorkspaces;
  assert.equal(active[0].title, "自定义标题");
  assert.equal(active[0].cwd, "/e/ai-workspace/repo/sub");
  assert.equal(active[1].title, "repo");
  assert.equal(active[1].cwd, "/e/ai-workspace/repo");
});

test("configured controller fallback wins and matches registered project with normalized path", async () => {
  const local = makeApi({
    projects: [
      project({ projectId: "p-misc", projectDisplayName: "杂项", projectRootPath: "E:\\ai-workspace\\杂项" }),
      project(),
    ],
  });
  const { context } = makeContext({ local });
  // Case-insensitive matching follows the path's own Windows shape (CH-L4 rework), not the daemon platform.
  const tool = makeTool(makeSettings({ controllerFallbackProjectDir: "e:/AI-WORKSPACE/杂项/" }));
  const result = await tool.execute({}, context);
  assert.deepEqual(result.structuredContent.recommendedFallback, {
    source: "configured",
    path: "E:\\ai-workspace\\杂项",
    projectId: "p-misc",
    displayName: "杂项",
  });
});

test("configured controller fallback matching uses windows slash and case normalization", async () => {
  const local = makeApi({
    projects: [project({ projectId: "p-misc", projectDisplayName: "杂项", projectRootPath: "E:\\ai-workspace\\杂项" })],
  });
  const { context } = makeContext({ local });
  const tool = makeTool(makeSettings({ controllerFallbackProjectDir: "e:/ai-workspace/杂项/" }));
  const result = await tool.execute({}, context);
  assert.equal(result.structuredContent.recommendedFallback.source, "configured");
  assert.equal(result.structuredContent.recommendedFallback.projectId, "p-misc");
});

test("configured fallback not registered still returns configured with null projectId and a note", async () => {
  const local = makeApi({ projects: [project()] });
  const { context } = makeContext({ local });
  const tool = makeTool(makeSettings({ controllerFallbackProjectDir: "/e/ai-workspace/未登记" }));
  const result = await tool.execute({}, context);
  const fallback = result.structuredContent.recommendedFallback;
  assert.equal(fallback.source, "configured");
  assert.equal(fallback.path, "/e/ai-workspace/未登记");
  assert.equal(fallback.projectId, null);
  assert.equal(fallback.displayName, null);
  assert.match(fallback.note, /尚未登记/);
});

test("remote configured fallback comes from targetHosts settings", async () => {
  const local = makeApi();
  const remote = makeApi({
    projects: [project({ projectId: "p-misc", projectDisplayName: "杂项", projectRootPath: "E:\\ai-workspace\\杂项" })],
  });
  const { context } = makeContext({ local, hosts: [hostEntry()], remotes: { "srv-remote": remote } });
  const tool = makeTool(
    makeSettings({
      controllerFallbackProjectDir: "/e/should-not-apply",
      targetHosts: [
        { label: "win-worker", serverId: "srv-remote", os: "windows", hostname: "", dshPermissionNote: "", fallbackProjectDir: "E:\\ai-workspace\\杂项" },
      ],
    }),
  );
  const result = await tool.execute({ serverId: "srv-remote" }, context);
  assert.equal(result.structuredContent.recommendedFallback.source, "configured");
  assert.equal(result.structuredContent.recommendedFallback.projectId, "p-misc");
});

test("without configured fallback, registered misc project is matched by custom name", async () => {
  const local = makeApi({
    projects: [
      project(),
      project({ projectId: "p-misc", projectDisplayName: "misc-dir", projectCustomName: "杂项", projectRootPath: "/e/ai-workspace/other-name" }),
    ],
  });
  const { context } = makeContext({ local });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({}, context);
  assert.deepEqual(result.structuredContent.recommendedFallback, {
    source: "registered_misc",
    path: "/e/ai-workspace/other-name",
    projectId: "p-misc",
    displayName: "杂项",
  });
});

test("without configured fallback, registered misc project is matched by display name or path tail", async () => {
  const byDisplay = makeApi({
    projects: [project({ projectId: "p-misc", projectDisplayName: "杂项", projectRootPath: "/e/ai-workspace/other-name" })],
  });
  const tool = makeTool(makeSettings());
  const first = await tool.execute({}, makeContext({ local: byDisplay }).context);
  assert.equal(first.structuredContent.recommendedFallback.source, "registered_misc");
  assert.equal(first.structuredContent.recommendedFallback.projectId, "p-misc");

  const byTail = makeApi({
    projects: [project({ projectId: "p-tail", projectDisplayName: "whatever", projectRootPath: "E:\\ai-workspace\\杂项" })],
  });
  const second = await tool.execute({}, makeContext({ local: byTail }).context);
  assert.equal(second.structuredContent.recommendedFallback.source, "registered_misc");
  assert.equal(second.structuredContent.recommendedFallback.projectId, "p-tail");
});

test("no configured or registered misc returns none with guidance", async () => {
  const local = makeApi({ projects: [project()] });
  const { context } = makeContext({ local });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({}, context);
  const fallback = result.structuredContent.recommendedFallback;
  assert.equal(fallback.source, "none");
  assert.equal(fallback.path, null);
  assert.equal(fallback.projectId, null);
  assert.equal(fallback.displayName, null);
  assert.match(fallback.guidance, /请向用户确认目录/);
  assert.match(fallback.guidance, /切勿使用系统或临时目录/);
});

test("offline remote host returns isError with its status", async () => {
  const local = makeApi();
  const { context, clientCalls } = makeContext({ local, hosts: [hostEntry({ status: "offline" })] });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({ serverId: "srv-remote" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /offline/);
  assert.match(result.text, /不可用/);
  assert.deepEqual(clientCalls, []);
});

test("disabled remote host returns isError", async () => {
  const local = makeApi();
  const { context } = makeContext({ local, hosts: [hostEntry({ enabled: false, status: "disabled" })] });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({ serverId: "srv-remote" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /enabled=false/);
});

test("unregistered serverId returns isError", async () => {
  const local = makeApi();
  const { context } = makeContext({ local, hosts: [] });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({ serverId: "srv-unknown" }, context);
  assert.equal(result.isError, true);
  assert.match(result.text, /未在/);
  assert.match(result.text, /登记/);
});

test("output never leaks connection strings or credentials", async () => {
  const local = makeApi({ projects: [project()] });
  const remote = makeApi({ projects: [project({ projectId: "p-remote" })] });
  const { context } = makeContext({ local, hosts: [hostEntry()], remotes: { "srv-remote": remote } });
  const tool = makeTool(makeSettings());
  for (const input of [{}, { serverId: "srv-remote" }]) {
    const result = await tool.execute(input, context);
    assert.equal(result.text.includes("secret-connection-key"), false);
    assert.equal(result.text.includes("secret-token"), false);
    assert.equal(result.text.includes("wss://"), false);
  }
});

test("tool reads settings dynamically on every call", async () => {
  let settings = makeSettings();
  const tool = createListTargetProjectsTool({ getSettings: () => settings });
  const local = makeApi({
    projects: [project({ projectId: "p-misc", projectDisplayName: "杂项", projectRootPath: "/e/ai-workspace/杂项" })],
  });
  const { context } = makeContext({ local });
  const before = await tool.execute({}, context);
  assert.equal(before.structuredContent.recommendedFallback.source, "registered_misc");
  settings = makeSettings({ controllerFallbackProjectDir: "/e/ai-workspace/杂项" });
  const after = await tool.execute({}, context);
  assert.equal(after.structuredContent.recommendedFallback.source, "configured");
});

// ---- CH-L4 (rework): case folding follows the path's OWN shape, never the daemon platform ----
// The compared paths (configuredFallbackDir / projectRootPath) live on the TARGET host, which may
// differ from the daemon host. Windows-shaped paths (drive letter or UNC) fold case; POSIX paths
// keep it; a Windows-shaped and a POSIX-shaped path are never equal. process.platform is stubbed
// per test to prove the daemon platform cannot influence the outcome.

async function withDaemonPlatform(platform, fn) {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", { value: original, configurable: true });
  }
}

function posixCasePairApi() {
  return makeApi({
    projects: [
      project({ projectId: "p-upper", projectDisplayName: "A", projectRootPath: "/home/A/proj" }),
      project({ projectId: "p-lower", projectDisplayName: "a", projectRootPath: "/home/a/proj" }),
    ],
  });
}

function windowsCasePairApi() {
  return makeApi({
    projects: [
      project({ projectId: "p-upper", projectDisplayName: "A", projectRootPath: "E:\\home\\A\\proj" }),
      project({ projectId: "p-lower", projectDisplayName: "a", projectRootPath: "e:\\home\\a\\proj" }),
    ],
  });
}

test("CH-L4: POSIX target paths match only the exact-case project even on a win32 daemon", async () => {
  await withDaemonPlatform("win32", async () => {
    const { context } = makeContext({ local: posixCasePairApi() });
    const tool = makeTool(makeSettings({ controllerFallbackProjectDir: "/home/a/proj" }));
    const result = await tool.execute({}, context);
    assert.equal(result.structuredContent.recommendedFallback.source, "configured");
    assert.equal(result.structuredContent.recommendedFallback.projectId, "p-lower",
      "/home/a/proj must not match /home/A/proj: POSIX paths keep their case on any daemon");
  });
});

test("CH-L4: a differently-cased POSIX configured dir stays unregistered even on a win32 daemon", async () => {
  await withDaemonPlatform("win32", async () => {
    const { context } = makeContext({ local: posixCasePairApi() });
    const tool = makeTool(makeSettings({ controllerFallbackProjectDir: "/HOME/A/PROJ" }));
    const result = await tool.execute({}, context);
    const fallback = result.structuredContent.recommendedFallback;
    assert.equal(fallback.source, "configured");
    assert.equal(fallback.projectId, null, "POSIX matching must be case-sensitive");
    assert.match(fallback.note, /尚未登记/);
  });
});

test("CH-L4: Windows-shaped target paths match case-insensitively even on a linux daemon", async () => {
  await withDaemonPlatform("linux", async () => {
    const { context } = makeContext({ local: windowsCasePairApi() });
    const tool = makeTool(makeSettings({ controllerFallbackProjectDir: "E:/HOME/A/PROJ" }));
    const result = await tool.execute({}, context);
    assert.equal(result.structuredContent.recommendedFallback.source, "configured");
    assert.equal(result.structuredContent.recommendedFallback.projectId, "p-upper",
      "a Linux controller querying a Windows host must still fold Windows-path case (first match)");
  });
});

test("CH-L4: Windows-shaped misc fallback matches case-insensitively on a linux daemon", async () => {
  await withDaemonPlatform("linux", async () => {
    const local = makeApi({
      projects: [project({ projectId: "p-misc", projectDisplayName: "杂项", projectRootPath: "E:\\ai-workspace\\杂项" })],
    });
    const { context } = makeContext({ local });
    const tool = makeTool(makeSettings({ controllerFallbackProjectDir: "e:/ai-workspace/杂项/" }));
    const result = await tool.execute({}, context);
    assert.equal(result.structuredContent.recommendedFallback.projectId, "p-misc");
  });
});

test("CH-L4: UNC paths compare case-insensitively regardless of the daemon platform", async () => {
  await withDaemonPlatform("linux", async () => {
    const local = makeApi({
      projects: [project({ projectId: "p-unc", projectDisplayName: "share", projectRootPath: "\\\\server\\share\\杂项" })],
    });
    const { context } = makeContext({ local });
    const tool = makeTool(makeSettings({ controllerFallbackProjectDir: "//SERVER/share/杂项/" }));
    const result = await tool.execute({}, context);
    assert.equal(result.structuredContent.recommendedFallback.source, "configured");
    assert.equal(result.structuredContent.recommendedFallback.projectId, "p-unc");
  });
});

test("CH-L4: a Windows-shaped configured dir never matches a POSIX-shaped project path", async () => {
  await withDaemonPlatform("win32", async () => {
    const local = makeApi({
      projects: [project({ projectId: "p-posix", projectDisplayName: "杂项", projectRootPath: "/e/ai-workspace/杂项" })],
    });
    const { context } = makeContext({ local });
    const tool = makeTool(makeSettings({ controllerFallbackProjectDir: "E:\\ai-workspace\\杂项" }));
    const result = await tool.execute({}, context);
    const fallback = result.structuredContent.recommendedFallback;
    assert.equal(fallback.source, "configured");
    assert.equal(fallback.projectId, null, "different path shapes must never compare equal");
    assert.match(fallback.note, /尚未登记/);
  });
});

test("CH-L4: a POSIX-shaped configured dir never matches a Windows-shaped project path", async () => {
  await withDaemonPlatform("linux", async () => {
    const local = makeApi({
      projects: [project({ projectId: "p-win", projectDisplayName: "杂项", projectRootPath: "E:\\ai-workspace\\杂项" })],
    });
    const { context } = makeContext({ local });
    const tool = makeTool(makeSettings({ controllerFallbackProjectDir: "/e/ai-workspace/杂项" }));
    const result = await tool.execute({}, context);
    assert.equal(result.structuredContent.recommendedFallback.projectId, null);
  });
});

test("CH-L4: POSIX slash and trailing-slash normalization still applies on any daemon", async () => {
  await withDaemonPlatform("win32", async () => {
    const local = makeApi({
      projects: [project({ projectId: "p-misc", projectDisplayName: "杂项", projectRootPath: "/e/ai-workspace/杂项" })],
    });
    const { context } = makeContext({ local });
    const tool = makeTool(makeSettings({ controllerFallbackProjectDir: "/e/ai-workspace/杂项/" }));
    const result = await tool.execute({}, context);
    assert.equal(result.structuredContent.recommendedFallback.projectId, "p-misc");
  });
});

test("CH-L4: registered misc fallback by path tail uses the same shape normalization", async () => {
  await withDaemonPlatform("linux", async () => {
    const local = makeApi({
      projects: [project({ projectId: "p-tail", projectDisplayName: "whatever", projectRootPath: "E:\\ai-workspace\\杂项" })],
    });
    const { context } = makeContext({ local });
    const tool = makeTool(makeSettings());
    const result = await tool.execute({}, context);
    assert.equal(result.structuredContent.recommendedFallback.source, "registered_misc");
    assert.equal(result.structuredContent.recommendedFallback.projectId, "p-tail");
  });
});

// ---- v0.5.3: projectless workspaces (projectId null / absent project fields) ----
// Landed in Paseo 0.22.0, capability-gated opt-in (A-P1-1); the widened entry shape tolerates
// null/omitted project fields (SDK 0.22.1 already types projectId/projectRootPath nullable).

test("projectless workspaces are reported separately, never keyed into a project or dropped", async () => {
  const local = makeApi({
    projects: [project()],
    workspaces: [
      workspace(),
      workspace({
        id: "ws-free",
        projectId: null,
        project: null,
        projectRootPath: null,
        workspaceDirectory: "/e/ai-workspace/free",
        name: "free",
        title: "无项目工作区",
      }),
    ],
  });
  const { context } = makeContext({ local });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({}, context);
  assert.equal(result.isError, undefined);
  const payload = result.structuredContent;
  assert.deepEqual(payload.projects[0].activeWorkspaces, [
    { workspaceId: "ws-1", title: "repo", cwd: "/e/ai-workspace/repo" },
  ], "the projects structure stays fully backward compatible");
  assert.deepEqual(payload.projectlessWorkspaces, [
    { workspaceId: "ws-free", title: "无项目工作区", cwd: "/e/ai-workspace/free" },
  ]);
  assert.deepEqual(JSON.parse(result.text), payload);
});

test("a projectless workspace without any directory fields falls back to an empty cwd", async () => {
  const local = makeApi({
    projects: [],
    workspaces: [
      workspace({ id: "ws-bare", projectId: null, project: null, projectRootPath: null, workspaceDirectory: null, name: null, title: null }),
    ],
  });
  const { context } = makeContext({ local });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({}, context);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent.projectlessWorkspaces, [
    { workspaceId: "ws-bare", title: "ws-bare", cwd: "" },
  ]);
  assert.deepEqual(result.structuredContent.projects, []);
});

test("undefined projectId (older shape omitting the field) is also treated as projectless", async () => {
  const entry = workspace({ id: "ws-omit", workspaceDirectory: "/e/ai-workspace/omit" });
  delete entry.projectId;
  delete entry.projectRootPath;
  const local = makeApi({ projects: [project()], workspaces: [entry] });
  const { context } = makeContext({ local });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({}, context);
  assert.deepEqual(result.structuredContent.projectlessWorkspaces.map((w) => w.workspaceId), ["ws-omit"]);
  assert.deepEqual(result.structuredContent.projects[0].activeWorkspaces, []);
});

test("internal and archiving projectless workspaces stay excluded", async () => {
  const local = makeApi({
    projects: [],
    workspaces: [
      workspace({ id: "ws-internal", projectId: null, internal: true }),
      workspace({ id: "ws-archiving", projectId: null, archivingAt: "2026-12-14T00:00:00.000Z" }),
      workspace({ id: "ws-ok", projectId: null, workspaceDirectory: "/e/ai-workspace/ok" }),
    ],
  });
  const { context } = makeContext({ local });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({}, context);
  assert.deepEqual(result.structuredContent.projectlessWorkspaces.map((w) => w.workspaceId), ["ws-ok"]);
});

test("projectless workspaces on a remote host are reported and the client is disposed once", async () => {
  const local = makeApi({ projects: [] });
  const remote = makeApi({
    projects: [project({ projectId: "p-remote", projectRootPath: "E:\\ai-workspace\\repo" })],
    workspaces: [
      workspace({ projectId: "p-remote", workspaceDirectory: "E:\\ai-workspace\\repo" }),
      workspace({ id: "ws-remote-free", projectId: null, project: null, projectRootPath: null, workspaceDirectory: "E:\\ai-workspace\\free" }),
    ],
  });
  const { context } = makeContext({ local, hosts: [hostEntry()], remotes: { "srv-remote": remote } });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({ serverId: "srv-remote" }, context);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent.projectlessWorkspaces, [
    { workspaceId: "ws-remote-free", title: "repo", cwd: "E:\\ai-workspace\\free" },
  ]);
  assert.equal(remote.state.disposed, 1);
});

// ---- v0.5.6: a workspace whose projectId is absent from projects.list must not vanish ----

test("a workspace pointing at an orphan projectId is reported with the projectless ones", async () => {
  const local = makeApi({
    projects: [project()],
    workspaces: [
      workspace(),
      workspace({
        id: "ws-orphan",
        projectId: "p-gone",
        projectDisplayName: "gone",
        projectRootPath: "/e/ai-workspace/gone",
        workspaceDirectory: "/e/ai-workspace/gone",
        name: "gone",
        title: "已移除项目的工作区",
      }),
    ],
  });
  const { context } = makeContext({ local });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({}, context);
  assert.equal(result.isError, undefined);
  const payload = result.structuredContent;
  // The known project keeps only its own workspaces; the orphan never disappears from the listing.
  assert.deepEqual(payload.projects[0].activeWorkspaces, [
    { workspaceId: "ws-1", title: "repo", cwd: "/e/ai-workspace/repo" },
  ]);
  assert.deepEqual(payload.projectlessWorkspaces, [
    { workspaceId: "ws-orphan", title: "已移除项目的工作区", cwd: "/e/ai-workspace/gone", orphanProjectId: "p-gone" },
  ]);
  assert.deepEqual(JSON.parse(result.text), payload);
});

test("a genuinely projectless workspace keeps its shape without an orphanProjectId", async () => {
  const local = makeApi({
    projects: [project()],
    workspaces: [
      workspace({ id: "ws-free", projectId: null, project: null, projectRootPath: null, workspaceDirectory: "/e/ai-workspace/free" }),
      workspace({ id: "ws-orphan", projectId: "p-gone", workspaceDirectory: "/e/ai-workspace/gone" }),
    ],
  });
  const { context } = makeContext({ local });
  const tool = makeTool(makeSettings());
  const result = await tool.execute({}, context);
  assert.equal(result.isError, undefined);
  const [free, orphan] = result.structuredContent.projectlessWorkspaces;
  assert.equal(Object.hasOwn(free, "orphanProjectId"), false);
  assert.equal(orphan.orphanProjectId, "p-gone");
  assert.deepEqual(orphan, { workspaceId: "ws-orphan", title: "repo", cwd: "/e/ai-workspace/gone", orphanProjectId: "p-gone" });
});

// ---- A-P1-1 mitigation: honest capability-gating boundary (projectless landed in 0.22.0) ----

test("A-P1-1: the tool description states the projectless capability-gating boundary", () => {
  const tool = makeTool(makeSettings());
  assert.match(tool.description, /projectless_workspaces/);
  // Dispatch 100-B G1-08: projectless LANDED in 0.22.0 (capability opt-in); the description must
  // state the landed wording plus the plugin SDK upstream boundary, not the old "future feature".
  assert.match(tool.description, /自 Paseo 0\.22\.0 起落地/);
  assert.match(tool.description, /插件 SDK 连接未声明该能力（上游边界）/);
});

test("A-P1-1: an empty listing carries the capability-boundary warning instead of claiming no work", async () => {
  const local = makeApi({ projects: [], workspaces: [] });
  const { context } = makeContext({ local });
  const result = await makeTool(makeSettings()).execute({}, context);
  assert.equal(result.isError, undefined);
  const payload = result.structuredContent;
  assert.deepEqual(payload.projects, []);
  assert.deepEqual(payload.projectlessWorkspaces, []);
  assert.ok(Array.isArray(payload.warnings) && payload.warnings.length >= 1);
  assert.ok(payload.warnings.some((w) => /projectless_workspaces/.test(w)), "the boundary note names the gated capability");
  assert.deepEqual(JSON.parse(result.text), payload);
});

test("A-P1-1: a non-empty listing carries no capability warning", async () => {
  const local = makeApi({ projects: [project()], workspaces: [] });
  const { context } = makeContext({ local });
  const result = await makeTool(makeSettings()).execute({}, context);
  assert.equal(result.isError, undefined);
  assert.equal("warnings" in result.structuredContent, false);
});

test("G1-CHO-03: a remote dispose() rejection never escapes list_target_projects after a successful query", async () => {
  const local = makeApi();
  const remote = makeApi({ projects: [project()], workspaces: [workspace()] });
  remote.api.dispose = async () => {
    remote.state.disposed += 1;
    throw new Error("route closed during dispose");
  };
  const { context } = makeContext({ local, hosts: [hostEntry()], remotes: { "srv-remote": remote } });
  const result = await makeTool(makeSettings()).execute({ serverId: "srv-remote" }, context);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.projects.length, 1);
  assert.equal(remote.state.disposed, 1);
});
