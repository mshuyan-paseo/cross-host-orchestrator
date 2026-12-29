import type { AgentToolContext } from "@getpaseo/plugin/server";

/**
 * R217 (Wave 2A) — the single authority for the long-lived "service identity" PaseoApi.
 *
 * Paseo 0.23.0 exposes the plugin-scope service-account API as `PluginServerContext.paseo`
 * (`@getpaseo/plugin/dist/server/contracts.d.ts`: recommended for background timers/webhooks and
 * privileged actions) for the whole plugin lifetime. By contrast, an RPC handler's
 * `context.paseo` is caller-scoped: `@getpaseo/server@0.23.0` disposes it as soon as the handler
 * promise settles and every later use throws:
 *   "Caller-scoped context.paseo cannot be used after its handler returned; use the current
 *    handler's context.paseo or server.paseo."
 * Background work (1s doorbell beat, DSH policy ticks/reminders/cooldown recovery, notice delivery)
 * therefore MUST resolve its API here and never from an RPC handler argument.
 *
 * 0.22.4 transitional compatibility: that host has no `server.paseo`; its `context.paseo` was a
 * plugin-level singleton that stayed valid after a call returned. Only in that case the resolver
 * keeps ONE lazy legacy capture: a hook/tool API is preferred (plugin-scope on both host lines),
 * otherwise the first legacy RPC API is adopted. Once any API is owned it is never overwritten by
 * later calls, and on 0.23.0+ `server.paseo` is fixed at `contribute(server)` time so every
 * capture becomes a pure no-op. When all hosts run 0.23.0+ the legacy branch can be deleted.
 *
 * Derived from the SDK's own tool context type so this module never imports `@getpaseo/client`.
 */
export type PaseoServiceApi = AgentToolContext["paseo"];

export interface ServicePaseoSource {
  /** True when bound to the 0.23.0+ `server.paseo` service identity fixed at contribute time. */
  readonly fromServer: boolean;
  /** The long-lived service identity API, or null while a legacy host has captured none yet. */
  get(): PaseoServiceApi | null;
  /**
   * Capture an API observed in a hook or agent tool (plugin-scope service account on 0.23.0+,
   * plugin-level singleton on 0.22.4). Never replaces `server.paseo`; on legacy hosts it is
   * preferred over the RPC fallback capture.
   */
  captureLongLived(paseo: PaseoServiceApi | null | undefined): PaseoServiceApi | null;
  /**
   * 0.22.4 only: adopt the first caller API observed by an RPC handler so background work can
   * start before any hook/tool fires. No-op once an API is owned or when `server.paseo` exists.
   */
  captureLegacyRpc(paseo: PaseoServiceApi | null | undefined): PaseoServiceApi | null;
}

function isUsableApi(value: unknown): value is PaseoServiceApi {
  return value !== null && typeof value === "object";
}

/** Read 0.23.0+ `PluginServerContext.paseo` through a structural cast (0.22.4 typings lack it). */
export function readServerPaseo(server: unknown): PaseoServiceApi | null {
  const candidate = (server as { paseo?: unknown } | null | undefined)?.paseo;
  return isUsableApi(candidate) ? candidate : null;
}

/**
 * Create the service-identity resolver. Pass the plugin server context in production. Passing
 * `null` yields a standalone legacy source (used by directly-constructed services/tests where
 * the caller seeds the first long-lived API via the existing attach/context parameters).
 */
export function createServicePaseoSource(server?: unknown): ServicePaseoSource {
  const serverApi = readServerPaseo(server);
  if (serverApi) {
    // 0.23.0+: the service identity is fixed for the plugin lifetime. Nothing may overwrite it.
    return {
      fromServer: true,
      get: () => serverApi,
      captureLongLived: () => serverApi,
      captureLegacyRpc: () => serverApi,
    };
  }
  // 0.22.4 transitional fallback: one lazy capture, never overwritten once owned.
  let captured: PaseoServiceApi | null = null;
  let capturedFromLongLived = false;
  return {
    fromServer: false,
    get: () => captured,
    captureLongLived(paseo) {
      if (!isUsableApi(paseo)) return captured;
      if (!captured || !capturedFromLongLived) {
        captured = paseo;
        capturedFromLongLived = true;
      }
      return captured;
    },
    captureLegacyRpc(paseo) {
      if (!isUsableApi(paseo)) return captured;
      if (captured === null) captured = paseo;
      return captured;
    },
  };
}
