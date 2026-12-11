import type {
  PaseoAgentHandle,
  PaseoAgentQueueItem,
  PaseoAgentQueueState,
  PaseoAgentTimelineEvent,
  PaseoAgentUpdate,
  PaseoApi,
} from "@getpaseo/client";
import type { PluginLifecycleRegistration } from "@getpaseo/plugin/server";
import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";

/**
 * Timely delivery of queued sub-session results to the cross-host controller.
 *
 * While a controller turn is running, Paseo can only queue messages from executors that did not
 * negotiate `prompt.steer` (e.g. the builtin antigravity provider). This module promotes those
 * queued agent results so the controller sees them promptly instead of waiting for the turn to end.
 *
 * Everything here is built on public SDK surface only:
 * - Queue handle `list / subscribe / promote` and the `QueuedAgentMessagePayload` shape
 *   (`@getpaseo/client/dist/index.d.ts:355-369`, `@getpaseo/protocol/dist/messages.d.ts:3313-3485`).
 * - `promote` returns `{promoted:true}` or `{promoted:false, reason:"not_found"|"already_dispatching"}`
 *   (`@getpaseo/client/dist/daemon-client-core.js:2953-2972`).
 * - Timeline subscription delivering `tool_call` items with `running/completed/failed/canceled`
 *   status (`@getpaseo/client/dist/index.d.ts:296-319`,
 *   `@getpaseo/protocol/dist/agent-types.d.ts:309-325`). A terminal tool call is flushed to
 *   subscribers immediately (`@getpaseo/server .../agent-stream-coalescer.js:12-14,42-44`), which is
 *   the public "between tool calls" signal.
 * - Agent snapshot `status` / `provider` via the agent_update subscription
 *   (`@getpaseo/client/dist/index.js:561-569`).
 *
 * Steer capability has no public flag (`AgentCapabilityFlags` carries no steer bit,
 * `@getpaseo/protocol/dist/agent-types.d.ts:156-168`; the daemon's `canSteer` reads the private
 * `session.steerActiveTurn`, `agent-manager.js:825-826`, offered only when `prompt.steer` was
 * negotiated, `plugin-provider.js:1280-1285`). Following the dispatch, we therefore probe: promote
 * the earliest candidate with `steer` and watch the public queue state. A non-steering provider
 * keeps the item queued (the daemon clears the urgency and returns false,
 * `agent-messages/delivery.js:546-551,896-898`); a steering provider moves it to `dispatching` and
 * then removes it. Concluding "steer" requires positive evidence (the item left the queue);
 * concluding "interrupt" is the conservative default after a bounded settle wait. Misclassifying a
 * steerable executor as non-steer only switches delivery to interrupt, which is still correct and
 * timely, so the probe is safe.
 */

/** Bounded wait before a steer probe that never left the queue is treated as downgraded. */
const STEER_PROBE_SETTLE_MS = 2000;

type TimerHandle = unknown;

export interface NotificationDeliveryDeps {
  addHook: PluginLifecycleRegistration["addHook"];
  getSettings: () => CrossHostOrchestratorSettingsValues;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
}

export interface NotificationDelivery {
  /** Register a controller session (called exactly where the injection predicate matched). */
  trackController(agentId: string, paseo: PaseoApi): void;
  dispose(): void;
}

type DeliveryMode = "unknown" | "steer" | "interrupt";

interface ControllerState {
  agentId: string;
  handle: PaseoAgentHandle;
  mode: DeliveryMode;
  running: boolean;
  provider: string | null;
  items: PaseoAgentQueueItem[];
  inFlight: { messageId: string; behavior: "steer" | "interrupt" } | null;
  steerWatch: { messageId: string; timer: TimerHandle | null } | null;
  attemptedInterrupt: Set<string>;
  /** Items the daemon reported gone/dispatching; skipped until the next fresh queue snapshot. */
  staleSkip: Set<string>;
  forceTimer: TimerHandle | null;
  cleanups: Array<() => void>;
  disposed: boolean;
}

function isAgentSource(item: PaseoAgentQueueItem): boolean {
  return item.sender.kind === "agent_notification" || item.sender.kind === "agent_message";
}

/** Candidate queued results: agent-sourced, still queued, not held. Never user/change_request. */
function candidates(state: ControllerState): PaseoAgentQueueItem[] {
  return state.items
    .filter(
      (item) =>
        isAgentSource(item) && item.state === "queued" && item.held === false && !state.staleSkip.has(item.id),
    )
    .sort((a, b) => a.seq - b.seq);
}

