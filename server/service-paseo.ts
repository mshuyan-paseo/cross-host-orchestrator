import type { AgentToolContext } from "@getpaseo/plugin/server";

/**
 * R226 (Wave 2B) — Paseo 0.23.0-only service identity.
 *
 * `server.paseo` is the plugin's long-lived `plugin:<id>` service-account API, fixed for the whole
 * plugin lifetime. It is required: this plugin no longer supports hosts without it, no longer
 * captures hook/tool/RPC caller APIs, and fails closed at contribution time when the host does not
 * provide the real service identity. RPC handlers use their caller-scoped `context.paseo` only
 * inside their own awaited work; background schedulers/policy/correction use this fixed handle.
 *
 * Derived from the SDK's own tool context type so this module never imports `@getpaseo/client`.
 */
export type PaseoServiceApi = AgentToolContext["paseo"];

export interface ServicePaseoSource {
  /** Always true: the source is bound to the host-provided `server.paseo` at contribution time. */
  readonly fromServer: true;
  /** The fixed long-lived service identity API. */
  get(): PaseoServiceApi;
}

/** Fail closed unless the 0.23.0+ host supplied a real `server.paseo` service identity. */
export function requireServerPaseo(server: unknown): PaseoServiceApi {
  const candidate = (server as { paseo?: unknown } | null | undefined)?.paseo;
  if (candidate === null || typeof candidate !== "object") {
    throw new Error("cross-host-orchestrator requires Paseo >= 0.23.0: server.paseo service identity is unavailable");
  }
  return candidate as PaseoServiceApi;
}

/** Fixed source wrapper for embedders/tests; construction fails closed unless bound to server.paseo. */
export function createServicePaseoSource(server: unknown): ServicePaseoSource {
  const paseo = requireServerPaseo(server);
  return {
    fromServer: true,
    get: () => paseo,
  };
}
