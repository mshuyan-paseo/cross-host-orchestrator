import { randomUUID } from "node:crypto";
import { resolveLocalDaemonConnection } from "./host-facts-client.ts";
import type { AgTierSetter } from "./ag-tier-correction.ts";

/**
 * R200 A4 official setter: the low-level DaemonClient returned by the public
 * `@getpaseo/client/node` createHostClient exposes `setAgentThinkingOption(agentId, thinkingOptionId)`
 * (see @getpaseo/client 0.22.4 dist/daemon-client-core.d.ts:1341 and dist/index.js:3456+).
 * It sends the official `set_agent_thinking_request` handled by Paseo server
 * AgentManager.setAgentThinkingOption (agent-manager.js:2916-2943), which updates config/runtimeInfo
 * and emits agent_state. Only the local loopback daemon of THIS host is connected.
 */
export interface OfficialAgTierSetter extends AgTierSetter {
  close(): Promise<void>;
}

export async function createOfficialAgTierSetter(connection: string = resolveLocalDaemonConnection()): Promise<OfficialAgTierSetter> {
  const { createHostClient } = await import("@getpaseo/client/node");
  const client = createHostClient(connection, {
    clientId: `cho-ag-tier-correction-${process.pid}-${randomUUID()}`,
    clientType: "cli",
    connectTimeoutMs: 5_000,
    livenessHeartbeat: false,
    reconnect: { enabled: false },
  });
  await client.connect();
  return {
    async setAgentThinkingOption(agentId: string, thinkingOptionId: string): Promise<void> {
      await client.setAgentThinkingOption(agentId, thinkingOptionId);
    },
    async close(): Promise<void> {
      try { await client.close(); } catch { /* best-effort idempotent close */ }
    },
  };
}
