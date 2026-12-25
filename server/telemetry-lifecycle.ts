import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApiLike } from "./target-host-client.ts";
import type { HostTelemetryPublisher } from "./host-telemetry.ts";

/**
 * R123 — observe-only lifecycle wiring for the target-side telemetry publisher.
 *
 * These `agent.turn.before` / `agent.turn.after` handlers never return prompt content and never
 * modify a turn: they only capture the local Paseo API and maintain the in-memory set of active
 * local turns so the publisher knows whether the host is in a working state (60s keepalive) or
 * idle (zero writes). Keeping this wiring in its own module preserves the R115 contract that
 * `index.server.ts` itself only registers the `agent.open.before` hook.
 */
export function registerHostTelemetryLifecycle(
  server: Pick<PluginServerContext, "addHook">,
  publisher: Pick<HostTelemetryPublisher, "setPaseo" | "onTurnStarted" | "onTurnEnded">,
  onPaseo?: (paseo: PaseoApiLike) => void,
): () => void {
  const removeBefore = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    onPaseo?.(paseo);
    publisher.setPaseo(paseo);
    if (agent && typeof agent.id === "string") publisher.onTurnStarted(agent.id);
  });
  const removeAfter = server.addHook("agent.turn.after", async ({ agent }, { paseo }) => {
    onPaseo?.(paseo);
    publisher.setPaseo(paseo);
    if (agent && typeof agent.id === "string") publisher.onTurnEnded(agent.id);
  });
  return () => {
    removeBefore();
    removeAfter();
  };
}
