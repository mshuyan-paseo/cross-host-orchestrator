import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createHostChannelTransport as bundledCreateHostChannelTransport,
  createHostClient as bundledCreateHostClient,
} from "@getpaseo/client/node";

/**
 * R151 r2/r3 — real remote plugin-RPC transport.
 *
 * `createPaseoApi()` is only the high-level action facade: in @getpaseo/client 0.22.4 its returned
 * object has no `invokePluginRpc`. That method lives on `DaemonClient`. We therefore keep a real
 * `DaemonClient` (created by the public `@getpaseo/client/node` `createHostClient`) connected to
 * this machine's daemon, and for each remote server open the same host route the SDK uses:
 * `createHostChannelTransport(origin, serverId, scopeId, routeId)` feeds a routed real
 * `DaemonClient`, whose `invokePluginRpc(pluginId, method, {})` emits genuine
 * `plugin.rpc.invoke.request` frames and returns the validated remote `get-host-resources` output.
 *
 * r3 resilience:
 *  - F-01: origin creation+connect is strict single-flight (`originPromise`). dispose() during
 *    pending creation marks disposed, tracks/awaits the in-flight promise, closes the resolved
 *    client even though it never reaches reusable state, and all later reads fail closed.
 *  - F-02: every per-host call owns a timeout/AbortSignal scope. The exclusive routed client and
 *    its daemon route are actively released on success, timeout, caller cancellation, or connect
 *    failure; a timeout during openHostRoute cancels the pending scope. The reusable origin stays
 *    open for other concurrent calls.
 *
 * No credentials are read or logged here: the local daemon trusts this machine's loopback WebSocket
 * (the same local transport used by the CLI), and remote reachability/permissions remain owned by
 * the daemon's host registry. The reader is facts-only; it never writes metadata or files.
 */

const FACTS_PLUGIN_ID = "cross-host-orchestrator";
const FACTS_RPC_NAME = "cross-host-orchestrator.get-host-resources";
const DEFAULT_CONNECT_TIMEOUT_MS = 2_500;
const DEFAULT_READ_TIMEOUT_MS = 30_000;
const READER_CLOSED_MESSAGE = "主机资源事实读取器已关闭";

/** Structural subset of the real @getpaseo/client 0.22.4 DaemonClient used here. */
export interface HostFactsDaemonClient {
  invokePluginRpc(pluginId: string, method: string, input: unknown): Promise<unknown>;
  getConnectionState(): { status: string };
  getLastServerInfoMessage(): { serverId?: string } | null | undefined;
  getFrameCodecs(): readonly unknown[];
  openHostRoute(serverId: string, scopeId: string): Promise<string>;
  closeHostRoute(routeId: string): void;
  cancelHostRoute(scopeId: string): void;
  connect(): Promise<void>;
  close(): Promise<void>;
}

export interface HostFactsReadOptions {
  /** Remaining per-host budget. The reader enforces it even if the SDK's own RPC timeout is longer. */
  timeoutMs?: number;
  /** Host/tool cancellation; aborts the read and actively closes this call's routed handle. */
  signal?: AbortSignal;
  /** R200: optional remote serverId target for generic plugin RPC invocation; omit for local origin. */
  serverId?: string;
}

interface HostClientSdk {
  createHostClient: (connection: string, config: Record<string, unknown>) => HostFactsDaemonClient;
  createHostChannelTransport: (origin: HostFactsDaemonClient, serverId: string, scopeId: string, routeId: string, link?: boolean) => unknown;
}

let sdkPromise: Promise<HostClientSdk> | null = null;

function asHostClientSdk(loaded: Record<string, unknown>): HostClientSdk | null {
  if (typeof loaded.createHostClient !== "function" || typeof loaded.createHostChannelTransport !== "function") return null;
  return {
    createHostClient: loaded.createHostClient as unknown as HostClientSdk["createHostClient"],
    createHostChannelTransport: loaded.createHostChannelTransport as unknown as HostClientSdk["createHostChannelTransport"],
  };
}

