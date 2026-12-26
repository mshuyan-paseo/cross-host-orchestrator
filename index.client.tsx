import { Platform } from "react-native";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { CrossHostOrchestratorSettings } from "./client/settings.tsx";
import { HostResourcesSidebarItem } from "./client/host-resources.tsx";
import { registerHostResourcesExecutor } from "./client/host-resources-pool.ts";
import { createServerIdResolver } from "./client/server-id-resolver.ts";
import { getHostResourcesRpc } from "./shared/host-resources.ts";

export default function contribute(client: PluginClientContext) {
  // R144: each connected host installation registers its own read-only getHostResources
  // executor in the shared pool, bound to its own daemon serverId (best-effort self lookup).
  const resourcesRegistration = registerHostResourcesExecutor(async () => await client.rpc(getHostResourcesRpc, {}));
  const serverIdResolver = createServerIdResolver({
    fetchSelfServerId: async () => {
      const directory = await client.paseo.hosts.list();
      return directory?.self?.serverId;
    },
    onResolved: (selfId) => { resourcesRegistration.setServerId(selfId); },
  });
  serverIdResolver.start();

  const isMobile = Platform.OS === "ios" || Platform.OS === "android";
  const sidebarContribution = {
    id: "host-resources",
    title: "多机资源",
    Component: HostResourcesSidebarItem,
  };
  const removeSidebar = isMobile
    ? client.addSidebarHeaderItem(sidebarContribution)
    : client.addSidebarFooterItem(sidebarContribution);
  const removeSettings = client.addSettingsScreen({
    id: "cross-host-orchestrator",
    title: "跨主机主控",
    icon: "Server",
    Component: CrossHostOrchestratorSettings,
  });
  return () => {
    removeSettings();
    removeSidebar();
    serverIdResolver.cancel();
    resourcesRegistration.unregister();
  };
}
