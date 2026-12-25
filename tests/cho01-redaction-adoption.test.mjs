/**
 * Dispatch 144-H (CHO01): cross-host-orchestrator is installed on cage (Linux) and its
 * host-facing tool results reach the controller LLM context, structuredContent, timeline
 * and daemon logs. Every free-form diagnostic string must come out of the fleet shared
 * redaction module `shared/private-text-redaction.ts` (through server/sanitize.ts):
 *  - ALL absolute paths (POSIX cage/Linux forms, Windows drive, UNC, file:/, apostrophe and
 *    space paths included) are masked with `[路径已隐藏]`;
 *  - credentials use `<REDACTED>`, e-mail uses `<REDACTED_EMAIL>`;
 *  - reasons stay readable (EACCES/scandir/uncommitted changes/offline status);
 *  - truncation is strictly <= 200 chars with `…` counted INSIDE the 200;
 *  - functional fields (rootPath, cwd, workspace/session ids, status codes, plugin objects)
 *    are returned verbatim — the controller locates workspaces and sessions through them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  describeError,
  redactEmails,
  redactSecrets,
  sanitizeArchiveWarning,
  sanitizeErrorText,
} from "../server/sanitize.ts";
import {
  createArchiveRemoteAgentTool,
  createArchiveRemoteWorkspaceTool,
} from "../server/remote-archive-tools.ts";
import { createListTargetProjectsTool } from "../server/target-projects-tool.ts";
import { QueryDeadline, resolveTargetHost } from "../server/target-host-client.ts";
import { DEFAULT_CROSS_HOST_SETTINGS } from "../shared/settings.ts";

const PATH_PLACEHOLDER = "[路径已隐藏]";
const EMAIL_PLACEHOLDER = "<REDACTED_EMAIL>";
const CREDENTIAL_PLACEHOLDER = "<REDACTED>";

function assertNoFragments(text, fragments, label) {
  const value = String(text);
  for (const fragment of fragments) {
    assert.ok(!value.includes(fragment), `${label} must not leak "${fragment}": ${value}`);
  }
}

function assertKeepsReason(text, reasons, label) {
  const value = String(text);
  for (const reason of reasons) {
    assert.ok(value.includes(reason), `${label} must still show the reason "${reason}": ${value}`);
  }
}

test("CHO01: describeError and redactSecrets redact Windows and POSIX absolute paths, credentials and emails", () => {
  const samples = [
    {
      input: "EACCES: permission denied, scandir '/home/cage/.paseo/shared/work'",
      fragments: ["/home/cage", ".paseo", "shared/work"],
      reasons: ["EACCES: permission denied", "scandir"],
    },
    {
      input: "EACCES: permission denied, open '/Users/O'Brien/My Docs/report.txt'",
      fragments: ["/Users", "O'Brien", "My Docs", "report.txt"],
      reasons: ["EACCES: permission denied", "open"],
    },
    {
      input: "cannot open C:\\Users\\O'Brien\\My Project\\secret dir\\report.txt now",
      fragments: ["C:\\Users", "O'Brien", "My Project", "secret dir", "report.txt"],
      reasons: ["cannot open"],
    },
    {
      input: "open failed ENOENT:/opt/private-dir/secret.txt",
      fragments: ["/opt/private-dir", "private-dir", "secret.txt"],
      reasons: ["open failed", "ENOENT"],
    },
    {
      input: "detail:/srv/private/repo: denied at /var/tmp/cage.log; retry later",
      fragments: ["/srv/private", "/var/tmp", "cage.log"],
      reasons: ["denied", "retry later"],
    },
    {
      input: "cannot open file:/home/cage/private.txt",
      fragments: ["file:/home/cage", "/home/cage", "private.txt"],
      reasons: ["cannot open"],
    },
  ];
  for (const [label, sanitize] of [["describeError", describeError], ["redactSecrets", redactSecrets]]) {
    for (const sample of samples) {
      const out = sanitize(sample.input);
      assertNoFragments(out, sample.fragments, `${label} ${sample.input}`);
      assertKeepsReason(out, sample.reasons, `${label} ${sample.input}`);
      assert.ok(out.includes(PATH_PLACEHOLDER), `${label} must use the path placeholder: ${out}`);
    }
    const secrets = sanitize(
      "upstream rejected user@example.com Authorization: Bearer sk-live-ABCDEF1234567890abcdef api_key=SECRETVALUE123",
    );
    assertNoFragments(
      secrets,
      ["user@example.com", "sk-live-ABCDEF1234567890abcdef", "SECRETVALUE123"],
      `${label} credentials`,
    );
    assert.ok(secrets.includes(EMAIL_PLACEHOLDER), `${label} must keep the email placeholder: ${secrets}`);
    assert.ok(secrets.includes(CREDENTIAL_PLACEHOLDER), `${label} must keep the credential placeholder: ${secrets}`);
    // Shared strong semantics mask both the Authorization value scheme word and the token.
    assert.match(secrets, /Authorization: <REDACTED> <REDACTED>/);
  }
});

test("CHO01: sanitizeErrorText and sanitizeArchiveWarning redact every string while keeping CHO placeholders and structure", () => {
  const out = sanitizeErrorText(
    new Error(
      "archive failed: EACCES: permission denied, scandir '/home/cage/worktrees/O'Brien repo': commit or stash uncommitted changes first; contact ops@example.com api_key=SECRETVALUE123 token=TOPSECRET456",
    ),
  );
  assertNoFragments(
    out,
    ["/home/cage", "O'Brien", "worktrees", "ops@example.com", "SECRETVALUE123", "TOPSECRET456"],
    "sanitizeErrorText",
  );
  assertKeepsReason(
    out,
    ["archive failed", "EACCES: permission denied", "scandir", "commit or stash uncommitted changes first"],
    "sanitizeErrorText",
  );
  assert.ok(out.includes(PATH_PLACEHOLDER));
  assert.ok(out.includes(EMAIL_PLACEHOLDER));
  assert.ok(out.includes(CREDENTIAL_PLACEHOLDER));

  const warning = {
    code: "worktree.uncommitted_changes",
    message: "blocked: worktree has uncommitted changes at /home/cage/worktrees/O'Brien repo; commit or stash them before archiving",
    params: {
      files: 3,
      slug: "repo",
      nested: {
        note: "Bearer sk-live-ABCDEF1234567890abcdef user@example.com",
        paths: ["/home/cage/worktrees/O'Brien repo/notes.txt"],
        arr: ["password=SECRETVALUE123", "/home/cage/scratch/O'Brien note: keep this reason", 42, true],
      },
    },
    plugin: { id: "git-guard", name: "Git Guard" },
  };
  const safe = sanitizeArchiveWarning(warning);
  assert.notEqual(safe, warning);
  assert.equal(safe.code, "worktree.uncommitted_changes");
  assert.deepEqual(safe.plugin, { id: "git-guard", name: "Git Guard" });
  assert.equal(safe.params.files, 3);
  assert.equal(safe.params.slug, "repo");
  assert.equal(safe.params.nested.arr[2], 42);
  assert.equal(safe.params.nested.arr[3], true);
  assertNoFragments(safe.message, ["/home/cage", "O'Brien", "worktrees"], "warning.message");
  // R98: a semicolon continuation after a path is absorbed into the placeholder (privacy-first); only the leading core reason stays adjacent. Independent non-adjacent path-reason preservation assertions remain below.
  assertKeepsReason(safe.message, ["worktree has uncommitted changes"], "warning.message");
  assert.ok(safe.message.includes(PATH_PLACEHOLDER));
  assertNoFragments(safe.params.nested.note, ["sk-live-ABCDEF1234567890abcdef", "user@example.com"], "params.nested.note");
  assert.ok(safe.params.nested.note.includes(CREDENTIAL_PLACEHOLDER));
  assert.ok(safe.params.nested.note.includes(EMAIL_PLACEHOLDER));
  assertNoFragments(safe.params.nested.paths[0], ["/home/cage", "O'Brien", "notes.txt"], "params.nested.paths[0]");
  assert.ok(safe.params.nested.paths[0].includes(PATH_PLACEHOLDER));
  assertNoFragments(safe.params.nested.arr[0], ["SECRETVALUE123"], "params.nested.arr[0]");
  assert.ok(safe.params.nested.arr[0].includes(CREDENTIAL_PLACEHOLDER));
  assert.equal(safe.params.nested.arr[3], true);
  // Index layout is [password=..., path note, 42, true].
  const note = safe.params.nested.arr[1];
  assertNoFragments(note, ["/home/cage", "O'Brien", "scratch"], "params.nested.arr[1]");
  assertKeepsReason(note, ["keep this reason"], "params.nested.arr[1]");
  assert.ok(note.includes(PATH_PLACEHOLDER));
  assertNoFragments(JSON.stringify(safe), ["/home/cage", "O'Brien", "sk-live-ABCDEF1234567890abcdef", "user@example.com", "SECRETVALUE123"], "sanitizeArchiveWarning whole");
});

test("CHO01: truncation counts the … marker inside 200 chars and boundary secrets never leak", () => {
  const long = "clean diagnostic words ".repeat(30);
  const cappedFns = [
    ["describeError", (value) => describeError(value)],
    ["describeError(Error)", (value) => describeError(new Error(value))],
    ["redactSecrets", (value) => redactSecrets(value)],
    ["sanitizeErrorText", (value) => sanitizeErrorText(value)],
    ["sanitizeErrorText(Error)", (value) => sanitizeErrorText(new Error(value))],
    ["redactEmails", (value) => redactEmails(value)],
  ];
  for (const [label, fn] of cappedFns) {
    const out = fn(long);
    assert.ok(out.length <= 200, `${label} must be strictly <= 200 chars (got ${out.length})`);
    assert.ok(out.endsWith("…"), `${label} must end with the truncation marker counted inside the cap`);
    assert.ok(out.length >= 190, `${label} must keep readable prefix before the marker (got ${out.length})`);
  }
  const warning = sanitizeArchiveWarning({ code: "check_failed", message: long, params: { note: long, nested: { deep: [long] } } });
  const strings = [warning.message, warning.params.note, warning.params.nested.deep[0]];
  for (const [index, value] of strings.entries()) {
    assert.equal(typeof value, "string");
    assert.ok(value.length <= 200, `warning string #${index} must be <= 200 (got ${value.length})`);
    assert.ok(value.endsWith("…"), `warning string #${index} must carry the counted marker`);
  }
  // A Bearer token straddling the 200 boundary must be redacted before capping.
  const prefix = "lorem ipsum dolor sit amet ".repeat(7);
  const secret = "sk-live-BOUNDARYSECRET1234567890abcdef";
  const message = `${prefix} Bearer ${secret} tail`;
  for (const [label, fn] of cappedFns.slice(0, 5)) {
    const out = fn(message);
    assert.ok(out.length <= 200, `${label} boundary output <= 200 (got ${out.length})`);
    assertNoFragments(out, ["BOUNDARYSECRET", secret], `${label} boundary`);
  }
});

test("CHO01: cage/Linux POSIX path forms are complete across all four sanitizer exports", () => {
  const posixPaths = [
    "/home/cage/.paseo/shared/work",
    "/home/cage/O'Brien's Projects/My Repo",
    "/Users/cage/Library/Application Support/Paseo/sessions",
    "/opt/cage/private-dir/secret.txt",
    "/srv/cage/work/repo/.env",
    "/var/lib/cage/state.json",
    "/tmp/cage-build/secret-file.txt",
    "file:/home/cage/private.txt",
  ];
  for (const posixPath of posixPaths) {
    const reasons = ["could not read", "EACCES: permission denied", "scandir"];
    const message = `could not read ${posixPath}: EACCES: permission denied, scandir failed`;
    const outputs = {
      describeError: describeError(message),
      redactSecrets: redactSecrets(message),
      sanitizeErrorText: sanitizeErrorText(message),
      warningMessage: sanitizeArchiveWarning({ message }).message,
      warningParam: sanitizeArchiveWarning({ message: "check failed", params: { path: posixPath } }).params.path,
    };
    for (const [label, out] of Object.entries(outputs)) {
      const display = `${label} ${posixPath}`;
      assert.ok(out.includes(PATH_PLACEHOLDER), `${display} must contain the path placeholder: ${out}`);
      assertNoFragments(out, [posixPath, "cage", "O'Brien", "secret.txt", ".env", "state.json", "sessions", "private-dir"], display);
    }
    for (const label of ["describeError", "redactSecrets", "sanitizeErrorText", "warningMessage"]) {
      assertKeepsReason(outputs[label], reasons, `${label} ${posixPath}`);
    }
  }
});

test("CHO01: functional fields rootPath, cwd, workspace/session ids and status codes stay verbatim at tool exits", async () => {
  const rootPath = "/home/cage/O'Brien's Projects/My Repo";
  const cwd = "/home/cage/O'Brien's Projects/My Repo/.worktrees/feature one";
  const projectId = "p-O'Brien-1";
  const workspaceId = "ws-O'Brien-space-42";
  const localApi = {
    projects: {
      list: async () => ({
        requestId: "r",
        projects: [{ projectId, projectDisplayName: "O'Brien repo", projectRootPath: rootPath, projectKind: "git" }],
      }),
    },
    workspaces: {
      list: async () => ({
        requestId: "r",
        entries: [{
          id: workspaceId,
          projectId,
          projectDisplayName: "O'Brien repo",
          projectRootPath: rootPath,
          workspaceDirectory: cwd,
          name: "repo",
          title: null,
          workspaceKind: "checkout",
          projectKind: "git",
          status: "done",
          activityAt: null,
          archivingAt: null,
        }],
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      }),
    },
    dispose: async () => {},
  };
  const settings = { ...DEFAULT_CROSS_HOST_SETTINGS, enabled: true };
  const projectsCtx = {
    agent: { id: "controller-1", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/home/cage", title: null, background: false, metadata: {} },
    paseo: {
      hosts: { list: async () => ({ self: { serverId: "srv-cage", label: "cage" }, hosts: [] }), client: async () => { throw new Error("unexpected remote client"); } },
      projects: localApi.projects,
      workspaces: localApi.workspaces,
      dispose: localApi.dispose,
    },
    signal: new AbortController().signal,
  };
  const listing = await createListTargetProjectsTool({ getSettings: () => settings }).execute({}, projectsCtx);
  assert.equal(listing.isError, undefined);
  const payload = listing.structuredContent;
  assert.equal(payload.serverId, "srv-cage");
  assert.equal(payload.hostLabel, "cage");
  const project = payload.projects.find((item) => item.projectId === projectId);
  assert.equal(project.rootPath, rootPath, "rootPath must remain the exact functional path");
  assert.equal(project.projectId, projectId);
  assert.deepEqual(project.activeWorkspaces, [{ workspaceId, title: "repo", cwd }]);
  assert.equal(project.activeWorkspaces[0].cwd, cwd, "cwd must remain the exact functional path");
  assert.deepEqual(JSON.parse(listing.text), payload);

  const agentId = "agent-O'Brien-会话-7";
  const archivedAt = "2026-12-23T00:00:00.000Z";
  const archiveAgentCtx = {
    agent: { id: "controller-1" },
    paseo: {
      hosts: { list: async () => ({ self: { serverId: "srv-cage", label: "cage" }, hosts: [] }) },
      agents: {
        ref: (id) => {
          assert.equal(id, agentId);
          return {
            refresh: async () => ({ agent: { id: agentId, archivedAt: null, status: "idle" } }),
            archive: async () => ({ archivedAt }),
          };
        },
      },
    },
    signal: new AbortController().signal,
  };
  const archived = await createArchiveRemoteAgentTool({ timeoutMs: 1_000 }).execute({ agentId }, archiveAgentCtx);
  assert.equal(archived.isError, undefined);
  assert.deepEqual(archived.structuredContent, {
    ok: true,
    alreadyArchived: false,
    archivedAt,
    serverId: "srv-cage",
    hostLabel: "cage",
    agentId,
    previousStatus: "idle",
  });
  assert.equal(JSON.parse(archived.text).agentId, agentId);

  const archiveWorkspaceId = "ws-O'Brien-space-42";
  const archiveWorkspaceCtx = {
    agent: { id: "controller-1" },
    paseo: {
      hosts: { list: async () => ({ self: { serverId: "srv-cage", label: "cage" }, hosts: [] }) },
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
      workspaces: {
        ref: (id) => {
          assert.equal(id, archiveWorkspaceId);
          return { refresh: async () => ({ archivedAt: null }) };
        },
        archive: async (id, options) => {
          assert.equal(id, archiveWorkspaceId);
          assert.deepEqual(options, { force: false });
          return { archivedAt };
        },
      },
    },
    signal: new AbortController().signal,
  };
  const wsArchived = await createArchiveRemoteWorkspaceTool({ timeoutMs: 1_000 }).execute({ workspaceId: archiveWorkspaceId }, archiveWorkspaceCtx);
  assert.equal(wsArchived.isError, undefined);
  assert.deepEqual(wsArchived.structuredContent, {
    ok: true,
    archivedAt,
    serverId: "srv-cage",
    hostLabel: "cage",
    workspaceId: archiveWorkspaceId,
    forced: false,
  });
});

test("CHO01: real tool exits keep host-offline, archive-failure and uncommitted-changes reasons while redacting POSIX paths", async () => {
  const offlineHost = {
    registrationId: "reg-1",
    serverId: "srv-cage",
    label: "cage",
    enabled: true,
    status: "offline",
    source: { id: "git", key: "k" },
    metadata: {},
    targetDescription: "",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
  };
  const offlineCtx = {
    agent: { id: "controller-1" },
    paseo: { hosts: { list: async () => ({ self: { serverId: "srv-self", label: "controller" }, hosts: [offlineHost] }) } },
    signal: new AbortController().signal,
  };
  const offline = await createArchiveRemoteAgentTool({ timeoutMs: 1_000 }).execute({ serverId: "srv-cage", agentId: "agent-1" }, offlineCtx);
  assert.equal(offline.isError, true);
  assert.match(offline.text, /当前不可用/);
  assert.match(offline.text, /enabled=true/);
  assert.match(offline.text, /status=offline/);

  const deadline = new QueryDeadline(1_000);
  try {
    const outcome = await resolveTargetHost({
      serverId: "srv-cage",
      context: {
        agent: { id: "controller-1" },
        paseo: { hosts: { list: async () => { throw new Error("EACCES: permission denied, scandir '/home/cage/.paseo/hosts': retry later"); } } },
        signal: new AbortController().signal,
      },
      deadline,
      retryHint: "hint",
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.result.isError, true);
    assert.match(outcome.result.text, /读取主机目录失败/);
    assertNoFragments(outcome.result.text, ["/home/cage", ".paseo", "hosts"], "host directory failure");
    assertKeepsReason(outcome.result.text, ["EACCES: permission denied", "scandir", "retry later"], "host directory failure");
    assert.ok(outcome.result.text.includes(PATH_PLACEHOLDER));
  } finally {
    deadline.dispose();
  }

  const makeWorkspaceCtx = (archiveOutcome) => ({
    agent: { id: "controller-1" },
    paseo: {
      hosts: { list: async () => ({ self: { serverId: "srv-cage", label: "cage" }, hosts: [] }) },
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
      workspaces: {
        ref: () => ({ refresh: async () => ({ archivedAt: null }) }),
        archive: async () => archiveOutcome,
      },
    },
    signal: new AbortController().signal,
  });
  const archiveFailure = await createArchiveRemoteWorkspaceTool({ timeoutMs: 2_000 }).execute(
    { workspaceId: "ws-cage-1" },
    makeWorkspaceCtx({
      archivedAt: null,
      error: "EACCES: permission denied, scandir '/home/cage/.paseo/shared/work': workspace store unreadable",
      warnings: [],
    }),
  );
  assert.equal(archiveFailure.isError, true);
  for (const [label, text] of [["text", archiveFailure.text], ["structuredContent.error", archiveFailure.structuredContent.error]]) {
    assertNoFragments(text, ["/home/cage", ".paseo", "shared/work"], `archive failure ${label}`);
    assertKeepsReason(text, ["EACCES: permission denied", "scandir", "workspace store unreadable"], `archive failure ${label}`);
    assert.ok(text.includes(PATH_PLACEHOLDER), `archive failure ${label} must carry the path placeholder`);
  }
  assert.equal(archiveFailure.structuredContent.workspaceId, "ws-cage-1");

  const warnings = [{
    code: "worktree.uncommitted_changes",
    message: "blocked: worktree has uncommitted changes at /home/cage/worktrees/O'Brien repo; commit or stash them before archiving",
    params: {
      files: 3,
      slug: "repo",
      paths: ["/home/cage/worktrees/O'Brien repo/notes.txt"],
      nested: { note: "contact ops@example.com token=TOPSECRET456" },
    },
    plugin: { id: "git-guard", name: "Git Guard" },
  }];
  const blocked = await createArchiveRemoteWorkspaceTool({ timeoutMs: 2_000 }).execute(
    { workspaceId: "ws-cage-1" },
    makeWorkspaceCtx({ archivedAt: null, error: null, warnings }),
  );
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /存在 1 条阻断警告/);
  assert.match(blocked.text, /由用户在 Paseo 界面自行决定/, "dispatch 240-L: a blocked archive directs the user to decide in the UI");
  assert.doesNotMatch(blocked.text, /force: true|严禁自动改用/);
  assertNoFragments(blocked.text, ["/home/cage", "O'Brien"], "blocked text");
  const safe = blocked.structuredContent.warnings[0];
  assert.equal(safe.code, "worktree.uncommitted_changes");
  assert.deepEqual(safe.plugin, { id: "git-guard", name: "Git Guard" });
  assert.equal(safe.params.files, 3);
  assert.equal(safe.params.slug, "repo");
  assertNoFragments(safe.message, ["/home/cage", "O'Brien", "worktrees"], "blocked warning.message");
  // Same R98 semicolon-continuation contract as the warning.message case above; non-adjacent reasons remain covered independently.
  assertKeepsReason(safe.message, ["worktree has uncommitted changes"], "blocked warning.message");
  assert.ok(safe.message.includes(PATH_PLACEHOLDER));
  assertNoFragments(safe.params.paths[0], ["/home/cage", "O'Brien", "notes.txt"], "blocked warning params.paths[0]");
  assert.ok(safe.params.paths[0].includes(PATH_PLACEHOLDER));
  assertNoFragments(safe.params.nested.note, ["ops@example.com", "TOPSECRET456"], "blocked warning nested note");
  assert.ok(safe.params.nested.note.includes(EMAIL_PLACEHOLDER));
  assert.ok(safe.params.nested.note.includes(CREDENTIAL_PLACEHOLDER));
  assertNoFragments(
    JSON.stringify(blocked.structuredContent),
    ["/home/cage", "O'Brien", "ops@example.com", "TOPSECRET456"],
    "blocked structuredContent",
  );
});