/**
 * Load the official @getpaseo/client/node runtime (declared as the plugin's own production
 * dependency and installed on every host by the paseo-plugin.json managed build).
 *
 * Anchor order:
 *  1. `import.meta.url` — the plugin's own `node_modules/@getpaseo/client/node` (source/dev/test
 *     and any runtime that preserves module location). Never guesses the host app.asar.
 *  2. `process.argv[1]` — legacy host-process fallback for Windows/macOS desktop installs whose
 *     app.asar still carries @getpaseo/client. On Linux CLI daemons this is /usr/bin/node's peer
 *     entry with no app.asar and no @getpaseo/client, so it simply fails over.
 *  3. The statically imported, host-compiler-bundled `@getpaseo/client/node` copy from the plugin's
 *     own declared dependency. Paseo compiles server bundles as CommonJS evaluated through eval(),
 *     where `import.meta.url` is an empty object; this fallback keeps the Linux cage runtime
 *     deterministic instead of depending on host process internals.
 */
export async function loadHostClientSdk(): Promise<HostClientSdk> {
  if (!sdkPromise) {
    sdkPromise = (async () => {
      const anchors = [import.meta.url, process.argv[1]].filter((value): value is string => typeof value === "string" && value.length > 0);
      for (const anchor of anchors) {
        try {
          const requireFromAnchor = createRequire(anchor.startsWith("file:") ? anchor : pathToFileURL(anchor).href);
          const entry = requireFromAnchor.resolve("@getpaseo/client/node");
          const loaded = (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
          const sdk = asHostClientSdk(loaded);
          if (sdk) return sdk;
        } catch {
          // Try the next runtime anchor; never echo module paths or auth material.
        }
      }
      const bundled = asHostClientSdk({
        createHostClient: bundledCreateHostClient,
        createHostChannelTransport: bundledCreateHostChannelTransport,
      });
      if (bundled) return bundled;
      throw new Error("Paseo 客户端运行时 @getpaseo/client/node 不可用");
    })().catch((error) => {
      sdkPromise = null;
      throw error;
    });
  }
  return await sdkPromise;
}

export interface HostFactsReader {
  /** Read the real in-memory facts of one Paseo serverId through DaemonClient.invokePluginRpc. */
  read(serverId: string, options?: HostFactsReadOptions): Promise<unknown>;
  /**
   * R200: invoke another plugin RPC method through the same real DaemonClient channel. With no
   * `serverId` (or when it matches the local origin) it runs on this machine; otherwise it opens an
   * exclusive routed remote client with the same bounded timeout/cancellation and cleanup rules.
   */
  invoke(method: string, input?: unknown, options?: HostFactsReadOptions): Promise<unknown>;
  dispose(): Promise<void>;
}

export interface HostFactsReaderOptions {
  /** Real DaemonClient (tests may inject one; production omits this and connects lazily). */
  origin?: HostFactsDaemonClient;
  /** Optional factory used to create the real local DaemonClient lazily. */
  createOrigin?: () => HostFactsDaemonClient;
  connectTimeoutMs?: number;
  /** Optional explicit local daemon connection; production resolves PASEO_DAEMON_URL/config listen. */
  localConnection?: string;
}

const DEFAULT_LOCAL_DAEMON_CONNECTION = "ws://127.0.0.1:6767";
const WINDOWS_NAMED_PIPE_PREFIX = "\\\\.\\pipe\\";

/** Mirrors @getpaseo/server listeners.js parseSocketTarget(): sockets are never split or prefixed. */
function isSocketListenTarget(listen: string): boolean {
  return listen.startsWith(WINDOWS_NAMED_PIPE_PREFIX) || listen.startsWith("pipe://") || listen.startsWith("unix://") || listen.startsWith("/") || listen.startsWith("~");
}

function normalizeWildcardHost(hostname: string, port: string): string | null {
  const lower = hostname.toLowerCase();
  if (lower === "0.0.0.0") return "127.0.0.1";
  if (lower === "[::]" || lower === "::") return port.length > 0 ? "[::1]" : null;
  return hostname;
}

const PROTOCOL_URL_RE = /^([a-z][a-z0-9+.-]*):\/\//i;

/** Normalizes complete ws(s)/http(s) URLs while keeping wss:// upgrades and literal commas in path/query. */
function normalizeSchemeListen(main: string, scheme: string): string {
  const targetScheme = scheme === "wss" || scheme === "https" ? "wss" : "ws";
  let url: URL;
  try {
    url = new URL(main);
  } catch {
    return DEFAULT_LOCAL_DAEMON_CONNECTION;
  }
  if (!url.hostname) return DEFAULT_LOCAL_DAEMON_CONNECTION;
  const host = normalizeWildcardHost(url.hostname, url.port);
  if (!host) return DEFAULT_LOCAL_DAEMON_CONNECTION;
  const suffix = `${url.pathname && url.pathname !== "/" ? url.pathname : ""}${url.search}`;
  return `${targetScheme}://${host}${url.port ? `:${url.port}` : ""}${suffix}`;
}

/**
 * Keeps complete tcp:// URLs on the tcp:// scheme so the real @getpaseo/client parser decides
 * TLS (`?ssl=true` → wss://, never downgraded to ws://). Only wildcard hosts are rewritten;
 * ssl, path, password and every query parameter (including literal commas) stay untouched.
 */
function normalizeTcpListen(main: string): string {
  let url: URL;
  try {
    url = new URL(main);
  } catch {
    return DEFAULT_LOCAL_DAEMON_CONNECTION;
  }
  if (!url.hostname) return DEFAULT_LOCAL_DAEMON_CONNECTION;
  const host = normalizeWildcardHost(url.hostname, url.port);
  if (!host) return DEFAULT_LOCAL_DAEMON_CONNECTION;
  if (host === url.hostname) return main;
  url.hostname = host;
  return url.toString();
}

/**
 * Protocol URLs are complete URLs, never bare listen lists: inspect the scheme before any comma
 * splitting. ws/wss stay ws/wss; http/https map to ws/wss keeping full path+query; tcp stays
 * tcp for the real client parser; ssh/relay/unix/pipe and other protocol URLs pass through.
 */
function normalizeProtocolUrl(url: string, scheme: string): string {
  switch (scheme) {
    case "ws":
    case "wss":
    case "http":
    case "https":
      return normalizeSchemeListen(url, scheme);
    case "tcp":
      return normalizeTcpListen(url);
    default:
      return url;
  }
}

/** Normalizes a bare TCP listen target (port, host:port, IPv6 bracket form, wildcard binding). */
function normalizeBareListen(main: string): string {
  if (/^\d+$/.test(main)) return `ws://127.0.0.1:${main}`;
  if (main === "::" || main === "[::]") return DEFAULT_LOCAL_DAEMON_CONNECTION;
  const bracketed = /^\[([^\]]+)\](?::([^:]*))?$/.exec(main);
  if (bracketed) {
    const inner = bracketed[1];
    const port = bracketed[2] ?? "";
    if (inner === "::") return /^\d+$/.test(port) ? `ws://[::1]:${port}` : DEFAULT_LOCAL_DAEMON_CONNECTION;
    return `ws://[${inner}]${port ? `:${port}` : ""}`;
  }
  if (main.startsWith("0.0.0.0")) return `ws://127.0.0.1${main.slice("0.0.0.0".length)}`;
  if (main.startsWith(":")) return /^\d+$/.test(main.slice(1)) ? `ws://127.0.0.1${main}` : DEFAULT_LOCAL_DAEMON_CONNECTION;
  return main.length > 0 ? `ws://${main}` : DEFAULT_LOCAL_DAEMON_CONNECTION;
}

