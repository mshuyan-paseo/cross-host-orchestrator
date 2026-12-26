import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuildBundle } from "esbuild";
import { WebSocketServer } from "ws";

/**
 * R159 P0 — Linux `cage` production failure:
 *   Error: Paseo 客户端运行时 @getpaseo/client/node 不可用 (server/host-facts-client.ts)
 *
 * v0.11.0 had no runtime dependency and no managed build, and loadHostClientSdk() preferred
 * process.argv[1]. On a Linux CLI daemon that anchor is /usr/bin/node's peer process entry with no
 * app.asar and no @getpaseo/client, so every remote host fact read failed.
 *
 * These tests lock the real contract:
 *  1. @getpaseo/client 0.22.4 is the single exact production dependency, synced in the lockfile,
 *     and paseo-plugin.json declares the managed build [["npm","ci","--omit=dev"]].
 *  2. loadHostClientSdk()/createHostFactsReader() prefer the plugin-owned runtime anchored at
 *     import.meta.url even when process.argv[1] is a host copy; real loopback WS RPC succeeds.
 *  3. A clean managed-install copy (no dev node_modules, outside the repo) executes the manifest
 *     build literally, then loads through the plugin's own node_modules with process.argv[1]
 *     pointing at a no-app.asar path and completes real loopback WS RPC.
 */

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const LOCAL = "srv_r159_local";
const REMOTE = "srv_r159_remote";
const SDK_PIN = "0.22.4";
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

function facts(serverId, label) {
  return {
    serverId,
    hostname: `${label}-peer`,
    platform: "linux",
    cpuCores: 8,
    cpuUsageRatio: 0.12,
    cpuUsedCores: 0.96,
    cpuPercent: 12,
    cpuReady: true,
    totalMemMB: 65536,
    availMemMB: 40000,
    usedMemMB: 25536,
    memUsageRatio: 25536 / 65536,
    memPercent: 39,
    containerCapped: false,
    capacityState: "open",
    cpuAvg60s: 0.12,
    runningCount: 0,
    dshRunningCount: 0,
    sampledAt: Date.now(),
  };
}

/** Minimal real loopback WebSocket peer speaking the actual Paseo 0.22.4 wire protocol. */
class RealWsPaseoPeer {
  constructor() {
    this.wss = null;
    this.port = 0;
    this.sockets = new Set();
    this.activeRoutes = new Map();
    this.routeSequence = 0;
    this.localFacts = facts(LOCAL, "r159-local");
    this.remoteFacts = facts(REMOTE, "r159-remote");
  }

  async start() {
    this.wss = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
    await once(this.wss, "listening");
    this.port = this.wss.address().port;
    this.wss.on("connection", (ws) => this.onConnection(ws));
    return this;
  }

  get url() {
    return `ws://127.0.0.1:${this.port}/ws`;
  }

  onConnection(ws) {
    this.sockets.add(ws);
    ws.on("message", (data, isBinary) => {
      if (!isBinary) this.handleText(ws, data.toString("utf8"));
    });
    ws.on("close", () => {
      this.sockets.delete(ws);
      for (const routeId of [...this.activeRoutes.keys()]) {
        if (this.activeRoutes.get(routeId) === ws) this.activeRoutes.delete(routeId);
      }
    });
    ws.on("error", () => {});
  }

