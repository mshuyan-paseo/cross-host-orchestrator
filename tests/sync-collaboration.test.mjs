import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { writeFile, readFile, mkdir, rm, readdir, stat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import * as syncModule from "../scripts/sync-collaboration-prompt.mjs";

const { syncCollaborationPrompt } = syncModule;

let tempDir;
let sourcePath;
let paseoHome;

beforeEach(async () => {
  tempDir = path.join(os.tmpdir(), `sync-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  sourcePath = path.join(tempDir, "COLLABORATION.md");
  paseoHome = path.join(tempDir, ".paseo");
  await mkdir(paseoHome, { recursive: true });
});

afterEach(async () => {
  const dir = tempDir;
  tempDir = undefined;
  if (!dir) return;
  // 219-Z1-03：只清理本用例刚创建的那一个目录；rm 抛错或目录仍存在都必须让用例失败。
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await assert.rejects(
    stat(dir),
    (error) => error?.code === "ENOENT",
    `临时目录清理失败：用例结束后仍存在 ${dir}`,
  );
});

test("first update creates backup and keeps other fields", async () => {
  await writeFile(sourcePath, "# 协作原则\n\n1. 友好沟通。\n", "utf8");
  const configPath = path.join(paseoHome, "config.json");
  await writeFile(configPath, JSON.stringify({ daemon: { other: true } }), "utf8");

  const result = await syncCollaborationPrompt({
    source: sourcePath,
    paseoHome,
    noReload: true,
  });

  assert.equal(result.changed, true);
  assert.ok(result.backupPath);
  const updated = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(typeof updated.daemon.appendSystemPrompt, "string");
  const expectedString = "# 协作原则\n\n1. 友好沟通。";
  assert.equal(updated.daemon.appendSystemPrompt, expectedString);
  assert.equal(updated.daemon.other, true);
  const files = await readdir(paseoHome);
  assert.ok(files.some((f) => f.startsWith("config.json.bak-")));
});

test("second run is idempotent and does not create extra backup", async () => {
  await writeFile(sourcePath, "# 协作原则\n\n1. 友好沟通。\n", "utf8");
  const configPath = path.join(paseoHome, "config.json");
  await writeFile(configPath, JSON.stringify({ daemon: {} }), "utf8");

  await syncCollaborationPrompt({ source: sourcePath, paseoHome, noReload: true });
  const firstFiles = (await readdir(paseoHome)).filter((f) => f.startsWith("config.json.bak-"));

  const result = await syncCollaborationPrompt({ source: sourcePath, paseoHome, noReload: true });
  const secondFiles = (await readdir(paseoHome)).filter((f) => f.startsWith("config.json.bak-"));

  assert.equal(result.changed, false);
  assert.equal(secondFiles.length, firstFiles.length);
});

test("dry-run returns changed without modifying config", async () => {
  await writeFile(sourcePath, "# 协作原则\n", "utf8");
  const configPath = path.join(paseoHome, "config.json");
  await writeFile(configPath, JSON.stringify({ daemon: { appendSystemPrompt: "old" } }), "utf8");

  const result = await syncCollaborationPrompt({
    source: sourcePath,
    paseoHome,
    dryRun: true,
    noReload: true,
  });

  assert.equal(result.changed, true);
  assert.equal(result.dryRun, true);
  const cfg = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(cfg.daemon.appendSystemPrompt, "old");
});

test("empty source is rejected", async () => {
  await writeFile(sourcePath, "   \n", "utf8");
  await assert.rejects(
    async () => syncCollaborationPrompt({ source: sourcePath, paseoHome, noReload: true }),
    /为空/,
  );
});

test("a config.json whose root is not a JSON object is rejected without writing anything", async () => {
  await writeFile(sourcePath, "# 协作原则\n", "utf8");
  const configPath = path.join(paseoHome, "config.json");
  for (const [root, shape] of [['[{"daemon":{}}]', "数组"], ["null", "null"], ['"text"', "string"], ["42", "number"], ["true", "boolean"]]) {
    await writeFile(configPath, root, "utf8");
    for (const dryRun of [false, true]) {
      await assert.rejects(
        () => syncCollaborationPrompt({ source: sourcePath, paseoHome, noReload: true, dryRun }),
        (error) => {
          assert.match(error.message, /根必须是 JSON 对象/);
          assert.ok(error.message.includes(shape), error.message);
          assert.ok(error.message.includes(configPath), error.message);
          return true;
        },
      );
      // Neither the damaged file nor the directory may change: no rewrite, no backup, no temp file.
      assert.equal(await readFile(configPath, "utf8"), root);
      assert.deepEqual((await readdir(paseoHome)).sort(), ["config.json"]);
    }
  }
});

test("G1-11: a corrupt (non-JSON) config is rejected with a sanitized message that never quotes config content", async () => {
  await writeFile(sourcePath, "# 协作原则\n", "utf8");
  const configPath = path.join(paseoHome, "config.json");
  // Invalid JSON whose parse error would normally echo a fragment containing a secret-like value.
  const secretFragment = "api_key=SUPERSECRETVALUE1234567890abcdef";
  const damaged = `{"daemon":{ ${secretFragment} ,, broken`;
  await writeFile(configPath, damaged, "utf8");
  await assert.rejects(
    () => syncCollaborationPrompt({ source: sourcePath, paseoHome, noReload: true }),
    (error) => {
      assert.match(error.message, /不是合法 JSON/);
      assert.ok(error.message.includes(configPath), error.message);
      assert.ok(!error.message.includes(secretFragment), "must not echo config content");
      assert.ok(!error.message.includes("SUPERSECRETVALUE"), "must not leak the secret fragment");
      return true;
    },
  );
  assert.equal(await readFile(configPath, "utf8"), damaged);
  assert.deepEqual((await readdir(paseoHome)).sort(), ["config.json"]);
});

test("CLI exits 1 with a clear message for a non-object config root and leaves the file as is", async () => {
  await writeFile(sourcePath, "# CLI 测试\n", "utf8");
  const scriptPath = fileURLToPath(new URL("../scripts/sync-collaboration-prompt.mjs", import.meta.url));
  const configPath = path.join(paseoHome, "config.json");
  const damaged = '[{"daemon":{"appendSystemPrompt":"old"}}]';
  await writeFile(configPath, damaged, "utf8");
  const child = spawn(process.execPath, [scriptPath, "--source", sourcePath, "--paseo-home", paseoHome, "--no-reload"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => { stdout += data; });
  child.stderr.on("data", (data) => { stderr += data; });
  const exitCode = await new Promise((resolve) => { child.on("close", resolve); });
  assert.equal(exitCode, 1, `stdout: ${stdout}`);
  assert.equal(stdout, "");
  assert.match(stderr, /根必须是 JSON 对象，实际是数组/);
  assert.ok(stderr.includes(configPath));
  assert.equal(await readFile(configPath, "utf8"), damaged);
  assert.deepEqual((await readdir(paseoHome)).sort(), ["config.json"]);
});

test("an array-valued daemon section is rebuilt so the prompt is really persisted", async () => {
  await writeFile(sourcePath, "# 协作原则\n", "utf8");
  const configPath = path.join(paseoHome, "config.json");
  await writeFile(configPath, JSON.stringify({ keep: 1, daemon: ["damaged"] }), "utf8");

  const result = await syncCollaborationPrompt({ source: sourcePath, paseoHome, noReload: true });

  assert.equal(result.changed, true);
  const updated = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(updated.keep, 1);
  assert.deepEqual(updated.daemon, { appendSystemPrompt: "# 协作原则" });
});

test("CLI entry runs via subprocess", async () => {
  await writeFile(sourcePath, "# CLI 测试\n", "utf8");
  const scriptPath = fileURLToPath(new URL("../scripts/sync-collaboration-prompt.mjs", import.meta.url));
  const child = spawn(process.execPath, [scriptPath, "--dry-run", "--source", sourcePath, "--paseo-home", paseoHome, "--no-reload"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => { stdout += data; });
  child.stderr.on("data", (data) => { stderr += data; });
  const exitCode = await new Promise((resolve) => { child.on("close", resolve); });
  assert.equal(exitCode, 0, `stderr: ${stderr}`);
  const result = JSON.parse(stdout);
  assert.equal(result.changed, true);
  assert.equal(result.dryRun, true);
});

/** Stands in for `paseo`: records how it was spawned, then exits with the given code. */
function fakeSpawn(calls, code = 0) {
  return (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", code));
    return child;
  };
}

test("on Windows a --home path with spaces reaches the reload shell as one quoted argument", async () => {
  await writeFile(sourcePath, "# 协作原则\n", "utf8");
  paseoHome = path.join(tempDir, "John Doe", ".paseo");
  const calls = [];
  const result = await syncCollaborationPrompt(
    { source: sourcePath, paseoHome },
    { spawnFn: fakeSpawn(calls), platform: "win32" },
  );

  assert.equal(result.changed, true, "the config is written whatever the reload does");
  assert.equal(result.reloaded, true);
  assert.equal(JSON.parse(await readFile(path.join(paseoHome, "config.json"), "utf8")).daemon.appendSystemPrompt, "# 协作原则");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "paseo");
  assert.deepEqual(calls[0].args, ["--home", `"${paseoHome}"`, "reload"], "the path is passed as one argument");
  assert.equal(calls[0].options.shell, true);
});

test("the Windows reload argument quoting follows the cmd.exe and Windows argv rules on every host", async () => {
  // The platform is injected, so these cases run on Linux and macOS too.
  const cases = [
    // Nothing for cmd.exe or the argv parser to trip over: left as it is.
    ["C:\\Users\\micah44\\.paseo", "C:\\Users\\micah44\\.paseo"],
    // A space would end the argument.
    ["C:\\Users\\John Doe\\.paseo", "\"C:\\Users\\John Doe\\.paseo\""],
    // A backslash right before the closing quote would escape that quote.
    ["C:\\Users\\John Doe\\.paseo\\", "\"C:\\Users\\John Doe\\.paseo\\\\\""],
    // A quote inside the value is escaped, and the backslashes before it doubled.
    ["C:\\Users\\John \"JD\" Doe\\.paseo", "\"C:\\Users\\John \\\"JD\\\" Doe\\.paseo\""],
    // A trailing backslash is only special once the value is quoted; on its own it is passed as it is.
    ["C:\\Users\\JD\\.paseo\\", "C:\\Users\\JD\\.paseo\\"],
    // cmd.exe metacharacters are literal inside the quotes.
    ["C:\\Users\\a&b\\.paseo", "\"C:\\Users\\a&b\\.paseo\""],
    // A directory whose name is a space still occupies one argument.
    [" ", "\" \""],
  ];
  for (const [paseoHome, expected] of cases) {
    const calls = [];
    const reloaded = await syncModule.defaultReloadFn(paseoHome, { spawnFn: fakeSpawn(calls), platform: "win32" });
    assert.equal(reloaded, true, paseoHome);
    assert.deepEqual(calls[0].args, ["--home", expected, "reload"]);
    assert.equal(calls[0].options.shell, true);
  }
});

test("outside Windows the reload is spawned directly and the path is not quoted", async () => {
  const calls = [];
  const reloaded = await syncModule.defaultReloadFn("/home/john doe/.paseo", { spawnFn: fakeSpawn(calls), platform: "linux" });
  assert.equal(reloaded, true);
  assert.deepEqual(calls[0].args, ["--home", "/home/john doe/.paseo", "reload"], "no shell means no quoting");
  assert.equal(calls[0].options.shell, false);
  // No home given means the CLI uses its own default: no --home argument at all.
  await syncModule.defaultReloadFn("", { spawnFn: fakeSpawn(calls), platform: "linux" });
  assert.deepEqual(calls[1].args, ["reload"]);
});

test("a reload that cannot start or exits non-zero is still reported as not reloaded", async () => {
  const failing = (command, args) => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("error", new Error("spawn paseo ENOENT")));
    return child;
  };
  assert.equal(await syncModule.defaultReloadFn("C:\\John Doe\\.paseo", { spawnFn: failing, platform: "win32" }), false);
  const calls = [];
  assert.equal(await syncModule.defaultReloadFn("C:\\John Doe\\.paseo", { spawnFn: fakeSpawn(calls, 1), platform: "win32" }), false);

  await writeFile(sourcePath, "# 协作原则\n", "utf8");
  const result = await syncCollaborationPrompt(
    { source: sourcePath, paseoHome },
    { spawnFn: fakeSpawn(calls, 1), platform: "win32" },
  );
  assert.equal(result.changed, true, "the written config is reported as changed");
  assert.equal(result.reloaded, false);
});
