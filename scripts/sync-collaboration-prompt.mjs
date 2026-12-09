#!/usr/bin/env node
import { readFile, writeFile, copyFile, rename, access, mkdir } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

function normalizePrompt(text) {
  return text.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim();
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const options = {
    source: path.join(os.homedir(), ".agent-evolver", "pack", "COLLABORATION.md"),
    paseoHome: process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"),
    dryRun: false,
    noReload: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--source" && i + 1 < argv.length) {
      options.source = argv[++i];
    } else if (arg === "--paseo-home" && i + 1 < argv.length) {
      options.paseoHome = argv[++i];
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--no-reload") {
      options.noReload = true;
    }
  }
  return options;
}

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function syncCollaborationPrompt(options, deps = {}) {
  const sourcePath = (options.source ?? path.join(os.homedir(), ".agent-evolver", "pack", "COLLABORATION.md"));
  const paseoHome = (options.paseoHome ?? process.env.PASEO_HOME) || path.join(os.homedir(), ".paseo");
  const configPath = path.join(paseoHome, "config.json");
  const dryRun = options.dryRun ?? false;
  const noReload = options.noReload ?? false;
  const reloadFn = options.reloadFn ?? defaultReloadFn;

  if (!(await fileExists(sourcePath))) {
    throw new Error(`source 文件不存在：${sourcePath}`);
  }
  const sourceText = normalizePrompt(await readFile(sourcePath, "utf8"));
  if (sourceText.length === 0) {
    throw new Error("source 文件为空或仅包含空白字符");
  }

  let cfg = {};
  if (await fileExists(configPath)) {
    cfg = JSON.parse(await readFile(configPath, "utf8"));
  }
  if (!cfg.daemon || typeof cfg.daemon !== "object") {
    cfg = { ...cfg, daemon: {} };
  }

  const before = normalizePrompt(
    typeof cfg.daemon.appendSystemPrompt === "string"
      ? cfg.daemon.appendSystemPrompt
      : Array.isArray(cfg.daemon.appendSystemPrompt)
        ? cfg.daemon.appendSystemPrompt.join("\n")
        : "",
  );
  const beforeLength = before.length;

  if (before === sourceText) {
    return {
      changed: false,
      dryRun,
      beforeLength,
      afterLength: beforeLength,
    };
  }

  if (dryRun) {
    return {
      changed: true,
      dryRun,
      beforeLength,
      afterLength: sourceText.length,
    };
  }

  await mkdir(paseoHome, { recursive: true });
  const configExists = await fileExists(configPath);
  let backupPath = null;
  if (configExists) {
    const now = new Date();
    const timestamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
    backupPath = `${configPath}.bak-${timestamp}`;
    await copyFile(configPath, backupPath);
  }

  cfg.daemon.appendSystemPrompt = sourceText;
  const tmpPath = `${configPath}.tmp-${Date.now()}`;
  await writeFile(tmpPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  await rename(tmpPath, configPath);

  let reloaded = false;
  if (!noReload) {
    reloaded = await reloadFn(paseoHome);
  }

  return {
    changed: true,
    dryRun,
    noReload,
    beforeLength,
    afterLength: sourceText.length,
    backupPath,
    reloaded,
  };
}

async function defaultReloadFn(paseoHome) {
  return new Promise((resolve) => {
    const child = spawn(
      "paseo",
      paseoHome ? ["--home", paseoHome, "reload"] : ["reload"],
      { stdio: "ignore", shell: process.platform === "win32" },
    );
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  try {
    const result = await syncCollaborationPrompt(args);
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.changed ? 0 : 0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