  deliver(ws, inner) {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: "session", message: inner }));
  }

  serverInfo(serverId, hostname) {
    return {
      type: "status",
      payload: {
        status: "server_info",
        protocolVersion: 1,
        serverId,
        hostname,
        version: "0.22.4",
        features: { connectedHosts: true, hostMultiplexing: true, backgroundAgents: true, backgroundWorkspaces: true },
        capabilities: {},
      },
    };
  }

  handleText(ws, raw) {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.type === "session" && message.message) message = message.message;
    if (message.type === "hello") {
      this.deliver(ws, this.serverInfo(LOCAL, "r159-local"));
      return;
    }
    if (message.type === "plugin.rpc.invoke.request") {
      this.deliver(ws, { type: "plugin.rpc.invoke.response", payload: { requestId: message.requestId, output: { ...this.localFacts, sampledAt: Date.now() } } });
      return;
    }
    if (message.type === "hosts.route.open.request") {
      this.routeSequence += 1;
      const routeId = `route_r159_${this.routeSequence}`;
      this.activeRoutes.set(routeId, ws);
      this.deliver(ws, { type: "hosts.route.open.response", payload: { requestId: message.requestId, routeId } });
      return;
    }
    if (message.type === "hosts.route.close.request") {
      if (message.routeId) this.activeRoutes.delete(message.routeId);
      return;
    }
    if (message.type === "hosts.route.frame.request") {
      this.handleRouted(ws, message.routeId, message.data);
    }
  }

  handleRouted(ws, routeId, raw) {
    if (typeof raw !== "string" || this.activeRoutes.get(routeId) !== ws) return;
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.type === "session" && message.message) message = message.message;
    const reply = (inner) => this.deliver(ws, {
      type: "hosts.route.frame",
      payload: { subscriptionId: routeId, data: JSON.stringify({ type: "session", message: inner }), binary: false },
    });
    if (message.type === "hello") {
      reply(this.serverInfo(REMOTE, "r159-remote"));
      return;
    }
    if (message.type === "plugin.rpc.invoke.request") {
      reply({ type: "plugin.rpc.invoke.response", payload: { requestId: message.requestId, output: { ...this.remoteFacts, sampledAt: Date.now() } } });
    }
  }

  async close() {
    for (const ws of [...this.sockets]) ws.terminate();
    await new Promise((resolve) => this.wss.close(resolve));
  }
}

