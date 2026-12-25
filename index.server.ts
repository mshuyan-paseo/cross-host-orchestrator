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
  const hostLoadService = createHostLoadService({
    getSettings: () => (state.status === "ready" ? state.values : null),
  });
  const listHostLoadTool = createListHostLoadTool({ service: hostLoadService });
  const hostLoadReminder = createHostLoadReminder({
    service: hostLoadService,
    getSettings: () => (state.status === "ready" ? state.values : null),
  });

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
        }
      }
    },
    (err) => {
      if (!seenSubscribeUpdate && !disposed) {
        updateState({ status: "invalid", error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  const removeHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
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

  return () => {
    disposed = true;
    unsubscribe();
    removeHook();
    notificationDelivery.dispose();
    hostLoadReminder.dispose();
    hostLoadService.dispose();
  };
}
