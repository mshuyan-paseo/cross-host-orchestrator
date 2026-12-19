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

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Describes a JSON value's shape for the "not an object" error; never echoes the file content. */
function describeJsonShape(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "数组";
  return typeof value === "object" ? "对象" : `${typeof value} 类型的值`;
}

/**
 * Writes the collaboration prompt into the daemon config and reloads that daemon.
 * `deps` carries what the tests inject: `spawnFn` and `platform` for the default reload.
 */
export async function syncCollaborationPrompt(options, deps = {}) {
  const sourcePath = (options.source ?? path.join(os.homedir(), ".agent-evolver", "pack", "COLLABORATION.md"));
  const paseoHome = (options.paseoHome ?? process.env.PASEO_HOME) || path.join(os.homedir(), ".paseo");
  const configPath = path.join(paseoHome, "config.json");
  const dryRun = options.dryRun ?? false;
  const noReload = options.noReload ?? false;
  const reloadFn = options.reloadFn ?? ((home) => defaultReloadFn(home, deps));

  if (!(await fileExists(sourcePath))) {
    throw new Error(`source 文件不存在：${sourcePath}`);
  }
  const sourceText = normalizePrompt(await readFile(sourcePath, "utf8"));
  if (sourceText.length === 0) {
    throw new Error("source 文件为空或仅包含空白字符");
  }

  let cfg = {};
  if (await fileExists(configPath)) {
    const rawConfig = await readFile(configPath, "utf8");
    // Dispatch 51-A G1-11: a JSON.parse SyntaxError echoes a fragment of the offending text, which
    // could leak config content (potentially sensitive) into stderr. Catch it separately and throw a
    // sanitized message that names the file but never quotes its contents.
    try {
      cfg = JSON.parse(rawConfig);
    } catch {
      throw new Error(
        `${configPath} 不是合法 JSON；为避免改坏已有配置，已停止且未写入任何文件，请先手工检查或用 .bak 备份恢复。`,
      );
    }
    // A damaged file must be repaired by hand; spreading an array would turn it into a
    // different kind of damaged config, and a non-object root cannot hold daemon at all.
    if (!isPlainObject(cfg)) {
      throw new Error(
        `${configPath} 的根必须是 JSON 对象，实际是${describeJsonShape(cfg)}；为避免改坏已有配置，已停止且未写入任何文件，请先手工检查或用 .bak 备份恢复。`,
      );
    }
  }
  if (!isPlainObject(cfg.daemon)) {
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

/**
 * Quotes one argument for the Windows shell. With `shell: true` Node only joins the arguments
 * with spaces, so a value such as `C:\Users\John Doe\.paseo` would arrive cut in two. Inside
 * double quotes cmd.exe treats its metacharacters as literals; the command line is then parsed
 * by the Windows argv rules, which read a backslash before a quote, or at the end of a quoted
 * value, as an escape, so those backslashes are doubled. A `%name%` in the value is still
 * expanded by cmd.exe; a Paseo home directory is not expected to contain one.
 */
export function quoteWindowsCmdArg(value) {
  if (value !== "" && !/[\s"&|<>^()]/.test(value)) return value;
  const escaped = value
    .replace(/(\\*)"/g, (_match, slashes) => `${slashes}${slashes}\\"`)
    .replace(/\\+$/, (slashes) => slashes + slashes);
  return `"${escaped}"`;
}

/**
 * Reloads the daemon that owns `paseoHome`. `spawnFn` and `platform` are injected by tests;
 * outside Windows `paseo` is started directly, so no quoting applies. Resolves to false when
 * `paseo` cannot be started or exits non-zero; it never rejects.
 */
export async function defaultReloadFn(paseoHome, { spawnFn = spawn, platform = process.platform } = {}) {
  const shell = platform === "win32";
  const args = paseoHome ? ["--home", shell ? quoteWindowsCmdArg(paseoHome) : paseoHome, "reload"] : ["reload"];
  return new Promise((resolve) => {
    const child = spawnFn("paseo", args, { stdio: "ignore", shell });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  try {
    const result = await syncCollaborationPrompt(args);
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