/**
 * Normalize one daemon.listen value using the Paseo server listeners.js + client host-target
 * contract. Socket targets and protocol URLs (ws/wss/http/https/tcp/ssh/relay/unix/pipe/…)
 * are complete targets and are never split on literal commas inside paths, queries or passwords:
 * ws/wss keep their scheme, http/https map to ws/wss, tcp stays tcp for the real parser, and
 * other protocol URLs pass through. Only bare listen lists split on commas and take the first
 * non-empty main address (like getMainListenAddress, with an empty-first fallback); wildcard
 * binds map to loopback; bare numeric ports and an empty authority fall back to the documented
 * local loopback endpoint.
 */
function normalizeDaemonListenTarget(listen: string): string {
  if (isSocketListenTarget(listen)) return listen;
  const protocol = PROTOCOL_URL_RE.exec(listen);
  if (protocol) return normalizeProtocolUrl(listen, protocol[1].toLowerCase());
  const main = listen.split(",").map((entry) => entry.trim()).find((entry) => entry.length > 0);
  if (!main) return DEFAULT_LOCAL_DAEMON_CONNECTION;
  const mainProtocol = PROTOCOL_URL_RE.exec(main);
  if (mainProtocol) return normalizeProtocolUrl(main, mainProtocol[1].toLowerCase());
  return normalizeBareListen(main);
}

