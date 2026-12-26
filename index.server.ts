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
import { createListHostLoadTool } from "./server/host-load-tool.ts";
import { createHostLoadReminder } from "./server/host-load-reminder.ts";
import { createHostTelemetryPublisher } from "./server/host-telemetry.ts";
import { createWorkspaceMetadataTelemetryTransport } from "./server/telemetry-transport.ts";
import { registerHostTelemetryLifecycle } from "./server/telemetry-lifecycle.ts";
import type { PaseoApiLike } from "./server/target-host-client.ts";
import { createHostResourcesService } from "./server/host-resources.ts";
import { getHostResourcesRpc } from "./shared/host-resources.ts";

export default function contribute(server: PluginServerContext) {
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
  // R115: program-level real-time cross-host load sensing. The service only reads the saved
  // ready settings; the tool always queries fresh, and the reminder only ever queues a short
  // non-interrupting follow-up after a normally completed controller turn.
  // R123: one transport boundary for both sides of the capacity signal. On a target host the
  // publisher writes its own active workspace metadata; on the controller the same read side is
  // consulted by the load scan. Missing workspaces/permissions/telemetry degrade silently.
  const telemetryTransport = createWorkspaceMetadataTelemetryTransport();
  let localPaseo: PaseoApiLike | null = null;
  const hostLoadService = createHostLoadService({
    getSettings: () => (state.status === "ready" ? state.values : null),
    telemetryTransport,
  });
  const listHostLoadTool = createListHostLoadTool({ service: hostLoadService });
  const hostLoadReminder = createHostLoadReminder({
    service: hostLoadService,
    getSettings: () => (state.status === "ready" ? state.values : null),
  });
  const hostTelemetryPublisher = createHostTelemetryPublisher({
    transport: telemetryTransport,
    getPaseo: () => localPaseo,
    getSettings: () => (state.status === "ready" ? state.values : null),
    getPreferredWorkspaceDirectory: () =>
      state.status === "ready" ? state.values.telemetryWorkspaceDir || state.values.controllerFallbackProjectDir || undefined : undefined,
  });
  hostTelemetryPublisher.start();

  // R144: read-only, zero-config, pure in-memory host resource snapshot. Registered
  // unconditionally (independent of settings.enabled / 60s telemetry publishing); never
  // writes disk or workspace metadata.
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
    server.handle(getHostResourcesRpc, async (_input, context) => await hostResourcesService.getSnapshot(context?.paseo as PaseoApiLike | null));
  }

  // Dispatch 106-B: native cross-host soft archive through the public SDK; no settings needed.
  const archiveRemoteAgentTool = createArchiveRemoteAgentTool();
  const archiveRemoteWorkspaceTool = createArchiveRemoteWorkspaceTool();

  const notificationDelivery = createNotificationDelivery({
    addHook: (name, handler) => server.addHook(name, handler),
    // Dispatch 240-L: delivery is enabled ONLY once the saved settings are authoritative.
    // Loading/invalid never falls back to schema defaults ("enabled, 120s"); registration,
    // running and attach still happen through the lifecycle hooks below.
    getSettings: () => (state.status === "ready" ? state.values : null),
    loadReminder: hostLoadReminder,
  });

  const unsubscribe = settings.subscribe((next) => {
    seenSubscribeUpdate = true;
    updateState(next);
    hostLoadService.invalidate();
    // CH-L2 (C6): saved settings apply immediately — recompute pending force deadlines / flush
    // already-due deliveries instead of waiting for the next queue/timeline event.
    if (next.status === "ready") {
      notificationDelivery.settingsChanged();
      // R124: the one-click paused / 暂不接单 switch must publish state:"paused" immediately,
      // without waiting for the 15s sampling tick or the 30s CPU dead-band (and reversibly).
      void hostTelemetryPublisher.onSettingsChanged();
    } else {
      // Settings loading/invalid => reminder is not applicable: cancel timers and actively
      // release every SW yield lease (ready path above releases via notificationDelivery).
      hostLoadReminder.settingsChanged();
    }
  });

  const readyPromise = settings.read().then(
    (initial) => {
      if (!seenSubscribeUpdate && !disposed) {
        updateState(initial);
        // Dispatch 240-L: a controller registered while the read was pending (e.g. a
        // hot-reloaded turn.before) must pick up the real saved settings immediately; a
        // ready value applies the saved off switch/wait, anything else stays disabled.
        if (initial.status === "ready") {
          notificationDelivery.settingsChanged();
          void hostTelemetryPublisher.onSettingsChanged();
        } else {
          hostLoadReminder.settingsChanged();
        }
      }
    },
    (err) => {
      if (!seenSubscribeUpdate && !disposed) {
        updateState({ status: "invalid", error: err instanceof Error ? err.message : String(err) });
        hostLoadReminder.settingsChanged();
      }
    },
  );

  const removeHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    localPaseo = paseo;
    hostTelemetryPublisher.setPaseo(paseo);
    await readyPromise;
    if (disposed || state.status !== "ready") return;
    if (!shouldInjectCrossHostOrchestrator(request, state.values)) return;
    // CH-D1: only a refresh replay of an already-registered session attaches immediately (covers
    // the running turn after a plugin reload). A first open stays register-only until turn.before,
    // exactly as REWORK-4 requires — subscribing at first open fails with "Unknown agent".
    notificationDelivery.trackController(request.agentId, paseo, { immediateAttach: request.reason === "refresh" });
    const disabled = new Set(request.capabilities?.disabledTools ?? []);
    const toolsEnabled = request.capabilities?.tools ?? true;
    const canAttachListTool = toolsEnabled && !disabled.has(listTargetProjectsTool.name);
    const canAttachHostLoadTool = toolsEnabled && !disabled.has(listHostLoadTool.name);
    const canAttachArchiveAgentTool = toolsEnabled && !disabled.has(archiveRemoteAgentTool.name);
    const canAttachArchiveWorkspaceTool = toolsEnabled && !disabled.has(archiveRemoteWorkspaceTool.name);
    const canAppendPrompt = request.capabilities?.appendSystemPrompt ?? true;
    // The core rules are the point of this plugin, so they stay attached even without the tool; the
    // rendered rules then avoid pointing at any plugin tool call this open cannot make.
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

  // R123: observe local turns only to know whether this host is in a working state (keepalive
  // vs. idle sleep). The helper registers observe-only handlers; no outbound publishing happens here.
  const removeTelemetryLifecycle = registerHostTelemetryLifecycle(server, hostTelemetryPublisher, (paseo) => {
    localPaseo = paseo;
  });

  return () => {
    disposed = true;
    unsubscribe();
    removeHook();
    removeTelemetryLifecycle();
    hostTelemetryPublisher.dispose();
    hostResourcesService.dispose();
    notificationDelivery.dispose();
    hostLoadReminder.dispose();
    hostLoadService.dispose();
  };
}
