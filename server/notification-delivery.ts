import type { AgentToolContext, PluginLifecycleRegistration } from "@getpaseo/plugin/server";
import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";

// Derive the Paseo API surface from the plugin SDK's own tool context type so this module never
// imports `@getpaseo/client` (an undeclared transitive dependency) directly — the same convention
// as server/target-projects-tool.ts:5-12. The real install build enforces this dependency boundary
// (paseo-plugin-server-runtime-boundary); a dev node_modules happens to contain the transitive
// package, which is why a plain typecheck alone does not catch the violation.
type PaseoApi = AgentToolContext["paseo"];
type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
type PaseoAgentQueueState = Awaited<ReturnType<PaseoAgentHandle["queue"]["list"]>>;
type PaseoAgentQueueItem = PaseoAgentQueueState["items"][number];
type PaseoAgentTimelineEvent = Parameters<Parameters<PaseoAgentHandle["timeline"]["subscribe"]>[0]>[0];
type PaseoAgentUpdate = Parameters<Parameters<PaseoAgentHandle["subscribe"]>[0]>[0];

/**
 * Timely delivery of queued sub-session results to the cross-host controller (interrupt only).
 *
 * Paseo already steers finish notifications into a running turn when the executor supports it:
 * a finish report is enqueued with `activeTurnBehavior: "steer"`
 * (`@getpaseo/server .../agent/finish-subscriptions/index.js:237-238`), and when the recipient is
 * running but cannot steer, that steer is downgraded to a plain queue with `urgency=null`
 * (`.../agent/agent-messages/delivery.js:896-898`). So an agent-sourced item that is STILL queued
 * while the controller runs is exactly one the executor cannot insert; steerable executors need no
 * plugin action at all. There is therefore no steer probe and no steer delivery path here.
 *
 * The plugin only interrupts, and only for items stuck past a grace window (to avoid racing Paseo's
 * automatic steer). Delivery uses the public queue handle `promote(target, "interrupt")`
 * (`@getpaseo/client/dist/index.d.ts:355-369`,
 * `@getpaseo/client/dist/daemon-client-core.js:2953-2972`). An explicit promote is Paseo's "send now":
 * it marks every queued item with `seq <= target` urgent, un-holds them and sets `promoted=true`
 * (`.../agent-messages/internal/sqlite-store.js:281-289`, `delivery.js:1067-1074`), which makes
 * `sweepsHumanQueued`/`replaceActiveTurn` true and releases the whole prefix in order — including
 * user-queued messages (`delivery.js:15,534-541,546-547`). The controller has accepted that inherent
 * "send now" semantics. To respect a user Stop, the target never crosses a held item: held items are
 * only produced by Stop (`delivery.js:777-787`) and cleared by a later prompt (`reopenHeld`,
 * `delivery.js:789`), so we pick the largest-seq candidate with no held item at or before it, and
 * deliver nothing when a held item precedes the earliest candidate.
 *
 * Tool-call gaps come from the public timeline subscription: a terminal `tool_call`
 * (`completed/failed/canceled`) is flushed to subscribers immediately
 * (`.../agent/agent-stream-coalescer.js:12-14,42-44`; item shape
 * `@getpaseo/protocol/dist/agent-types.d.ts:309-325`).
 */

/** Grace before a still-queued item is treated as stuck (lets Paseo's automatic steer win first). */
const STUCK_GRACE_MS = 3000;
/** Fixed backoff before retrying a promote that threw (result unknown). Never a tight loop. */
const RETRY_BACKOFF_MS = 5000;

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