/**
 * Resolve the loopback WebSocket of this machine's Paseo daemon from its documented public
 * location. Only the non-secret `daemon.listen` address is read; credentials are never inspected.
 * Linux (`cage`) may configure comma-separated multi-listen, IPv6/wildcard binds, complete
 * ws(s)/http(s)/tcp/ssh/relay protocol URLs, Unix sockets or Windows named pipes; resolve to a
 * target accepted by the real client parser without truncating URLs at literal commas.
 */
export function resolveLocalDaemonConnection(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const explicit = typeof env.PASEO_DAEMON_URL === "string" ? env.PASEO_DAEMON_URL.trim() : "";
  if (explicit.length > 0) return explicit;
  let listen = "127.0.0.1:6767";
  try {
    const paseoHome = (typeof env.PASEO_HOME === "string" && env.PASEO_HOME.trim().length > 0 ? env.PASEO_HOME.trim() : join(home, ".paseo"));
    const config = JSON.parse(readFileSync(join(paseoHome, "config.json"), "utf8")) as { daemon?: { listen?: unknown } };
    if (typeof config.daemon?.listen === "string" && config.daemon.listen.trim().length > 0) listen = config.daemon.listen.trim();
  } catch {
    // Missing/unreadable config keeps Paseo's documented local default.
  }
  return normalizeDaemonListenTarget(listen);
}

interface CallScope {
  readonly signal: AbortSignal;
  failure(): Error;
  dispose(): void;
}

