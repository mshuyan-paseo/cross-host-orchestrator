import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  crossHostOrchestratorSettings,
  DEFAULT_CROSS_HOST_SETTINGS,
  type CrossHostOrchestratorSettingsValues,
} from "./shared/settings.ts";
import { buildCrossHostPrompt, shouldInjectCrossHostOrchestrator } from "./shared/prompt.ts";
import { createListTargetProjectsTool } from "./server/target-projects-tool.ts";
import { createArchiveRemoteAgentTool, createArchiveRemoteWorkspaceTool } from "./server/remote-archive-tools.ts";
import { createNotificationDelivery } from "./server/notification-delivery.ts";
import { createHostLoadService } from "./server/host-load.ts";
import { createHostFactsReader } from "./server/host-facts-client.ts";
import { createListHostLoadTool } from "./server/host-load-tool.ts";
import { applySchedulerControl, createDoorbellScheduler } from "./server/doorbell-scheduler.ts";
import { registerSchedulerLifecycle } from "./server/scheduler-lifecycle.ts";
import type { PaseoApiLike } from "./server/target-host-client.ts";
import { createHostResourcesService, type HostResourcesPaseoLike } from "./server/host-resources.ts";
import { getHostResourcesRpc } from "./shared/host-resources.ts";
import { getOrchestratorViewRpc, setSchedulerControlRpc, type OrchestratorRole } from "./shared/scheduler.ts";
import {
  getDshSupplierFactsRpc,
  getDshSupplierPolicyViewRpc,
  restoreDshSupplierRpc,
  syncDshSupplierPolicyRpc,
} from "./shared/dsh-supplier-policy.ts";
import { createDshSupplierPolicyService, registerDshSupplierPolicyHooks } from "./server/dsh-supplier-policy.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(crossHostOrchestratorSettings);
  let state:
    | { status: "ready"; values: CrossHostOrchestratorSettingsValues }
    | { status: "invalid"; error: string }
    | { status: "loading" } = { status: "loading" };
  let disposed = false;
  let seenSubscribeUpdate = false;
  let attachedPaseo: PaseoApiLike | null = null;

  const updateState = (next: typeof state) => {
    state = next;
  };

  const listTargetProjectsTool = createListTargetProjectsTool({
    getSettings: () => (state.status === "ready" ? state.values : DEFAULT_CROSS_HOST_SETTINGS),
  });

  const resolveRole = (): OrchestratorRole => {
    if (state.status !== "ready") return "worker";
    const values = state.values;
    const hasTargets = Array.isArray(values.targetHosts) && values.targetHosts.length > 0;
    const hasControllerConfig = (values.controllerLabel ?? "").trim().length > 0;
    return values.enabled === true && (hasTargets || hasControllerConfig) ? "controller" : "worker";
  };
  const hostFactsReader = createHostFactsReader();
  const dshSupplierPolicyService = createDshSupplierPolicyService({
    isController: () => resolveRole() === "controller",
    getTargetHosts: () => (state.status === "ready" ? state.values.targetHosts ?? [] : []),
    invokeRemote: async (serverId, document, options) => {
      if (attachedPaseo) dshSupplierPolicyService.attachPaseo(attachedPaseo);
      return await hostFactsReader.invoke(syncDshSupplierPolicyRpc.name, document, { serverId, timeoutMs: options.timeoutMs });
    },
    fetchRemoteFacts: async (serverId, options) => {
      if (attachedPaseo) dshSupplierPolicyService.attachPaseo(attachedPaseo);
      return await hostFactsReader.invoke(getDshSupplierFactsRpc.name, {}, { serverId, timeoutMs: options.timeoutMs });
    },
  });

  // R151 layer 1: the ONLY physical capacity source. Every host serves its own pure in-memory
  // snapshot (one CPU tick ring -> short cpuPercent + 60s cpuAvg60s, real available memory,
  // runningCount / dshRunningCount). Registered unconditionally; never writes disk or metadata.
  const hostResourcesService = createHostResourcesService({
    getScheduling: () =>
      state.status === "ready"
        ? {
            paused: state.values.paused === true,
            role: state.values.hostRole ?? "interactive",
            controller: (state.values.controllerLabel ?? "").trim().length > 0,
          }
        : null,
  });
  if (typeof server.handle === "function") {
    server.handle(getHostResourcesRpc, async (_input, context) => {
      const paseo = context?.paseo as unknown as PaseoApiLike | null | undefined;
      if (paseo) {
        attachedPaseo = paseo;
        dshSupplierPolicyService.attachPaseo(paseo);
      }
      return await hostResourcesService.getSnapshot(paseo as unknown as HostResourcesPaseoLike | null);
    });
    server.handle(syncDshSupplierPolicyRpc, async (input) => dshSupplierPolicyService.applySyncedPolicy(input));
    server.handle(getDshSupplierFactsRpc, async () => dshSupplierPolicyService.getSnapshotFields());
    server.handle(getDshSupplierPolicyViewRpc, async (_input, context) => {
      const paseo = context?.paseo as PaseoApiLike | null | undefined;
      if (paseo) {
        attachedPaseo = paseo;
        dshSupplierPolicyService.attachPaseo(paseo);
      }
      await readyPromise;
      await dshSupplierPolicyService.syncDshFactsFromTargets();
      return { dshSuppliers: dshSupplierPolicyService.getSupplierViews() };
    });
    server.handle(restoreDshSupplierRpc, async (input, context) => {
      const paseo = context?.paseo as PaseoApiLike | null | undefined;
      if (paseo) {
        attachedPaseo = paseo;
        dshSupplierPolicyService.attachPaseo(paseo);
      }
      await readyPromise;
      await dshSupplierPolicyService.restoreSupplier(input.supplier);
      return { dshSuppliers: dshSupplierPolicyService.getSupplierViews() };
    });
  }

  // R151 layer 3: the controller aggregates pure facts (local direct read, remote bounded RPC with
  // error backoff) for list_host_load, the one-shot doorbell state machine and the authoritative view.
  // M-01: remote reads use a real DaemonClient.invokePluginRpc-backed reader; createPaseoApi itself
  // exposes no such method in @getpaseo/client 0.22.4.
  const hostLoadService = createHostLoadService({
    getSettings: () => (state.status === "ready" ? state.values : null),
    getRole: resolveRole,
    readHostFacts: async ({ serverId, api, isSelf }) => {
      if (isSelf) return await hostResourcesService.getSnapshot(api as unknown as HostResourcesPaseoLike);
      return await hostFactsReader.read(serverId);
    },
  });
  const doorbellScheduler = createDoorbellScheduler({
    service: hostLoadService,
    getRole: resolveRole,
  });
  // Still exactly ONE scheduler MCP tool: list_host_load. No second/third dispatch tool exists.
  const listHostLoadTool = createListHostLoadTool({ service: hostLoadService, scheduler: doorbellScheduler, dshPolicy: dshSupplierPolicyService });
  if (typeof server.handle === "function") {
    server.handle(getOrchestratorViewRpc, async (_input, context) => {
      await readyPromise;
      const paseo = context?.paseo as PaseoApiLike | null | undefined;
      if (paseo) {
        attachedPaseo = paseo;
        dshSupplierPolicyService.attachPaseo(paseo);
      }
      doorbellScheduler.attachPaseo(paseo);
      return await doorbellScheduler.buildView(paseo);
    });
    server.handle(setSchedulerControlRpc, async (input, context) => {
      await readyPromise;
      const paseo = context?.paseo as PaseoApiLike | null | undefined;
      if (paseo) {
        attachedPaseo = paseo;
        dshSupplierPolicyService.attachPaseo(paseo);
      }
      doorbellScheduler.attachPaseo(paseo);
      return await applySchedulerControl(doorbellScheduler, input, paseo);
    });
  }

  // Dispatch 106-B: native cross-host soft archive through the public SDK; no settings needed.
  const archiveRemoteAgentTool = createArchiveRemoteAgentTool();
  const archiveRemoteWorkspaceTool = createArchiveRemoteWorkspaceTool();

  const notificationDelivery = createNotificationDelivery({
    addHook: (name, handler) => server.addHook(name, handler),
    // Dispatch 240-L: delivery is enabled ONLY once the saved settings are authoritative.
    getSettings: () => (state.status === "ready" ? state.values : null),
  });

  // R151 layer 2: controller turn lifecycle + local target-edge notifications feed the doorbell
  // state machine. Remote targets are covered by the bounded fresh probe detecting running-count
  // drops (edge) on each beat. No old telemetry publisher/lifecycle exists here anymore.
  const schedulerLifecycle = registerSchedulerLifecycle(server, doorbellScheduler, (paseo) => {
    attachedPaseo = paseo as PaseoApiLike;
    dshSupplierPolicyService.attachPaseo(paseo);
    doorbellScheduler.attachPaseo(paseo as PaseoApiLike);
  });

  const unsubscribe = settings.subscribe((next) => {
    seenSubscribeUpdate = true;
    updateState(next);
    hostLoadService.invalidate();
    if (next.status === "ready") {
      notificationDelivery.settingsChanged();
    }
  });

  const readyPromise = settings.read().then(
    (initial) => {
      if (!seenSubscribeUpdate && !disposed) {
        updateState(initial);
        if (initial.status === "ready") notificationDelivery.settingsChanged();
      }
    },
    (err) => {
      if (!seenSubscribeUpdate && !disposed) {
        updateState({ status: "invalid", error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  const removeHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (paseo) {
      attachedPaseo = paseo as unknown as PaseoApiLike;
      dshSupplierPolicyService.attachPaseo(paseo);
    }
    schedulerLifecycle.onPaseo(paseo as PaseoApiLike);
    await readyPromise;
    if (disposed || state.status !== "ready") return;
    if (!shouldInjectCrossHostOrchestrator(request, state.values)) return;
    // CH-D1: only a refresh replay of an already-registered session attaches immediately (covers
    // the running turn after a plugin reload). A first open stays register-only until turn.before.
    notificationDelivery.trackController(request.agentId, paseo, { immediateAttach: request.reason === "refresh" });
    schedulerLifecycle.noteControllerRoot(request.agentId, request.title);
    dshSupplierPolicyService.noteControllerRootSession(request.agentId, true);
    const disabled = new Set(request.capabilities?.disabledTools ?? []);
    const toolsEnabled = request.capabilities?.tools ?? true;
    const canAttachListTool = toolsEnabled && !disabled.has(listTargetProjectsTool.name);
    const canAttachHostLoadTool = toolsEnabled && !disabled.has(listHostLoadTool.name);
    const canAttachArchiveAgentTool = toolsEnabled && !disabled.has(archiveRemoteAgentTool.name);
    const canAttachArchiveWorkspaceTool = toolsEnabled && !disabled.has(archiveRemoteWorkspaceTool.name);
    const canAppendPrompt = request.capabilities?.appendSystemPrompt ?? true;
    if (!canAttachListTool && !canAttachHostLoadTool && !canAttachArchiveAgentTool && !canAttachArchiveWorkspaceTool && !canAppendPrompt) return;
    const attachedTools = [
      ...(canAttachListTool ? [listTargetProjectsTool] : []),
      ...(canAttachHostLoadTool ? [listHostLoadTool] : []),
      ...(canAttachArchiveAgentTool ? [archiveRemoteAgentTool] : []),
      ...(canAttachArchiveWorkspaceTool ? [archiveRemoteWorkspaceTool] : []),
    ];
    return {
      ...request,
      ...(canAppendPrompt
        ? {
            appendSystemPrompt: [
              ...(request.appendSystemPrompt ?? []),
              buildCrossHostPrompt(state.values, {
                includeListTargetProjectsTool: canAttachListTool,
                includeListHostLoadTool: canAttachHostLoadTool,
                includeArchiveRemoteAgentTool: canAttachArchiveAgentTool,
                includeArchiveRemoteWorkspaceTool: canAttachArchiveWorkspaceTool,
              }),
            ],
          }
        : {}),
      ...(attachedTools.length > 0 ? { tools: [...(request.tools ?? []), ...attachedTools] } : {}),
    };
  });
  // Register policy hooks last so the existing controller prompt open hook remains the first
  // agent.open.before handler while the policy open stage still blocks create before createSession.
  const removeDshSupplierPolicyHooks = registerDshSupplierPolicyHooks(server, dshSupplierPolicyService);

  return () => {
    disposed = true;
    unsubscribe();
    removeHook();
    schedulerLifecycle.remove();
    removeDshSupplierPolicyHooks();
    doorbellScheduler.dispose();
    hostResourcesService.dispose();
    notificationDelivery.dispose();
    hostLoadService.dispose();
    dshSupplierPolicyService.dispose();
    void hostFactsReader.dispose().catch(() => undefined);
  };
}
