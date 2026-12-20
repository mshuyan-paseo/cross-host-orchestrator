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
import { createChildNotifyRecovery } from "./server/child-notify-recovery.ts";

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

  // Dispatch 106-B: native cross-host soft archive through the public SDK; no settings needed.
  const archiveRemoteAgentTool = createArchiveRemoteAgentTool();
  const archiveRemoteWorkspaceTool = createArchiveRemoteWorkspaceTool();

  const childNotifyRecovery = createChildNotifyRecovery({
    getSettings: () => (state.status === "ready" ? state.values : DEFAULT_CROSS_HOST_SETTINGS),
  });

  const notificationDelivery = createNotificationDelivery({
    addHook: (name, handler) => server.addHook(name, handler),
    getSettings: () => (state.status === "ready" ? state.values : DEFAULT_CROSS_HOST_SETTINGS),
    // Merge recovery attach into notification-delivery's EXISTING turn.before/turn.after/archive.after
    // registrations (no second addHook for those names). The host only replays agent.open.before
    // (reason=refresh) lazily on the next prompt/tool call, so these activity hooks are what start the
    // watcher after a plugin reload when no new session opens.
    onControllerHook: (paseo) => childNotifyRecovery.attach(paseo),
  });

  // create.after is not registered by notification-delivery; register it once here for recovery attach.
  const removeCreateHook = server.addHook("agent.create.after", async (_payload, { paseo }) => {
    childNotifyRecovery.attach(paseo);
  });

  const unsubscribe = settings.subscribe((next) => {
    seenSubscribeUpdate = true;
    updateState(next);
    // CH-L2 (C6): saved settings apply immediately — recompute pending force deadlines / flush
    // already-due deliveries instead of waiting for the next queue/timeline event.
    if (next.status === "ready") {
      notificationDelivery.settingsChanged();
      childNotifyRecovery.settingsChanged();
    }
  });

  const readyPromise = settings.read().then(
    (initial) => {
      if (!seenSubscribeUpdate && !disposed) {
        updateState(initial);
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
    // Capture the plugin PaseoApi once to watch host recovery; independent of injection filtering.
    childNotifyRecovery.attach(paseo);
    if (disposed || state.status !== "ready") return;
    if (!shouldInjectCrossHostOrchestrator(request, state.values)) return;
    // CH-D1: only a refresh replay of an already-registered session attaches immediately (covers
    // the running turn after a plugin reload). A first open stays register-only until turn.before,
    // exactly as REWORK-4 requires — subscribing at first open fails with "Unknown agent".
    notificationDelivery.trackController(request.agentId, paseo, { immediateAttach: request.reason === "refresh" });
    const disabled = new Set(request.capabilities?.disabledTools ?? []);
    const toolsEnabled = request.capabilities?.tools ?? true;
    const canAttachListTool = toolsEnabled && !disabled.has(listTargetProjectsTool.name);
    const canAttachArchiveAgentTool = toolsEnabled && !disabled.has(archiveRemoteAgentTool.name);
    const canAttachArchiveWorkspaceTool = toolsEnabled && !disabled.has(archiveRemoteWorkspaceTool.name);
    const canAppendPrompt = request.capabilities?.appendSystemPrompt ?? true;
    // The core rules are the point of this plugin, so they stay attached even without the tool; the
    // rendered rules then avoid pointing at any plugin tool call this open cannot make.
    if (!canAttachListTool && !canAttachArchiveAgentTool && !canAttachArchiveWorkspaceTool && !canAppendPrompt) return;
    const attachedTools = [
      ...(canAttachListTool ? [listTargetProjectsTool] : []),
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
    removeCreateHook();
    notificationDelivery.dispose();
    childNotifyRecovery.dispose();
  };
}
