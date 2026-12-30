import { Platform } from "react-native";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { CrossHostOrchestratorSettings } from "./client/settings.tsx";
import { HostResourcesSidebarItem, MobileHostResourceBarSlot } from "./client/host-resources.tsx";
import { callDshPolicyViewCompat, registerHostResourcesExecutor } from "./client/host-resources-pool.ts";
import { createServerIdResolver } from "./client/server-id-resolver.ts";
import { getHostResourcesRpc } from "./shared/host-resources.ts";
import { getOrchestratorViewRpc, setSchedulerControlRpc } from "./shared/scheduler.ts";
import { registerSidebarTopSlot } from "./shared/sidebar-top-slot.ts";
import { registerDshPolicyExecutor } from "./client/dsh-policy-section.tsx";
import { dshPolicyActionRpc, getDshPolicyViewRpc } from "./shared/dsh-policy.ts";

export default function contribute(client: PluginClientContext) {
  // R144: each connected host installation registers its own read-only getHostResources
  // executor in the shared pool, bound to its own daemon serverId (best-effort self lookup).
  // R250: the directory-driven wake callback below stays a stable closure over the resolver
  // created a few lines later, so registration order never blocks wiring.
  let wakeServerIdResolver = () => {};
  const resourcesRegistration = registerHostResourcesExecutor(
    async () => await client.rpc(getHostResourcesRpc, {}),
    undefined,
    {
      invokeView: async () => await client.rpc(getOrchestratorViewRpc, {}),
      invokeControl: async (input) => await client.rpc(setSchedulerControlRpc, input),
      onWake: () => { wakeServerIdResolver(); },
    },
  );
  // R200 stage 2: bind this host installation's real RPCs for the DSH policy settings section.
  const dshPolicyRegistration = registerDshPolicyExecutor(
    // R202: on-demand/manual reads omit the hint (legacy {} stays manual); the 15s settings-page
    // background poll explicitly asks the server to respect the absent-plugin cooldown and falls
    // back once to {} when a mixed-version old v0.13.0 server rejects the unknown additive field.
    async (options) => await callDshPolicyViewCompat(async (input) => await client.rpc(getDshPolicyViewRpc, input), options),
    async (input) => await client.rpc(dshPolicyActionRpc, input),
  );
  const serverIdResolver = createServerIdResolver({
    fetchSelfServerId: async () => {
      const directory = await client.paseo.hosts.list();
      return directory?.self?.serverId;
    },
    onResolved: (selfId) => {
      resourcesRegistration.setServerId(selfId);
      dshPolicyRegistration.setServerId(selfId);
    },
  });
  wakeServerIdResolver = () => { serverIdResolver.refresh(); };
  serverIdResolver.start();

  // R144 r2 M-06: host-directory changes wake the bounded retry immediately; if the directory
  // snapshot already carries an authoritative self id, bind it right away. The observer is
  // optional (older hosts/test doubles may only expose hosts.list), and is always released.
  let releaseDirectoryObservation = () => {};
  const hostsApi = (client as unknown as {
    paseo?: {
      hosts?: {
        observe?: () => {
          subscribe?: (observer: { snapshot: (directory: unknown) => void; update: () => void; error?: (error: unknown) => void }) => (() => void) | void;
          ready?: Promise<unknown>;
          release?: () => Promise<void> | void;
        };
      };
    };
  }).paseo?.hosts;
  if (hostsApi && typeof hostsApi.observe === "function") {
    try {
      const observation = hostsApi.observe();
      const onDirectory = (directory: unknown) => {
        const selfId = (directory as { self?: { serverId?: unknown } } | null | undefined)?.self?.serverId;
        if (typeof selfId === "string" && selfId.trim().length > 0) {
          resourcesRegistration.setServerId(selfId);
          dshPolicyRegistration.setServerId(selfId);
        }
        serverIdResolver.refresh();
      };
      let unsubscribe: (() => void) | void;
      if (observation && typeof observation.subscribe === "function") {
        unsubscribe = observation.subscribe({
          snapshot: (snapshot) => { onDirectory(snapshot); },
          update: () => { serverIdResolver.refresh(); },
          error: () => {},
        });
      }
      Promise.resolve(observation?.ready).then((snapshot) => { if (snapshot) onDirectory(snapshot); }, () => {});
      releaseDirectoryObservation = () => {
        try { unsubscribe?.(); } catch { /* best effort */ }
        try {
          const released = observation?.release?.();
          if (released && typeof (released as Promise<void>).catch === "function") (released as Promise<void>).catch(() => {});
        } catch { /* best effort */ }
      };
    } catch {
      // Directory observation is best-effort; the perpetual bounded retry loop still recovers.
    }
  }

  const isMobile = Platform.OS === "ios" || Platform.OS === "android";
  // R164: the mobile top resource bar is entirely CHO-owned and published through the generic
  // sidebar top slot registry. The slot component self-gates to native iOS/Android, compact
  // layouts or viewports <=640px and returns null on wide PC (which keeps addSidebarFooterItem
  // below, so the two bars can never duplicate).
  const unregisterMobileResourceBar = registerSidebarTopSlot({
    id: "cross-host-orchestrator:mobile-resource-bar",
    order: 10,
    Component: MobileHostResourceBarSlot,
  });
  const sidebarContribution = {
    id: "host-resources",
    title: "多机资源",
    Component: HostResourcesSidebarItem,
  };
  // R148: mobile no longer registers addSidebarHeaderItem (the Paseo host wraps every header item
  // in an unremovable collapsible "插件 ▾" group). R149 renders the mobile multi-host bar directly
  // inside the host sidebar view, right below the official quota bar. Only the non-mobile PC
  // sidebar footer item stays here; the read-only getHostResources executor pool and server RPC
  // above remain registered and fully functional on every platform including iOS/Android.
  const removeSidebar = isMobile
    ? () => {}
    : client.addSidebarFooterItem(sidebarContribution);
  const removeSettings = client.addSettingsScreen({
    id: "cross-host-orchestrator",
    title: "跨主机主控",
    icon: "Server",
    Component: CrossHostOrchestratorSettings,
  });
  return () => {
    releaseDirectoryObservation();
    unregisterMobileResourceBar();
    removeSettings();
    removeSidebar();
    serverIdResolver.cancel();
    resourcesRegistration.unregister();
    dshPolicyRegistration.unregister();
  };
}