interface ControllerState {
  agentId: string;
  handle: PaseoAgentHandle;
  running: boolean;
  items: PaseoAgentQueueItem[];
  inFlight: { messageId: string } | null;
  attemptedInterrupt: Set<string>;
  /** Items the daemon reported gone/dispatching; skipped until the next fresh queue snapshot. */
  staleSkip: Set<string>;
  forceTimer: TimerHandle | null;
  retryTimer: TimerHandle | null;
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

function isStuck(state: ControllerState, item: PaseoAgentQueueItem, now: number): boolean {
  return now - Date.parse(item.enqueuedAt) >= STUCK_GRACE_MS;
}

/**
 * The interrupt target: the largest-seq candidate that no held item precedes (seq <= target), and
 * that has not already been attempted. Promoting it sweeps every earlier queued item in order.
 * Undefined when a held item precedes the earliest candidate (respect the user's Stop).
 */
function targetCandidate(state: ControllerState): PaseoAgentQueueItem | undefined {
  const heldSeqs = state.items.filter((item) => item.held === true).map((item) => item.seq);
  const eligible = candidates(state).filter(
    (item) => !state.attemptedInterrupt.has(item.id) && !heldSeqs.some((seq) => seq <= item.seq),
  );
  return eligible[eligible.length - 1];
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
  const busy = (state: ControllerState) => state.inFlight !== null || state.retryTimer !== null;

  function clearForceTimer(state: ControllerState): void {
    if (state.forceTimer !== null) {
      clearTimer(state.forceTimer);
      state.forceTimer = null;
    }
  }

  function clearRetryTimer(state: ControllerState): void {
    if (state.retryTimer !== null) {
      clearTimer(state.retryTimer);
      state.retryTimer = null;
    }
  }

  function armForceTimer(state: ControllerState): void {
    clearForceTimer(state);
    if (state.disposed || !enabled() || !state.running) return;
    const target = targetCandidate(state);
    const earliest = candidates(state)[0];
    if (!target || !earliest) return;
    // The longest-waiting (earliest) candidate decides when to force; by then it is well past grace.
    const deadline = Date.parse(earliest.enqueuedAt) + forceWaitMs();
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
    armForceTimer(state);
  }

  function tryInterrupt(state: ControllerState): boolean {
    if (state.disposed || !enabled() || !state.running || busy(state)) return false;
    const cands = candidates(state);
    const stuckExists = cands.some((item) => !state.attemptedInterrupt.has(item.id) && isStuck(state, item, now()));
    if (!stuckExists) return false;
    const target = targetCandidate(state);
    if (!target) return false;
    // Mark before the call so the same item is not re-picked while in flight; removed again on throw.
    state.attemptedInterrupt.add(target.id);
    state.inFlight = { messageId: target.id };
    void doPromote(state, target.id);
    return true;
  }

  async function doPromote(state: ControllerState, messageId: string): Promise<void> {
    try {
      const result = await state.handle.queue.promote(messageId, "interrupt");
      state.inFlight = null;
      if (state.disposed) return;
      if (!result.promoted) {
        // not_found / already_dispatching: already handled elsewhere; never an error. Skip the item
        // until the next fresh queue snapshot so a stale local view cannot cause a retry loop.
        state.staleSkip.add(messageId);
        evaluate(state);
        return;
      }
      evaluate(state);
    } catch {
      // Result unknown (e.g. daemon timeout/disconnect): do not permanently give up the item.
      state.inFlight = null;
      state.attemptedInterrupt.delete(messageId);
      if (state.disposed) return;
      clearRetryTimer(state);
      // Fixed backoff; busy() blocks any other promote until this fires, so no tight retry loop.
      state.retryTimer = setTimer(() => {
        state.retryTimer = null;
        tryInterrupt(state);
      }, RETRY_BACKOFF_MS);
    }
  }

  function onQueue(state: ControllerState, queueState: PaseoAgentQueueState): void {
    if (state.disposed) return;
    state.items = queueState.items;
    state.staleSkip.clear();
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

  function onAgentUpdate(state: ControllerState, update: PaseoAgentUpdate): void {
    if (state.disposed) return;
    if (update.kind === "remove") {
      untrack(state.agentId);
      return;
    }
    state.running = update.agent.status === "running";
    if (!state.running) {
      perTurnCleanup(state);
    } else {
      evaluate(state);
    }
  }

  function perTurnCleanup(state: ControllerState): void {
    clearForceTimer(state);
    clearRetryTimer(state);
    state.attemptedInterrupt.clear();
    state.inFlight = null;
  }

  function untrack(agentId: string): void {
    const state = controllers.get(agentId);
    if (!state) return;
    controllers.delete(agentId);
    state.disposed = true;
    clearForceTimer(state);
    clearRetryTimer(state);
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
      running: false,
      items: [],
      inFlight: null,
      attemptedInterrupt: new Set(),
      staleSkip: new Set(),
      forceTimer: null,
      retryTimer: null,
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