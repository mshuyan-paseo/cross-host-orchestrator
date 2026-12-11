import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  crossHostOrchestratorSettings,
  DEFAULT_CROSS_HOST_SETTINGS,
  type CrossHostOrchestratorSettingsValues,
} from "./shared/settings.ts";
import { buildCrossHostPrompt, shouldInjectCrossHostOrchestrator } from "./shared/prompt.ts";
import { createListTargetProjectsTool } from "./server/target-projects-tool.ts";
import { createNotificationDelivery } from "./server/notification-delivery.ts";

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

  const unsubscribe = settings.subscribe((next) => {
    seenSubscribeUpdate = true;
    updateState(next);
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

  const listTargetProjectsTool = createListTargetProjectsTool({
    getSettings: () => (state.status === "ready" ? state.values : DEFAULT_CROSS_HOST_SETTINGS),
  });

  const notificationDelivery = createNotificationDelivery({
    addHook: (name, handler) => server.addHook(name, handler),
    getSettings: () => (state.status === "ready" ? state.values : DEFAULT_CROSS_HOST_SETTINGS),
  });

  const removeHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    await readyPromise;
    if (disposed || state.status !== "ready") return;
    if (!shouldInjectCrossHostOrchestrator(request, state.values)) return;
    notificationDelivery.trackController(request.agentId, paseo);
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), buildCrossHostPrompt(state.values)],
      tools: [...(request.tools ?? []), listTargetProjectsTool],
    };
  });

  return () => {
    disposed = true;
    unsubscribe();
    removeHook();
    notificationDelivery.dispose();
  };
}
