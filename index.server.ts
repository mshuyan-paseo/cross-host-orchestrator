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
import { createHostResourcesService, type HostResourcesPaseoLike } from "./server/host-resources.ts";
import { getHostResourcesRpc } from "./shared/host-resources.ts";
import { getOrchestratorViewRpc, setSchedulerControlRpc, type OrchestratorRole } from "./shared/scheduler.ts";
import { dshPolicyActionRpc, getDshPolicyViewRpc, syncDshPolicyRpc } from "./shared/dsh-policy.ts";
import { createDshPolicyService } from "./server/dsh-policy-service.ts";
import { registerAgTierGuard } from "./server/ag-tier-guard.ts";
import { createAgTierCorrector } from "./server/ag-tier-correction.ts";
import { requireServerPaseo } from "./server/service-paseo.ts";
import { createManagedWorkspaceReclaim } from "./server/managed-workspace-reclaim.ts";
import { createManagedWorkspaceTagger } from "./server/managed-workspace-tagger.ts";

export default function contribute(server: PluginServerContext) {
  // R226 (D-A2/D-A3/S-A1): Paseo 0.23.0-only. `server.paseo` is the plugin-scope service account
  // fixed for the whole plugin lifetime; missing real service identity fails closed right here.
  // RPC `context.paseo` is caller-scoped and disposed when its handler returns, so background work
  // never captures or stores it.
  const servicePaseo = requireServerPaseo(server);
  const settings = server.registerSettings(crossHostOrchestratorSettings);
  let state:
    | { status: "ready"; values: CrossHostOrchestratorSettingsValues }
    | { status: "invalid"; error: string }
    | { status: "loading" } = { status: "loading" };
  let disposed = false;
  let seenSubscribeUpdate = false;

  const updateState = (next: typeof state) => {
    state = next;
  };

  const listTargetProjectsTool = createListTargetProjectsTool({
    getSettings: () => (state.status === "ready" ? state.values : DEFAULT_CROSS_HOST_SETTINGS),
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
      // This handler uses the caller API only inside its own awaited snapshot read.
      return await hostResourcesService.getSnapshot(context?.paseo as unknown as HostResourcesPaseoLike | null);
    });
  }

  // R151 layer 3: the controller aggregates pure facts (local direct read, remote bounded RPC with
  // error backoff) for list_host_load, the one-shot doorbell state machine and the authoritative view.
  // M-01: remote reads use a real DaemonClient.invokePluginRpc-backed reader; createPaseoApi itself
  // exposes no such method in @getpaseo/client 0.23.0.
  const resolveRole = (): OrchestratorRole => {
    if (state.status !== "ready") return "worker";
    const values = state.values;
    const hasTargets = Array.isArray(values.targetHosts) && values.targetHosts.length > 0;
    const hasControllerConfig = (values.controllerLabel ?? "").trim().length > 0;
    return values.enabled === true && (hasTargets || hasControllerConfig) ? "controller" : "worker";
  };
  const hostFactsReader = createHostFactsReader();
  let managedWorkspaceTagger: ReturnType<typeof createManagedWorkspaceTagger> | null = null;
  const notificationDelivery = createNotificationDelivery({
    addHook: (name, handler) => server.addHook(name, handler),
    // Dispatch 240-L: delivery is enabled ONLY once the saved settings are authoritative.
    getSettings: () => (state.status === "ready" ? state.values : null),
    paseo: servicePaseo,
    // R252: realtime capture of completed create_workspace calls on subscribed controller timelines.
    onToolCallCompleted: (controllerAgentId, item) => {
      managedWorkspaceTagger?.onToolCallCompleted(controllerAgentId, item);
    },
  });
  // R252 (REQ-38): target-host tagging + automatic non-forced soft reclaim runs on every host;
  // the controller-side tagger runs only when resolveRole() === "controller" at event time.
  const managedWorkspaceReclaim = createManagedWorkspaceReclaim({
    paseo: servicePaseo,
    addHook: (name, handler) => server.addHook(name, handler),
  });
  managedWorkspaceTagger = createManagedWorkspaceTagger({
    paseo: servicePaseo,
    addHook: (name, handler) => server.addHook(name, handler),
    getRole: resolveRole,
  });
  // R200 stage 2: single-writer DSH supplier policy (controller) / read-only mirror (workers).
  const dshPolicyService = createDshPolicyService({
    getSettings: () => (state.status === "ready" ? state.values : null),
    getRole: resolveRole,
    hostFactsReader,
    delivery: notificationDelivery,
    addHook: (name, handler) => server.addHook(name, handler),
    paseo: servicePaseo,
  });
  // R200 A4 + R226 S-A3: runtime correction observes through official subscriptions and writes
  // through the same fixed server.paseo service identity: handle.applyConfig hot-updates the live
  // AG session via AgentConfigSession -> AgentManager.applyAgentConfig.
  const agTierCorrector = createAgTierCorrector({
    log: (line) => { try { process.stdout.write(`${line}\n`); } catch { /* logging must not break correction */ } },
    setThinkingOption: async (agentId, thinkingOptionId) => {
      await servicePaseo.agents.ref(agentId).applyConfig({ thinkingOptionId });
    },
    onCorrected: (agentId, at) => { dshPolicyService.recordAgTierCorrection(agentId, at); },
    onHalted: (agentId, haltedAt, until) => { dshPolicyService.recordAgTierHalt(agentId, haltedAt, until); },
  });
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
    paseo: servicePaseo,
  });
  // Still exactly ONE scheduler MCP tool: list_host_load. No second/third dispatch tool exists.
  const listHostLoadTool = createListHostLoadTool({
    service: hostLoadService,
    scheduler: doorbellScheduler,
    paseo: servicePaseo,
    // R200: list_host_load hot path refreshes DSH facts immediately; input schema untouched.
    onHotPath: async (paseo) => {
      await dshPolicyService.refreshHotPath(paseo);
    },
  });
  if (typeof server.handle === "function") {
    server.handle(getOrchestratorViewRpc, async () => {
      await readyPromise;
      return await doorbellScheduler.buildView();
    });
    server.handle(setSchedulerControlRpc, async (input) => {
      await readyPromise;
      return await applySchedulerControl(doorbellScheduler, input);
    });
    server.handle(getDshPolicyViewRpc, async (input) => {
      await readyPromise;
      // The manual refresh is awaited inside this handler on the fixed long-lived service API.
      // No caller-scoped API is captured and no unawaited background tick is derived from this view.
      // R202: omitted/true keeps on-demand refresh semantics (manual policy-page refresh bypasses
      // the long absent-plugin cooldown); the settings page's 15s background poll sends false.
      await dshPolicyService.refreshFacts(servicePaseo, { manual: input?.forceRefresh !== false });
      return dshPolicyService.getView();
    });
    server.handle(syncDshPolicyRpc, async (input) => dshPolicyService.applySyncedPolicy(input));
    server.handle(dshPolicyActionRpc, async (input) => {
      await readyPromise;
      return await dshPolicyService.handleAction(input, servicePaseo);
    });
  }

  // Dispatch 106-B: native cross-host soft archive through the public SDK; no settings needed.
  const archiveRemoteAgentTool = createArchiveRemoteAgentTool();
  const archiveRemoteWorkspaceTool = createArchiveRemoteWorkspaceTool();

  // R151 layer 2: controller turn lifecycle + local target-edge notifications feed the doorbell
  // state machine. Remote targets are covered by the bounded fresh probe detecting running-count
  // drops (edge) on each beat. No old telemetry publisher/lifecycle exists here anymore.
  const schedulerLifecycle = registerSchedulerLifecycle(server, doorbellScheduler);

  const unsubscribe = settings.subscribe((next) => {
    seenSubscribeUpdate = true;
    updateState(next);
    hostLoadService.invalidate();
    doorbellScheduler.invalidateViewCache();
    dshPolicyService.resetFactsProbeBackoff();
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

  const removeHook = server.addHook("agent.open.before", async ({ request }) => {
    // R226: all services use the fixed plugin-scope service identity; hook context.paseo is never
    // captured or stored as a background handle.
    void agTierCorrector.attachPaseo(servicePaseo).catch(() => undefined);
    await readyPromise;
    if (disposed || state.status !== "ready") return;
    if (request.reason === "create") {
      const dshBlocked = dshPolicyService.getCreateBlockedMessage(request.provider, request.labels);
      if (dshBlocked) throw new Error(`[R200-DSH] ${dshBlocked}`);
    }
    if (!shouldInjectCrossHostOrchestrator(request, state.values)) return;
    // R252: remember controller-root sessions for the cross-host workspace tagger's fallback scan.
    managedWorkspaceTagger?.trackControllerRoot(request.agentId);
    // CH-D1: only a refresh replay of an already-registered session attaches immediately (covers
    // the running turn after a plugin reload). A first open stays register-only until turn.before.
    notificationDelivery.trackController(request.agentId, servicePaseo, { immediateAttach: request.reason === "refresh" });
    schedulerLifecycle.noteControllerRoot(request.agentId, request.title);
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

  // R200 I2: independent module, independent addHook("agent.create.before") registration.
  const removeAgTierGuard = registerAgTierGuard(server);

  return () => {
    disposed = true;
    unsubscribe();
    removeHook();
    removeAgTierGuard();
    agTierCorrector.dispose();
    dshPolicyService.dispose();
    schedulerLifecycle.remove();
    doorbellScheduler.dispose();
    hostResourcesService.dispose();
    managedWorkspaceReclaim.dispose();
    if (managedWorkspaceTagger) managedWorkspaceTagger.dispose();
    notificationDelivery.dispose();
    hostLoadService.dispose();
    void hostFactsReader.dispose().catch(() => undefined);
  };
}