function earliestInterruptCandidate(state: ControllerState): PaseoAgentQueueItem | undefined {
  return candidates(state).find((item) => !state.attemptedInterrupt.has(item.id));
}

/** The probed item is delivered once it is dispatching or has left the queue entirely. */
function leftQueue(state: ControllerState, messageId: string): boolean {
  const item = state.items.find((entry) => entry.id === messageId);
  return !item || item.state !== "queued";
}

export function createNotificationDelivery(deps: NotificationDeliveryDeps): NotificationDelivery {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  const controllers = new Map<string, ControllerState>();
  const hookRemovers: Array<() => void> = [];
  let disposed = false;

  const enabled = () => deps.getSettings().notificationDeliveryEnabled === true;
  const forceWaitMs = () => deps.getSettings().notificationForceWaitSeconds * 1000;
  const busy = (state: ControllerState) => state.inFlight !== null || state.steerWatch !== null;

  function clearForceTimer(state: ControllerState): void {
    if (state.forceTimer !== null) {
      clearTimer(state.forceTimer);
      state.forceTimer = null;
    }
  }

  function cancelSteerWatch(state: ControllerState): void {
    if (state.steerWatch) {
      if (state.steerWatch.timer !== null) clearTimer(state.steerWatch.timer);
      state.steerWatch = null;
    }
  }

  function concludeSteer(state: ControllerState): void {
    cancelSteerWatch(state);
    state.mode = "steer";
    evaluate(state);
  }

  function concludeInterrupt(state: ControllerState): void {
    cancelSteerWatch(state);
    state.mode = "interrupt";
    evaluate(state);
  }

  function armSteerWatch(state: ControllerState, messageId: string): void {
    state.steerWatch = { messageId, timer: null };
    // The removal may already be reflected in the latest snapshot; settle immediately if so.
    if (leftQueue(state, messageId)) {
      concludeSteer(state);
      return;
    }
    state.steerWatch.timer = setTimer(() => {
      if (!state.steerWatch || state.steerWatch.messageId !== messageId) return;
      if (leftQueue(state, messageId)) concludeSteer(state);
      else concludeInterrupt(state);
    }, STEER_PROBE_SETTLE_MS);
  }

  async function doPromote(state: ControllerState, messageId: string, behavior: "steer" | "interrupt"): Promise<void> {
    try {
      const result = await state.handle.queue.promote(messageId, behavior);
      state.inFlight = null;
      if (state.disposed) return;
      if (!result.promoted) {
        // not_found / already_dispatching: already handled elsewhere; never an error. Skip the item
        // until the next fresh queue snapshot so a stale local view cannot cause a retry loop.
        state.staleSkip.add(messageId);
        evaluate(state);
        return;
      }
      if (behavior === "steer") {
        armSteerWatch(state, messageId);
      } else {
        evaluate(state);
      }
    } catch {
      state.inFlight = null;
      if (!state.disposed) evaluate(state);
    }
  }

  function trySteer(state: ControllerState): void {
    if (state.disposed || !enabled() || !state.running || busy(state)) return;
    const target = candidates(state)[0];
    if (!target) return;
    state.inFlight = { messageId: target.id, behavior: "steer" };
    void doPromote(state, target.id, "steer");
  }

  function tryInterrupt(state: ControllerState): void {
    if (state.disposed || !enabled() || !state.running || busy(state)) return;
    if (state.mode !== "interrupt") return;
    const target = earliestInterruptCandidate(state);
    if (!target) return;
    // Mark before the call so the same item is never interrupted twice, even across re-evaluation.
    state.attemptedInterrupt.add(target.id);
    state.inFlight = { messageId: target.id, behavior: "interrupt" };
    void doPromote(state, target.id, "interrupt");
  }

  function armForceTimer(state: ControllerState): void {
    clearForceTimer(state);
    if (state.disposed || !enabled() || !state.running || state.mode !== "interrupt") return;
    const target = earliestInterruptCandidate(state);
    if (!target) return;
    const deadline = Date.parse(target.enqueuedAt) + forceWaitMs();
    const delay = Math.max(0, deadline - now());
    state.forceTimer = setTimer(() => {
      state.forceTimer = null;
      // Force delivery regardless of where the turn is (mid tool call included).
      tryInterrupt(state);
    }, delay);
  }

  function evaluate(state: ControllerState): void {
    if (state.disposed) return;
    if (!enabled() || !state.running) {
      clearForceTimer(state);
      return;
    }
    if (candidates(state).length === 0) {
      clearForceTimer(state);
      return;
    }
    if (state.mode === "interrupt") {
      // Wait for the next tool gap or the force deadline; do not interrupt on mere appearance.
      armForceTimer(state);
    } else {
      trySteer(state);
    }
  }

  function onQueue(state: ControllerState, queueState: PaseoAgentQueueState): void {
    if (state.disposed) return;
    state.items = queueState.items;
    state.staleSkip.clear();
    if (state.steerWatch && leftQueue(state, state.steerWatch.messageId)) {
      concludeSteer(state);
      return;
    }
    evaluate(state);
  }

  function onTimeline(state: ControllerState, event: PaseoAgentTimelineEvent): void {
    if (state.disposed) return;
    if (!("event" in event) || event.event.type !== "timeline") return;
    const item = event.event.item;
    if (item.type !== "tool_call") return;
    if (item.status !== "completed" && item.status !== "failed" && item.status !== "canceled") return;
    // A terminal tool call while the turn is still running is the gap before the next call.
    tryInterrupt(state);
  }

  function resetForProviderChange(state: ControllerState): void {
    state.mode = "unknown";
    state.attemptedInterrupt.clear();
    state.staleSkip.clear();
    clearForceTimer(state);
    cancelSteerWatch(state);
  }

  function onAgentUpdate(state: ControllerState, update: PaseoAgentUpdate): void {
    if (state.disposed) return;
    if (update.kind === "remove") {
      untrack(state.agentId);
      return;
    }
    const agent = update.agent;
    if (agent.provider !== state.provider) {
      state.provider = agent.provider;
      resetForProviderChange(state);
    }
    state.running = agent.status === "running";
    if (!state.running) {
      clearForceTimer(state);
      cancelSteerWatch(state);
      state.attemptedInterrupt.clear();
      state.inFlight = null;
    } else {
      evaluate(state);
    }
  }

  function perTurnCleanup(state: ControllerState): void {
    clearForceTimer(state);
    cancelSteerWatch(state);
    state.attemptedInterrupt.clear();
    state.inFlight = null;
  }

  function untrack(agentId: string): void {
    const state = controllers.get(agentId);
    if (!state) return;
    controllers.delete(agentId);
    state.disposed = true;
    clearForceTimer(state);
    cancelSteerWatch(state);
    for (const cleanup of state.cleanups) {
      try {
        cleanup();
      } catch {
        // Best-effort release of subscriptions.
      }
    }
    state.cleanups = [];
  }

  function trackController(agentId: string, paseo: PaseoApi): void {
    if (disposed || controllers.has(agentId)) return;
    // Guard for contexts without a live SDK (e.g. unit tests of the injection hook).
    if (typeof paseo?.agents?.ref !== "function") return;
    const handle = paseo.agents.ref(agentId);
    const state: ControllerState = {
      agentId,
      handle,
      mode: "unknown",
      running: false,
      provider: null,
      items: [],
      inFlight: null,
      steerWatch: null,
      attemptedInterrupt: new Set(),
      staleSkip: new Set(),
      forceTimer: null,
      cleanups: [],
      disposed: false,
    };
    controllers.set(agentId, state);

    state.cleanups.push(handle.queue.subscribe((queueState) => onQueue(state, queueState)));
    const timelineSub = handle.timeline.subscribe((event) => onTimeline(state, event));
    state.cleanups.push(() => timelineSub());
    state.cleanups.push(handle.subscribe((update) => onAgentUpdate(state, update)));

    void handle
      .refresh()
      .then(() => {
        if (state.disposed) return;
        state.running = handle.status === "running";
        state.provider = handle.current()?.provider ?? null;
        evaluate(state);
      })
      .catch(() => {
        // A failed initial read is recovered by the agent_update subscription.
      });
  }

  hookRemovers.push(
    deps.addHook("agent.turn.after", async ({ agent }) => {
      const state = controllers.get(agent.id);
      if (state) perTurnCleanup(state);
    }),
  );
  hookRemovers.push(
    deps.addHook("agent.close.after", async ({ agent }) => {
      untrack(agent.id);
    }),
  );
  hookRemovers.push(
    deps.addHook("agent.archive.after", async ({ agent }) => {
      untrack(agent.id);
    }),
  );

  return {
    trackController,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const agentId of Array.from(controllers.keys())) untrack(agentId);
      for (const remove of hookRemovers) {
        try {
          remove();
        } catch {
          // Best-effort hook removal.
        }
      }
      hookRemovers.length = 0;
    },
  };
}