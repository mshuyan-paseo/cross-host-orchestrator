import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHostClient, parseHostTarget } from "@getpaseo/client/node";
import { WebSocketServer } from "ws";

/**
 * R159 P0 addendum — Linux `cage` first-scene root cause:
 *   主机资源事实读取失败：Invalid host connection. Use host:port, ws(s)://, tcp://, unix://, pipe://, ssh:// or a pairing URL.
 *
 * `~/.paseo/config.json` may hold Paseo's official comma-separated multi-listen value
 * (`"127.0.0.1:6767,127.0.0.1:6768"`), a bare numeric port, IPv6/wildcard listeners, ws(s)/tcp
 * schemes, or a Unix socket / Windows named pipe target. resolveLocalDaemonConnection() must
 * normalize the main local target into something the real @getpaseo/client@0.22.4
 * parseHostTarget/createHostClient accepts. The installed 0.22.4 package exports this parser as
 * `parseHostTarget` (there is no `parseHostConnection` runtime export); it is the function that
 * throws the production `Invalid host connection…` message above.
 */

const LOCAL = "srv_r159_listen_local";
const INVALID_HOST_CONNECTION = "Invalid host connection. Use host:port, ws(s)://, tcp://, unix://, pipe://, ssh:// or a pairing URL.";

function localFacts(serverId) {
  return {
    serverId,
    hostname: "r159-cage-peer",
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

/** Minimal real loopback WebSocket peer speaking the Paseo 0.22.4 origin wire protocol. */
class LocalWsPaseoPeer {
  constructor() {
    this.wss = null;
    this.port = 0;
    this.sockets = new Set();
  }

  async start() {
    this.wss = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
    await once(this.wss, "listening");
    this.port = this.wss.address().port;
    this.wss.on("connection", (ws) => {
      this.sockets.add(ws);
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        let message;
        try { message = JSON.parse(data.toString("utf8")); } catch { return; }
        if (message.type === "session" && message.message) message = message.message;
        const deliver = (inner) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: "session", message: inner })); };
        if (message.type === "hello") {
          deliver({
            type: "status",
            payload: {
              status: "server_info",
              protocolVersion: 1,
              serverId: LOCAL,
              hostname: "r159-cage-peer",
              version: "0.22.4",
              features: { connectedHosts: true, hostMultiplexing: true, backgroundAgents: true, backgroundWorkspaces: true },
              capabilities: {},
            },
          });
        } else if (message.type === "plugin.rpc.invoke.request") {
          deliver({ type: "plugin.rpc.invoke.response", payload: { requestId: message.requestId, output: { ...localFacts(LOCAL), sampledAt: Date.now() } } });
        }
      });
      ws.on("close", () => this.sockets.delete(ws));
      ws.on("error", () => {});
    });
    return this;
  }

  async close() {
    for (const ws of [...this.sockets]) ws.terminate();
    await new Promise((resolve) => this.wss.close(resolve));
  }
}

const loadProduction = async () => await import("../server/host-facts-client.ts");

function withListenConfig(listen, fn) {
  const home = mkdtempSync(path.join(tmpdir(), "r159-listen-"));
  try {
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { listen } }));
    return fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const clientConfig = (clientId) => ({
  clientId,
  clientType: "cli",
  connectTimeoutMs: 3_000,
  livenessHeartbeat: false,
  reconnect: { enabled: false },
});