function quoteCmdToken(token) {
  const text = String(token);
  if (text.length === 0) return '""';
  if (/^[A-Za-z0-9_./:=+@-]+$/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

/** Execute one manifest build argv literally in the clean copy, exactly as the host does. */
function runManifestCommand(command, cwd) {
  const env = { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" };
  delete env.NODE_PATH;
  const options = { cwd, env, encoding: "utf8", windowsHide: true, timeout: 180_000, maxBuffer: 64 * 1024 * 1024 };
  const lower = path.basename(command[0]).toLowerCase();
  if (process.platform === "win32" && (lower === "npm" || lower === "npm.cmd" || lower.endsWith(".cmd") || lower.endsWith(".bat"))) {
    const executable = lower === "npm" ? "npm.cmd" : command[0];
    const line = [executable, ...command.slice(1)].map(quoteCmdToken).join(" ");
    return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", line], options);
  }
  return spawnSync(command[0], command.slice(1), { ...options, shell: false });
}

test("R159 runtime dependency contract: exact @getpaseo/client 0.22.4 production dependency, synced lockfile, and managed npm ci --omit=dev build", () => {
  const pkg = readJson(path.join(REPO_ROOT, "package.json"));
  const lock = readJson(path.join(REPO_ROOT, "package-lock.json"));
  const manifest = readJson(path.join(REPO_ROOT, "paseo-plugin.json"));
  assert.deepEqual(pkg.dependencies, { "@getpaseo/client": SDK_PIN }, "package.json dependencies 只声明官方同版 @getpaseo/client 0.22.4");
  assert.equal(pkg.devDependencies?.["@getpaseo/plugin"], SDK_PIN, "@getpaseo/plugin remains exact devDependency 0.22.4");
  assert.deepEqual(lock.packages?.[""]?.dependencies, { "@getpaseo/client": SDK_PIN }, "lockfile root dependencies synced with package.json");
  const lockedClient = lock.packages?.["node_modules/@getpaseo/client"];
  assert.equal(lockedClient?.version, SDK_PIN, "lockfile installs @getpaseo/client 0.22.4");
  assert.equal(lockedClient?.resolved, `https://registry.npmjs.org/@getpaseo/client/-/client-${SDK_PIN}.tgz`);
  assert.match(lockedClient?.integrity ?? "", /^sha512-/);
  assert.notEqual(lockedClient?.dev, true, "@getpaseo/client must be a production dependency in the lockfile (npm ci --omit=dev installs it)");
  assert.deepEqual(manifest.build, [["npm", "ci", "--omit=dev"]], "paseo-plugin.json declares the managed install build exactly like the fleet");
});

test("R159 anchor priority: loadHostClientSdk()/createHostFactsReader() prefer plugin-owned import.meta.url runtime over a resolvable process.argv[1] host copy and complete real loopback WS RPC", async () => {
  const decoyRoot = mkdtempSync(path.join(tmpdir(), "r159-decoy-"));
  const decoyPkg = path.join(decoyRoot, "node_modules", "@getpaseo", "client");
  mkdirSync(decoyPkg, { recursive: true });
  writeFileSync(path.join(decoyPkg, "package.json"), JSON.stringify({
    name: "@getpaseo/client",
    version: SDK_PIN,
    type: "module",
    exports: { "./node": { default: "./node.js" } },
  }));
  const decoyMessage = "R159_DECOY_HOST_RUNTIME_MUST_NOT_BE_SELECTED";
  writeFileSync(path.join(decoyPkg, "node.js"), [
    `function createHostClient() { throw new Error(${JSON.stringify(decoyMessage)}); }`,
    `function createHostChannelTransport() { throw new Error(${JSON.stringify(decoyMessage)}); }`,
    "export { createHostClient, createHostChannelTransport };",
    "",
  ].join("\n"));
  const peer = await new RealWsPaseoPeer().start();
  const originalArgv1 = process.argv[1];
  let reader = null;
  try {
    process.argv[1] = path.join(decoyRoot, "host", "bin", "paseo");
    const mod = await import("../server/host-facts-client.ts");
    reader = mod.createHostFactsReader({ localConnection: peer.url, connectTimeoutMs: 3_000 });
    const local = await reader.read(LOCAL);
    assert.equal(local.serverId, LOCAL, "local facts come from the real loopback peer through the plugin-owned runtime");
    const remote = await reader.read(REMOTE);
    assert.equal(remote.serverId, REMOTE, "routed remote facts also complete over the real loopback peer");
    assert.equal(typeof mod.loadHostClientSdk, "function", "loadHostClientSdk is exported for direct runtime verification");
    const sdk = await mod.loadHostClientSdk();
    assert.equal(typeof sdk.createHostClient, "function");
    assert.equal(typeof sdk.createHostChannelTransport, "function");
    const selfEntry = createRequire(new URL("../server/host-facts-client.ts", import.meta.url)).resolve("@getpaseo/client/node");
    const selfModule = await import(pathToFileURL(selfEntry).href);
    assert.equal(sdk.createHostClient, selfModule.createHostClient, "selected runtime is the plugin's own @getpaseo/client/node, never the decoy process.argv[1] copy");
    assert.equal(sdk.createHostChannelTransport, selfModule.createHostChannelTransport);
  } finally {
    process.argv[1] = originalArgv1;
    await reader?.dispose().catch(() => {});
    await peer.close();
    rmSync(decoyRoot, { recursive: true, force: true });
  }
});

test("R159 compiled CJS host bundle: import.meta.url is erased by the real host bundle format, yet the bundled @getpaseo/client/node fallback loads and completes real loopback WS RPC with a no-app.asar process.argv[1]", async () => {
  // Paseo's real host compiler bundles the server entry as CommonJS evaluated through eval():
  // `import.meta.url` becomes `({}).url` (undefined). Reproduce that exact output format with the
  // same esbuild version/devDependency and execute it against the cage-shaped process.argv[1].
  const built = await esbuildBundle({
    absWorkingDir: REPO_ROOT,
    entryPoints: [path.join(REPO_ROOT, "server", "host-facts-client.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node20",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  const cjs = built.outputFiles[0]?.text;
  assert.ok(cjs && cjs.includes("var import_meta = {};"), "CommonJS output erases import.meta.url exactly like the real host compiler");
  const wrapped = `(function(require) {\nconst module = { exports: {} };\nconst exports = module.exports;\n${cjs}\nreturn module.exports;\n})`;
  const localRequire = createRequire(path.join(REPO_ROOT, "package.json"));
  const decoyRoot = mkdtempSync(path.join(tmpdir(), "r159-cjs-host-"));
  const peer = await new RealWsPaseoPeer().start();
  const originalArgv1 = process.argv[1];
  let reader = null;
  try {
    process.argv[1] = path.join(decoyRoot, "usr", "bin", "node");
    const factory = (0, eval)(wrapped);
    const exports = factory(localRequire);
    reader = exports.createHostFactsReader({ localConnection: peer.url, connectTimeoutMs: 3_000 });
    const local = await reader.read(LOCAL);
    assert.equal(local.serverId, LOCAL, "compiled CJS bundle reads local facts through its bundled runtime");
    const remote = await reader.read(REMOTE);
    assert.equal(remote.serverId, REMOTE, "compiled CJS bundle reads routed remote facts through its bundled runtime");
    assert.equal(typeof exports.loadHostClientSdk, "function");
    const sdk = await exports.loadHostClientSdk();
    assert.equal(typeof sdk.createHostClient, "function");
    assert.equal(typeof sdk.createHostChannelTransport, "function");
  } finally {
    process.argv[1] = originalArgv1;
    await reader?.dispose().catch(() => {});
    await peer.close();
    rmSync(decoyRoot, { recursive: true, force: true });
  }
});

test("R159 managed-install cage simulation: clean copy builds via manifest and loads plugin-owned @getpaseo/client/node with a no-app.asar process.argv[1], completing real loopback WS RPC", async () => {
  const manifest = readJson(path.join(REPO_ROOT, "paseo-plugin.json"));
  const tempRoot = mkdtempSync(path.join(tmpdir(), "r159-managed-"));
  const pluginDir = path.join(tempRoot, "plugin");
  const peer = await new RealWsPaseoPeer().start();
  const originalArgv1 = process.argv[1];
  let reader = null;
  try {
    cpSync(REPO_ROOT, pluginDir, {
      recursive: true,
      filter: (src) => {
        const rel = path.relative(REPO_ROOT, src);
        return !rel.split(/[\\/]/).some((segment) => segment === "node_modules" || segment === ".git");
      },
    });
    assert.equal(existsSync(path.join(pluginDir, "node_modules")), false, "managed copy starts without dev node_modules and is outside the repo");
    const build = Array.isArray(manifest.build) ? manifest.build : [];
    for (const command of build) {
      assert.ok(Array.isArray(command) && command.length > 0, "manifest build is a non-empty argv array");
      const result = runManifestCommand(command, pluginDir);
      assert.equal(result.status, 0, `manifest build ${JSON.stringify(command)} failed: ${result.error?.message ?? ""}\n${String(result.stdout ?? "").slice(-2000)}\n${String(result.stderr ?? "").slice(-2000)}`);
    }
    // Linux cage shape: process.argv[1] is a host/CLI entry with no @getpaseo/client and no app.asar.
    process.argv[1] = path.join(tempRoot, "usr", "bin", "node-host-entry");
    const entry = path.join(pluginDir, "server", "host-facts-client.ts");
    const mod = await import(pathToFileURL(entry).href);
    reader = mod.createHostFactsReader({ localConnection: peer.url, connectTimeoutMs: 3_000 });
    const local = await reader.read(LOCAL);
    assert.equal(local.serverId, LOCAL, "clean managed copy reads local facts over the real loopback WS RPC");
    const remote = await reader.read(REMOTE);
    assert.equal(remote.serverId, REMOTE, "clean managed copy reads routed remote facts over the real loopback WS RPC");
    assert.ok(existsSync(path.join(pluginDir, "node_modules", "@getpaseo", "client", "package.json")), "after the manifest build the clean copy owns node_modules/@getpaseo/client (Linux cage regression)");
    const sdk = await mod.loadHostClientSdk();
    const selfEntry = createRequire(pathToFileURL(entry).href).resolve("@getpaseo/client/node");
    const selfRoot = realpathSync(path.join(pluginDir, "node_modules", "@getpaseo", "client"));
    assert.ok(realpathSync(selfEntry).startsWith(selfRoot + path.sep), "runtime resolved from the plugin's own managed node_modules");
    const selfModule = await import(pathToFileURL(selfEntry).href);
    assert.equal(sdk.createHostClient, selfModule.createHostClient);
    assert.equal(sdk.createHostChannelTransport, selfModule.createHostChannelTransport);
  } finally {
    process.argv[1] = originalArgv1;
    await reader?.dispose().catch(() => {});
    await peer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
