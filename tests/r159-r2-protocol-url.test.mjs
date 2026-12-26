import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHostClient, parseHostTarget } from "@getpaseo/client/node";

/**
 * R159 r2 — company-pc independent review must-fixes for resolveLocalDaemonConnection():
 *
 * B1: a protocol URL is a complete opaque URL and must be inspected BEFORE comma splitting.
 *     Literal commas in path/query/password (ws://…/a,b?x=1,2, wss://…?password=first,SECRET…)
 *     belong to the URL and must never be truncated as if they were a bare listen list.
 *     http://→ws:// and https://→wss:// keep the complete path and query.
 * B2: tcp:// is preserved as tcp:// and handed to the real @getpaseo/client parser, so
 *     `?ssl=true` still resolves to wss:// (never downgraded to plaintext ws://). Only wildcard
 *     hosts 0.0.0.0 / [::] are rewritten to 127.0.0.1 / [::1], preserving ssl, path, password
 *     and every query parameter including literal commas.
 */

const loadProduction = async () => await import("../server/host-facts-client.ts");

function withListenConfig(listen, fn) {
  const home = mkdtempSync(path.join(tmpdir(), "r159-r2-listen-"));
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

test("R159 r2 B1: protocol URLs with literal commas are never split (ws/wss parse equivalently to the original URL; http→ws and https→wss keep full path/query; ssh/relay pass through)", async () => {
  const { resolveLocalDaemonConnection } = await loadProduction();
  const resolve = (listen) => withListenConfig(listen, (home) => resolveLocalDaemonConnection({ PASEO_HOME: home }, path.join(home, "unused-home")));

  // ws:// / wss://: the resolver must keep the complete URL; the real parser must produce
  // exactly the same target (URL, extracted password, description) as parsing the original.
  const websocketUrls = [
    "ws://127.0.0.1:6767/ws?x=1,2",
    "ws://127.0.0.1:6767/a,b?x=1",
    "ws://127.0.0.1:6767/a,b?x=1,2&y=3,4",
    "wss://127.0.0.1:6767/ws?password=first,SECRET&x=1,2",
    "wss://127.0.0.1:6767/a,b/ws?password=first,SECRET&x=1,2&y=a,b",
  ];
  for (const url of websocketUrls) {
    const resolved = resolve(url);
    assert.equal(resolved, url, `protocol URL with commas must be preserved without truncation: ${url}`);
    assert.deepEqual(parseHostTarget(resolved), parseHostTarget(url), `real parseHostTarget sees the identical ws(s) target: ${url}`);
    assert.ok(parseHostTarget(resolved).url.includes(",") || parseHostTarget(resolved).url.includes("%2C"), `literal comma payload survives parsing: ${url}`);
    let client = null;
    assert.doesNotThrow(() => { client = createHostClient(resolved, clientConfig("r159-r2-ws-probe")); }, `real createHostClient constructs ${url}`);
    await client.close().catch(() => {});
  }

  // http:// → ws:// and https:// → wss://: full path + query parameters (including commas) survive;
  // the normalized result must be accepted by the real parser and equal parsing the ws(s) twin.
  const httpCases = [
    ["http://127.0.0.1:6767/a,b?x=1,2", "ws://127.0.0.1:6767/a,b?x=1,2"],
    ["http://127.0.0.1:6767/ws?x=1,2&token=a,b", "ws://127.0.0.1:6767/ws?x=1,2&token=a,b"],
    ["https://127.0.0.1:6767/a,b?x=1,2", "wss://127.0.0.1:6767/a,b?x=1,2"],
    ["https://127.0.0.1:6767/ws?password=first,SECRET&x=1,2", "wss://127.0.0.1:6767/ws?password=first,SECRET&x=1,2"],
  ];
  for (const [httpUrl, expected] of httpCases) {
    const resolved = resolve(httpUrl);
    assert.equal(resolved, expected, `http(s) maps scheme only and keeps complete path/query: ${httpUrl}`);
    assert.deepEqual(parseHostTarget(resolved), parseHostTarget(expected), `real parseHostTarget accepts mapped URL identically: ${httpUrl}`);
    let client = null;
    assert.doesNotThrow(() => { client = createHostClient(resolved, clientConfig("r159-r2-http-probe")); });
    await client.close().catch(() => {});
  }

  // Other protocol URLs (ssh://, relay://, etc.) are not bare listen lists either: never split them.
  for (const url of [
    "ssh://user@example.com:22?password=a,b",
    "relay://relay.example.com:443/server?x=1,2&password=a,b",
  ]) {
    assert.equal(resolve(url), url, `non-TCP protocol URL passes through intact: ${url}`);
  }
  assert.deepEqual(parseHostTarget("ssh://user@example.com:22?password=a,b"), parseHostTarget(resolve("ssh://user@example.com:22?password=a,b")));

  // Regression guard: bare comma-separated listen lists still pick the first non-empty main address.
  assert.equal(resolve("127.0.0.1:6767,127.0.0.1:6768"), "ws://127.0.0.1:6767");
  assert.equal(resolve(" 0.0.0.0:6767 , 127.0.0.1:6768 "), "ws://127.0.0.1:6767");
  assert.equal(resolve("[::]:6767,127.0.0.1:6768"), "ws://[::1]:6767");
});

test("R159 r2 B2: tcp:// URLs keep the tcp:// scheme so real parseHostTarget preserves TLS ssl=true→wss; wildcard hosts rewrite only the host while keeping ssl, path and comma-bearing password/query", async () => {
  const { resolveLocalDaemonConnection } = await loadProduction();
  const resolve = (listen) => withListenConfig(listen, (home) => resolveLocalDaemonConnection({ PASEO_HOME: home }, path.join(home, "unused-home")));

  // Non-wildcard tcp:// with ssl=true must stay tcp:// verbatim; the real client parser decides TLS.
  for (const url of [
    "tcp://127.0.0.1:6767?ssl=true",
    "tcp://127.0.0.1:6767?ssl=true&password=a,b&x=1,2",
    "tcp://127.0.0.1:6767/a,b?ssl=true&x=1,2",
  ]) {
    const resolved = resolve(url);
    assert.equal(resolved, url, `tcp:// URL must not be rewritten to ws:// or split at commas: ${url}`);
    assert.ok(resolved.startsWith("tcp://"), "tcp:// scheme is preserved for the real parser");
  }
  const plainTcp = "tcp://127.0.0.1:6767?ssl=true";
  const parsedTcp = parseHostTarget(resolve(plainTcp));
  assert.equal(parsedTcp.url, "wss://127.0.0.1:6767/ws", "ssl=true is not downgraded: real parser yields wss://");
  assert.deepEqual(parsedTcp, parseHostTarget(plainTcp), "tcp ssl target parses identically to the original URL");
  const parsedTcpComma = parseHostTarget(resolve("tcp://127.0.0.1:6767?ssl=true&password=a,b&x=1,2"));
  assert.equal(parsedTcpComma.url, "wss://127.0.0.1:6767/ws");
  assert.equal(parsedTcpComma.password, "a,b", "comma-bearing password survives intact");

  // Wildcard tcp:// hosts: only 0.0.0.0 → 127.0.0.1 and [::] → [::1]; TLS/path/query/password stay.
  const wildcardCases = [
    ["tcp://0.0.0.0:6767?ssl=true&password=a,b", "tcp://127.0.0.1:6767?ssl=true&password=a,b", "wss://127.0.0.1:6767/ws", "a,b"],
    ["tcp://0.0.0.0:6767?ssl=true&password=first,SECRET&x=1,2", "tcp://127.0.0.1:6767?ssl=true&password=first,SECRET&x=1,2", "wss://127.0.0.1:6767/ws", "first,SECRET"],
    ["tcp://[::]:6767?ssl=true&password=a,b", "tcp://[::1]:6767?ssl=true&password=a,b", "wss://[::1]:6767/ws", "a,b"],
    ["tcp://[::]:6767?ssl=false&password=a,b", "tcp://[::1]:6767?ssl=false&password=a,b", "ws://[::1]:6767/ws", "a,b"],
  ];
  for (const [input, expectedResolved, expectedParsedUrl, expectedPassword] of wildcardCases) {
    const resolved = resolve(input);
    assert.equal(resolved, expectedResolved, `wildcard tcp:// rewrites only host: ${input}`);
    const parsed = parseHostTarget(resolved);
    assert.equal(parsed.url, expectedParsedUrl, `real parseHostTarget preserves TLS decision for ${input}`);
    assert.equal(parsed.password, expectedPassword, `real parseHostTarget preserves comma-bearing password for ${input}`);
    const original = parseHostTarget(input);
    assert.equal(parsed.password, original.password);
    assert.equal(parsed.url.replace("127.0.0.1", "0.0.0.0").replace("[::1]", "[::]"), original.url, "only wildcard host changed; rest of parsed target identical");
    let client = null;
    assert.doesNotThrow(() => { client = createHostClient(resolved, clientConfig("r159-r2-tcp-probe")); }, `real createHostClient constructs ${resolved}`);
    await client.close().catch(() => {});
  }
});