/** Per-read timeout + caller-cancellation scope, independent from the reusable origin lifetime. */
function createCallScope(timeoutMs: number | undefined, external?: AbortSignal): CallScope {
  const effective = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.max(1, Math.floor(timeoutMs))
    : DEFAULT_READ_TIMEOUT_MS;
  const controller = new AbortController();
  let kind: "timeout" | "cancelled" | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onExternalAbort = () => {
    if (controller.signal.aborted) return;
    kind = "cancelled";
    controller.abort();
  };
  if (external?.aborted) {
    kind = "cancelled";
    controller.abort();
  } else {
    external?.addEventListener("abort", onExternalAbort, { once: true });
    timer = setTimeout(() => {
      if (controller.signal.aborted) return;
      kind = "timeout";
      controller.abort();
    }, effective);
    timer.unref?.();
  }
  return {
    signal: controller.signal,
    failure(): Error {
      return kind === "cancelled"
        ? new Error("主机资源事实读取已取消")
        : new Error(`主机资源事实读取超时（${effective} 毫秒）`);
    },
    dispose(): void {
      if (timer !== undefined) clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

/** Observe cancellation of a single SDK promise. Late rejection/fulfillment is always consumed. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, failure: () => Error): Promise<T> {
  if (signal.aborted) {
    promise.then(() => undefined, () => undefined);
    return Promise.reject(failure());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(failure());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createHostFactsReader(options: HostFactsReaderOptions = {}): HostFactsReader {
  const connectTimeoutMs = typeof options.connectTimeoutMs === "number" && Number.isFinite(options.connectTimeoutMs) && options.connectTimeoutMs > 0
    ? options.connectTimeoutMs
    : DEFAULT_CONNECT_TIMEOUT_MS;
  let origin: HostFactsDaemonClient | null = options.origin ?? null;
  /** Strict single-flight: at most one origin is ever created and connected for this reader. */
  let originPromise: Promise<HostFactsDaemonClient> | null = null;
  let closingPromise: Promise<void> | null = null;
  let disposed = false;
  let clientSequence = 0;

  const makeOrigin = async (): Promise<HostFactsDaemonClient> => {
    if (options.createOrigin) return options.createOrigin();
    const { createHostClient } = await loadHostClientSdk();
    clientSequence += 1;
    return createHostClient(options.localConnection ?? resolveLocalDaemonConnection(), {
      clientId: `cho-host-facts-${process.pid}-${clientSequence}-${randomUUID()}`,
      clientType: "cli",
      connectTimeoutMs,
      livenessHeartbeat: false,
      reconnect: { enabled: true },
    });
  };

  const closeClient = async (client: HostFactsDaemonClient | null): Promise<void> => {
    if (!client) return;
    try { await client.close(); } catch { /* best-effort idempotent close */ }
  };

  const createAndConnectOrigin = async (): Promise<HostFactsDaemonClient> => {
    let client: HostFactsDaemonClient | null = null;
    try {
      if (origin) {
        client = origin;
      } else {
        const created = await makeOrigin();
        client = created;
        if (disposed) {
          await closeClient(created);
          throw new Error(READER_CLOSED_MESSAGE);
        }
        // Publish only after creation settled; dispose() tracks originPromise as well, so a
        // resolved client is always either held in `origin` or closed inside this function.
        origin = created;
      }
      if (client.getConnectionState().status !== "connected") {
        await client.connect();
      }
      if (disposed) {
        await closeClient(client);
        if (origin === client) origin = null;
        throw new Error(READER_CLOSED_MESSAGE);
      }
      return client;
    } catch (error) {
      if (client) {
        await closeClient(client);
        if (origin === client) origin = null;
      }
      throw error;
    }
  };

  const ensureOrigin = (): Promise<HostFactsDaemonClient> => {
    if (disposed) return Promise.reject(new Error(READER_CLOSED_MESSAGE));
    if (originPromise) return originPromise;
    const pending = createAndConnectOrigin();
    let tracked: Promise<HostFactsDaemonClient>;
    tracked = pending.catch((error) => {
      if (originPromise === tracked) originPromise = null;
      throw error;
    });
    originPromise = tracked;
    return tracked;
  };

  /** Shared origin invocation for this machine; timeout never tears down the reusable origin. */
  const invokeLocal = async (client: HostFactsDaemonClient, method: string, input: unknown, scope: CallScope): Promise<unknown> => {
    if (scope.signal.aborted) throw scope.failure();
    const pending = client.invokePluginRpc(FACTS_PLUGIN_ID, method, input);
    pending.then(() => undefined, () => undefined);
    return await raceAbort(pending, scope.signal, () => scope.failure());
  };

  /**
   * Exclusive routed call. The routed client is created per read and actively closed on every
   * exit path; openHostRoute timeout cancels its scope instead of leaving a daemon route behind.
   */
  const invokeRemote = async (client: HostFactsDaemonClient, serverId: string, method: string, input: unknown, scope: CallScope): Promise<unknown> => {
    const { createHostClient, createHostChannelTransport } = await loadHostClientSdk();
    if (scope.signal.aborted) throw scope.failure();
    const scopeId = `cho-facts-${randomUUID()}`;
    let routeId: string | null = null;
    let routed: HostFactsDaemonClient | null = null;
    let closing: Promise<void> | null = null;

    const cleanup = (): Promise<void> => {
      if (closing) return closing;
      closing = (async () => {
        if (routed) {
          // routed.close() synchronously closes its transport/route before awaiting teardown.
          try { await routed.close(); } catch { /* best-effort exclusive handle release */ }
        } else if (routeId) {
          try { client.closeHostRoute(routeId); } catch { /* route already gone */ }
        } else {
          // openHostRoute may still be pending: cancel by scopeId so the daemon drops it at once.
          try { client.cancelHostRoute(scopeId); } catch { /* origin disconnected */ }
        }
        // Yield macrotasks so the close frame is flushed and the peer has observed route release
        // before this call returns (timeout and success paths alike).
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      })();
      return closing;
    };
    const onAbort = () => { void cleanup(); };
    scope.signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (scope.signal.aborted) throw scope.failure();
      const opening = client.openHostRoute(serverId, scopeId);
      opening.then(
        (lateRouteId) => {
          if (scope.signal.aborted) {
            try { client.closeHostRoute(lateRouteId); } catch { /* route/origin already closed */ }
          }
        },
        () => undefined,
      );
      routeId = await raceAbort(opening, scope.signal, () => scope.failure());
      if (scope.signal.aborted) throw scope.failure();

      const codecs = client.getFrameCodecs();
      routed = createHostClient("ws://routed-host/ws", {
        clientId: scopeId,
        clientType: "cli",
        appVersion: "0.22.4",
        connectTimeoutMs,
        livenessHeartbeat: false,
        reconnect: { enabled: false },
        ...(codecs.length > 0 ? { frameCodecs: codecs } : { frameCodecs: [] }),
        transportFactory: createHostChannelTransport(client, serverId, scopeId, routeId),
      });
      const connecting = routed.connect();
      connecting.catch(() => undefined);
      await raceAbort(connecting, scope.signal, () => scope.failure());
      if (scope.signal.aborted) throw scope.failure();

      const invoking = routed.invokePluginRpc(FACTS_PLUGIN_ID, method, input);
      invoking.catch(() => undefined);
      const result = await raceAbort(invoking, scope.signal, () => scope.failure());
      if (scope.signal.aborted) throw scope.failure();
      await cleanup();
      return result;
    } catch (error) {
      await cleanup();
      if (scope.signal.aborted) throw scope.failure();
      throw error;
    } finally {
      scope.signal.removeEventListener("abort", onAbort);
    }
  };

  const withOrigin = async <T>(scope: CallScope, run: (client: HostFactsDaemonClient) => Promise<T>): Promise<T> => {
    if (disposed) throw new Error(READER_CLOSED_MESSAGE);
    try {
      if (scope.signal.aborted) throw scope.failure();
      let client: HostFactsDaemonClient;
      try {
        client = await raceAbort(ensureOrigin(), scope.signal, () => scope.failure());
      } catch (error) {
        if (scope.signal.aborted) throw scope.failure();
        throw error;
      }
      if (disposed) throw new Error(READER_CLOSED_MESSAGE);
      if (scope.signal.aborted) throw scope.failure();
      return await run(client);
    } finally {
      scope.dispose();
    }
  };

  return {
    async read(serverId: string, readOptions: HostFactsReadOptions = {}): Promise<unknown> {
      if (disposed) throw new Error(READER_CLOSED_MESSAGE);
      const target = typeof serverId === "string" ? serverId.trim() : "";
      if (target.length === 0) throw new Error("主机资源事实目标无效");
      const scope = createCallScope(readOptions.timeoutMs, readOptions.signal);
      return await withOrigin(scope, async (client) => {
        // DaemonClient.invokePluginRpc targets the daemon this socket is connected to. The origin
        // serves this machine; each remote server gets its own routed real DaemonClient above.
        if (client.getLastServerInfoMessage()?.serverId === target) {
          return await invokeLocal(client, FACTS_RPC_NAME, {}, scope);
        }
        return await invokeRemote(client, target, FACTS_RPC_NAME, {}, scope);
      });
    },
    async invoke(method: string, input: unknown = {}, invokeOptions: HostFactsReadOptions = {}): Promise<unknown> {
      if (disposed) throw new Error(READER_CLOSED_MESSAGE);
      const rpcMethod = typeof method === "string" ? method.trim() : "";
      if (!rpcMethod) throw new Error("插件 RPC 方法无效");
      const scope = createCallScope(invokeOptions.timeoutMs, invokeOptions.signal);
      return await withOrigin(scope, async (client) => {
        const localServerId = client.getLastServerInfoMessage()?.serverId;
        const requestedTarget = typeof invokeOptions.serverId === "string" ? invokeOptions.serverId.trim() : "";
        if (!requestedTarget || (localServerId && localServerId === requestedTarget)) {
          return await invokeLocal(client, rpcMethod, input, scope);
        }
        return await invokeRemote(client, requestedTarget, rpcMethod, input, scope);
      });
    },
    dispose(): Promise<void> {
      if (closingPromise) return closingPromise;
      disposed = true;
      closingPromise = (async () => {
        const pending = originPromise;
        const current = origin;
        // Actively closing a connecting/connected origin unblocks any pending connect immediately.
        if (current) {
          await closeClient(current);
          if (origin === current) origin = null;
        }
        if (pending) {
          try { await pending; } catch { /* creation/connect observed disposal and closed itself */ }
        }
        // Include a creation that became in-flight between our snapshot and setting disposed=true.
        const latest = originPromise;
        if (latest && latest !== pending) {
          try { await latest; } catch { /* fail-closed */ }
        }
        const leftover = origin;
        origin = null;
        originPromise = null;
        if (leftover && leftover !== current) await closeClient(leftover);
      })();
      return closingPromise;
    },
  };
}