test("R159 local listen normalization: comma multi-listen, numeric port, IPv6, ws(s)/tcp/http schemes, wildcards and sockets follow the Paseo daemon+client contract", async () => {
  const { resolveLocalDaemonConnection } = await loadProduction();
  const resolve = (listen) => withListenConfig(listen, (home) => resolveLocalDaemonConnection({ PASEO_HOME: home }, path.join(home, "unused-home")));
  const tcpCases = [
    ["127.0.0.1:6767,127.0.0.1:6768", "ws://127.0.0.1:6767"],
    [" 0.0.0.0:6767 , 127.0.0.1:6768 ", "ws://127.0.0.1:6767"],
    [",127.0.0.1:6768", "ws://127.0.0.1:6768"],
    [",,,", "ws://127.0.0.1:6767"],
    ["6767", "ws://127.0.0.1:6767"],
    ["127.0.0.1:6767", "ws://127.0.0.1:6767"],
    ["0.0.0.0:6767", "ws://127.0.0.1:6767"],
    ["[::]:6767,127.0.0.1:6768", "ws://[::1]:6767"],
    ["[::]:6767", "ws://[::1]:6767"],
    ["[::1]:6767", "ws://[::1]:6767"],
    ["::", "ws://127.0.0.1:6767"],
    ["[::]", "ws://127.0.0.1:6767"],
    ["ws://127.0.0.1:6768", "ws://127.0.0.1:6768"],
    ["http://127.0.0.1:6768", "ws://127.0.0.1:6768"],
    ["tcp://127.0.0.1:6769", "tcp://127.0.0.1:6769"],
    ["ws://0.0.0.0:6767", "ws://127.0.0.1:6767"],
    ["ws://[::]:6767", "ws://[::1]:6767"],
    ["wss://daemon.example.com:6767", "wss://daemon.example.com:6767"],
    ["wss://daemon.example.com:6767/ws?x=1", "wss://daemon.example.com:6767/ws?x=1"],
    ["https://daemon.example.com:6767", "wss://daemon.example.com:6767"],
    ["https://0.0.0.0:6767", "wss://127.0.0.1:6767"],
    ["https://[::]:6767", "wss://[::1]:6767"],
    ["ws://", "ws://127.0.0.1:6767"],
    ["wss://", "ws://127.0.0.1:6767"],
    ["tcp://", "ws://127.0.0.1:6767"],
  ];
  for (const [listen, expected] of tcpCases) assert.equal(resolve(listen), expected, `listen=${JSON.stringify(listen)}`);
  const socketCases = [
    "unix:///tmp/paseo.sock",
    "/tmp/paseo.sock",
    "~/paseo.sock",
    "pipe://\\\\.\\pipe\\paseo",
    "\\\\.\\pipe\\paseo",
    "unix:///tmp/with,comma.sock",
  ];
  for (const socket of socketCases) assert.equal(resolve(socket), socket, `socket target must pass through verbatim: ${socket}`);
  // Missing/broken config still keeps the documented local default; explicit env keeps precedence.
  assert.equal(resolveLocalDaemonConnection({ PASEO_HOME: path.join(tmpdir(), "r159-missing-config-home"), PASEO_DAEMON_URL: undefined }, "unused"), "ws://127.0.0.1:6767");
  assert.equal(withListenConfig("127.0.0.1:6767,127.0.0.1:6768", (home) => resolveLocalDaemonConnection({ PASEO_HOME: home, PASEO_DAEMON_URL: "wss://explicit.example:9443/ws" }, "unused")), "wss://explicit.example:9443/ws");
});

