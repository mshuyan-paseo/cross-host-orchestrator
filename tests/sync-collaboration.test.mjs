import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { writeFile, readFile, mkdir, rm, readdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { syncCollaborationPrompt } from "../scripts/sync-collaboration-prompt.mjs";

let tempDir;
let sourcePath;
let paseoHome;

beforeEach(async () => {
  tempDir = path.join(os.tmpdir(), `sync-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  sourcePath = path.join(tempDir, "COLLABORATION.md");
  paseoHome = path.join(tempDir, ".paseo");
  await mkdir(paseoHome, { recursive: true });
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
