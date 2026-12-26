import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * R151 r2 M-01 — real remote plugin-RPC transport.
 *
 * `createPaseoApi()` is only the high-level action facade: in @getpaseo/client 0.22.4 its returned
 * object has no `invokePluginRpc`. That method lives on `DaemonClient`. We therefore keep a real
 * `DaemonClient` (created by the public `@getpaseo/client/node` `createHostClient`) connected to
 * this machine's daemon, and for each remote server open the same authenticated host route the SDK
 * uses internally: `createHostChannelTransport(origin, serverId, scopeId, routeId)` feeds a routed
 * real `DaemonClient`, whose `invokePluginRpc(pluginId, method, {})` emits genuine
 * `plugin.rpc.invoke.request` frames and returns the validated remote `get-host-resources` output.
 *
 * No credentials are read or logged here: the local daemon trusts this machine's loopback WebSocket
 * (the same local transport used by the CLI), and remote reachability/permissions remain owned by
 * the daemon's host registry. The reader is facts-only; it never writes metadata or files.
 */

const FACTS_PLUGIN_ID = "cross-host-orchestrator";
const FACTS_RPC_NAME = "cross-host-orchestrator.get-host-resources";
const DEFAULT_CONNECT_TIMEOUT_MS = 2_500;

/** Structural subset of the real @getpaseo/client 0.22.4 DaemonClient used here. */
export interface HostFactsDaemonClient {
  invokePluginRpc(pluginId: string, method: string, input: unknown): Promise<unknown>;
  getConnectionState(): { status: string };
  getLastServerInfoMessage(): { serverId?: string } | null | undefined;
  getFrameCodecs(): readonly unknown[];
  openHostRoute(serverId: string, scopeId: string): Promise<string>;
  closeHostRoute(routeId: string): void;
  connect(): Promise<void>;
  close(): Promise<void>;
}

interface HostClientSdk {
  createHostClient: (connection: string, config: Record<string, unknown>) => HostFactsDaemonClient;
  createHostChannelTransport: (origin: HostFactsDaemonClient, serverId: string, scopeId: string, routeId: string, link?: boolean) => unknown;
}

let sdkPromise: Promise<HostClientSdk> | null = null;

/**
 * Load the host-provided @getpaseo/client/node runtime. A type-only import keeps the plugin
 * server bundle self-contained for Paseo's managed-install compiler (which has no node_modules);
 * resolution is anchored to the already-running host plugin process (process.argv[1], inside the
 * installed Paseo app.asar), then to this module as a development/test fallback.
 */
async function loadHostClientSdk(): Promise<HostClientSdk> {
  if (!sdkPromise) {
    sdkPromise = (async () => {
      const anchors = [process.argv[1], import.meta.url].filter((value): value is string => typeof value === "string" && value.length > 0);
      for (const anchor of anchors) {
        try {
          const requireFromAnchor = createRequire(anchor.startsWith("file:") ? anchor : pathToFileURL(anchor).href);
          const entry = requireFromAnchor.resolve("@getpaseo/client/node");
          const loaded = (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
          if (typeof loaded.createHostClient !== "function" || typeof loaded.createHostChannelTransport !== "function") continue;
          return {
            createHostClient: loaded.createHostClient as unknown as HostClientSdk["createHostClient"],
            createHostChannelTransport: loaded.createHostChannelTransport as unknown as HostClientSdk["createHostChannelTransport"],
          };
        } catch {
          // Try the next runtime anchor; never echo module paths or auth material.
        }
      }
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
  read(serverId: string): Promise<unknown>;
  dispose(): Promise<void>;
}

export interface HostFactsReaderOptions {
  /** Real DaemonClient (tests inject one backed by a mock transport; production omits this). */
  origin?: HostFactsDaemonClient;
  /** Optional factory used to create the real local DaemonClient lazily. */
  createOrigin?: () => HostFactsDaemonClient;
  connectTimeoutMs?: number;
  /** Optional explicit local daemon connection; production resolves PASEO_DAEMON_URL/config listen. */
  localConnection?: string;
}

/**
 * Resolve the loopback WebSocket of this machine's Paseo daemon from its documented public
 * location. Only the non-secret `daemon.listen` address is read; credentials are never inspected.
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
  let authority = listen.replace(/^(?:wss?|https?):\/\//i, "").split("/")[0] ?? "";
  if (authority.startsWith("0.0.0.0:")) authority = `127.0.0.1:${authority.slice("0.0.0.0:".length)}`;
  else if (authority.startsWith("[::]:")) authority = `[::1]:${authority.slice("[::]:".length)}`;
  else if (authority === "::" || authority === "[::]") authority = "127.0.0.1:6767";
  return `ws://${authority}`;
}

export function createHostFactsReader(options: HostFactsReaderOptions = {}): HostFactsReader {
  const connectTimeoutMs = typeof options.connectTimeoutMs === "number" && Number.isFinite(options.connectTimeoutMs) && options.connectTimeoutMs > 0
    ? options.connectTimeoutMs
    : DEFAULT_CONNECT_TIMEOUT_MS;
  let origin: HostFactsDaemonClient | null = options.origin ?? null;
  let connectPromise: Promise<HostFactsDaemonClient> | null = null;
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

  const ensureOrigin = async (): Promise<HostFactsDaemonClient> => {
    if (disposed) throw new Error("主机资源事实读取器已关闭");
    if (!origin) origin = await makeOrigin();
    const current = origin;
    if (current.getConnectionState().status === "connected") return current;
    if (!connectPromise) {
      connectPromise = current.connect().then(
        () => current,
        (error) => {
          connectPromise = null;
          throw error;
        },
      );
    }
    return await connectPromise;
  };

  /** Real routed DaemonClient -> DaemonClient.invokePluginRpc; always closes route and socket. */
  const invokeRemote = async (client: HostFactsDaemonClient, serverId: string): Promise<unknown> => {
    const { createHostChannelTransport, createHostClient } = await loadHostClientSdk();
    const scopeId = `cho-facts-${randomUUID()}`;
    const routeId = await client.openHostRoute(serverId, scopeId);
    let routed: HostFactsDaemonClient | null = null;
    try {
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
      await routed.connect();
      return await routed.invokePluginRpc(FACTS_PLUGIN_ID, FACTS_RPC_NAME, {});
    } finally {
      if (routed) {
        try { await routed.close(); } catch { /* best-effort route/socket release */ }
      } else {
        try { client.closeHostRoute(routeId); } catch { /* route never opened */ }
      }
    }
  };

  return {
    async read(serverId: string): Promise<unknown> {
      const target = typeof serverId === "string" ? serverId.trim() : "";
      if (target.length === 0) throw new Error("主机资源事实目标无效");
      const client = await ensureOrigin();
      // DaemonClient.invokePluginRpc is local-host scoped by the wire protocol. A routed real
      // DaemonClient targets the remote daemon; the local serverId can be invoked on the origin.
      if (client.getLastServerInfoMessage()?.serverId === target) {
        return await client.invokePluginRpc(FACTS_PLUGIN_ID, FACTS_RPC_NAME, {});
      }
      return await invokeRemote(client, target);
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const current = origin;
      origin = null;
      try { await connectPromise?.catch(() => undefined); } catch { /* ignore */ }
      connectPromise = null;
      if (current) {
        try { await current.close(); } catch { /* best effort */ }
      }
    },
  };
}