test("R159 real @getpaseo/client/node contract: old resolved cage multi-listen and POSIX socket strings throw Invalid host connection, while every normalized target constructs with createHostClient", async () => {
  const { resolveLocalDaemonConnection } = await loadProduction();
  const config = clientConfig("r159-parse-probe");
  // The raw multi-listen config value is not a host connection string for the real SDK.
  assert.throws(() => parseHostTarget("127.0.0.1:6767,127.0.0.1:6768"), (error) => error.message === INVALID_HOST_CONNECTION && error.code === "invalid_connection");
  // v0.11.0 old resolver output for a POSIX socket was exactly "ws://" (split("/") ate the path).
  assert.throws(() => createHostClient("ws://", config), (error) => error.message === INVALID_HOST_CONNECTION && error.code === "invalid_connection");
  const cageMulti = withListenConfig("127.0.0.1:6767,127.0.0.1:6768", (home) => resolveLocalDaemonConnection({ PASEO_HOME: home }, "unused"));
  const cageSocket = withListenConfig("/tmp/paseo.sock", (home) => resolveLocalDaemonConnection({ PASEO_HOME: home }, "unused"));
  let multiError = null;
  let socketError = null;
  let parsedMulti = null;
  let parsedSocket = null;
  try { parsedMulti = parseHostTarget(cageMulti); } catch (error) { multiError = error; }
  try { parsedSocket = parseHostTarget(cageSocket); } catch (error) { socketError = error; }
  // Red baseline: old resolver returned "ws://127.0.0.1:6767,127.0.0.1:6768" and "ws://"; both are
  // rejected by the real parser with the exact production Invalid host connection message.
  assert.deepEqual(
    { multiError: multiError?.message ?? null, socketError: socketError?.message ?? null },
    { multiError: null, socketError: null },
    `old resolved outputs must no longer be rejected (resolvedMulti=${JSON.stringify(cageMulti)}, resolvedSocket=${JSON.stringify(cageSocket)})`,
  );
  assert.equal(multiError?.code, undefined);
  assert.equal(typeof parsedMulti.url, "string", "normalized cage multi-listen is accepted by real parseHostTarget");
  assert.equal(parsedSocket.socketPath, "/tmp/paseo.sock", "normalized POSIX socket is accepted as a real socket target");
  const accepted = [
    "127.0.0.1:6767,127.0.0.1:6768",
    " 0.0.0.0:6767 , 127.0.0.1:6768 ",
    "6767",
    "[::]:6767,127.0.0.1:6768",
    "[::1]:6767",
    "ws://127.0.0.1:6768",
    "http://127.0.0.1:6768",
    "tcp://127.0.0.1:6769",
    "wss://daemon.example.com:6767",
    "https://daemon.example.com:6767",
    "unix:///tmp/paseo.sock",
    "/tmp/paseo.sock",
    "~/paseo.sock",
    "pipe://\\\\.\\pipe\\paseo",
    "\\\\.\\pipe\\paseo",
    "ws://",
    "wss://",
    "tcp://",
  ];
  for (const listen of accepted) {
    const resolved = withListenConfig(listen, (home) => resolveLocalDaemonConnection({ PASEO_HOME: home }, "unused"));
    assert.doesNotThrow(() => parseHostTarget(resolved), `real parseHostTarget must accept normalized ${JSON.stringify(listen)} -> ${JSON.stringify(resolved)}`);
    let client = null;
    assert.doesNotThrow(() => { client = createHostClient(resolved, clientConfig("r159-construct-probe")); }, `real createHostClient must construct normalized ${JSON.stringify(listen)} -> ${JSON.stringify(resolved)}`);
    assert.equal(typeof client?.connect, "function");
    await client.close().catch(() => {});
  }
});

test("R159 real loopback multi-listen: config daemon.listen '127.0.0.1:<port>,127.0.0.1:<extra>' resolves to the main listener and real createHostClient + createHostFactsReader().read() complete WS RPC", async () => {
  const { resolveLocalDaemonConnection, createHostFactsReader } = await loadProduction();
  const peer = await new LocalWsPaseoPeer().start();
  let reader = null;
  let direct = null;
  try {
    const extraPort = peer.port >= 65535 ? peer.port - 1 : peer.port + 1;
    const listen = `127.0.0.1:${peer.port},127.0.0.1:${extraPort}`;
    const home = mkdtempSync(path.join(tmpdir(), "r159-live-home-"));
    let resolved;
    try {
      writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { listen } }));
      resolved = resolveLocalDaemonConnection({ PASEO_HOME: home }, path.join(home, "unused-home"));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
    direct = createHostClient(resolved, clientConfig("r159-live-direct"));
    assert.equal(resolved, `ws://127.0.0.1:${peer.port}`, "main listener of comma-separated config is the dial target");
    await direct.connect();
    assert.equal(direct.getConnectionState().status, "connected", "real createHostClient connected to the real ws loopback server");
    await direct.close();
    direct = null;
    reader = createHostFactsReader({ localConnection: resolved, connectTimeoutMs: 3_000 });
    const result = await reader.read(LOCAL);
    assert.equal(result.serverId, LOCAL, "real createHostFactsReader().read() completed over the normalized multi-listen loopback connection");
    assert.equal(result.hostname, "r159-cage-peer");
    assert.equal(result.cpuReady, true);
  } finally {
    await direct?.close().catch(() => {});
    await reader?.dispose().catch(() => {});
    await peer.close();
  }
});
