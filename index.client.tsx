import type { PluginClientContext } from "@getpaseo/plugin/client";
import { CrossHostOrchestratorSettings } from "./client/settings.tsx";

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({
    id: "cross-host-orchestrator",
    title: "跨主机主控",
    icon: "Server",
    Component: CrossHostOrchestratorSettings,
  });
}
