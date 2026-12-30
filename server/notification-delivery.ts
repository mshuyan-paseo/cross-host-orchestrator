import type { AgentToolContext, PluginLifecycleRegistration } from "@getpaseo/plugin/server";
import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";
import { describeError } from "./sanitize.ts";

// 派单 134-D：原 relay-recovery 补发模块已退役（宿主 0.22.2 原生恢复补发），不再产生该前缀的新消息。
// 此常量原从该模块导入，现内联同值保留，使升级窗口内已排队补发消息的候选过滤与全部既有测试零变化。
const RECOVERY_MESSAGE_PREFIX = "chnotify-recovery:";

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

/**
 * Timely delivery of queued sub-session results to the cross-host controller (interrupt only).
 *
 * Host behavior references below are stable module + function descriptions verified against
 * @getpaseo/server 0.22.2 (A2; re-verified by audit 117-G1). Internal line numbers are deliberately NOT cited: they drift
 * across releases, while the module/function names and the described behavior stay authoritative.
 *
 * Paseo already steers finish notifications into a running turn when the executor supports it:
 * a finish report is enqueued with `activeTurnBehavior: "steer"`
 * (server `agent-subscriptions` module, finish-notification enqueue; renamed from
 * `agent/finish-subscriptions` before 0.22.1, steer enqueue behavior unchanged), and when the recipient
 * is running but cannot steer, that steer is downgraded to a plain queue with `urgency=null`
 * (server `agent/agent-messages/delivery` module, steer→queue downgrade via `clearUrgency`). So an
 * agent-sourced item that is STILL queued while the controller runs is exactly one the executor
 * cannot insert; steerable executors need no plugin action at all. There is therefore no steer
 * probe and no steer delivery path here.
 *
 * Subscription lifecycle (REWORK-4): `agent.open.before` fires BEFORE the session is registered in
 * the daemon, so subscribing there fails with "Unknown agent" and the SDK does not retry. We only
 * REGISTER the controller at open, and attach subscriptions at `agent.turn.before`, which is emitted
 * only for an already-registered agent: `dispatchStream` resolves `this.agents.get(agentId)` and
 * calls `publishAgentStream` only when that agent exists (server `agent/agent-manager` module,
 * `dispatchStream`), and `publishAgentStream` emits `agent.turn.before` on `turn_started`
 * (server `plugins/lifecycle` module, stream dispatch); registration is `this.agents.set`
 * (`agent-manager` module, agent registration).
 * Any subscription failure tears the controller's subscriptions down and re-attaches after a fixed
 * backoff; the next `agent.turn.before` also re-attaches. Turn end keeps subscriptions for reuse;
 * close/archive/dispose tear them down and drop the controller.
 *
 * The plugin only interrupts items stuck past a grace window (to avoid racing Paseo's automatic
 * steer). Delivery uses the public queue handle `promote(target, "interrupt")`
 * (`@getpaseo/client` public `PaseoAgentQueueHandle.promote`, backed by `DaemonClientCore`).
 * An explicit promote is Paseo's "send now": it marks every queued item with `seq <= target` urgent,
 * un-holds them and sets `promoted=true` (server `agent/agent-messages/internal/sqlite-store` module,
 * promote marking; `agent/agent-messages/delivery` module, `promote` dispatch), which makes
 * `sweepsHumanQueued`/`replaceActiveTurn` true and releases the whole prefix in order — including
 * user-queued messages (`delivery` module, prefix release). The controller has accepted that inherent
 * "send now" semantics. To respect a user Stop, the target never crosses a held item: held items are
 * only produced by Stop (`delivery` module, hold-on-stop) and cleared by a later prompt
 * (`reopenHeld`), so we pick the largest-seq candidate with no held item at or before it, and
 * deliver nothing when a held item precedes the earliest candidate.
 *
 * Tool-call gaps come from the public timeline subscription: a terminal `tool_call`
 * (`completed/failed/canceled`) is flushed to subscribers immediately
 * (server `agent/agent-stream-coalescer` module, terminal-item flush; item shape:
 * `@getpaseo/protocol` `agent-types` timeline `tool_call` item).
 */

/** Grace before a still-queued item is treated as stuck (lets Paseo's automatic steer win first). */
const STUCK_GRACE_MS = 3000;
/** Fixed backoff before retrying a promote that threw (result unknown). Never a tight loop. */
const RETRY_BACKOFF_MS = 5000;
/** Fixed backoff before re-attaching subscriptions after a subscription failure. Never a tight loop. */
const ATTACH_RETRY_MS = 5000;
/**
 * Failure-log throttle (dispatch 44 finding 3): log the first failure of a streak, then every
 * FAILURE_LOG_EVERY-th; one recovery line when a streak ends. Never one line per retry.
 */
const FAILURE_LOG_EVERY = 10;

type TimerHandle = unknown;

export interface NotificationDeliveryDeps {
  addHook: PluginLifecycleRegistration["addHook"];
  /**
   * Dispatch 240-L: the saved settings ONLY while the plugin's settings state is `ready`.
   * `null` while the initial read is pending or the state is `invalid` (broken/rejected):
   * delivery then stays disabled instead of falling back to the schema defaults
   * ("enabled, 120s"), which could override a user's saved off switch or longer wait.
   * Registration/running/attach remain lifecycle facts and are never gated by this.
   */
  getSettings: () => CrossHostOrchestratorSettingsValues | null;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  /** Sanitized stdout line for recovery notices; must not contain credentials. */
  log?: (line: string) => void;
  /** Sanitized stderr line for attach/promote/subscription failures; throttled by failure streak. */
  logError?: (line: string) => void;
  /**
   * R226 (S-A1): fixed long-lived `server.paseo` service identity. When provided, hook-observed and
   * fallback APIs resolve to it so subscriptions, timers and queued notices never depend on a
   * caller-scoped API. Standalone tests may omit it and pass explicit APIs.
   */
  paseo?: PaseoApi;
  /**
   * R252 (REQ-38): optional observer for completed timeline `tool_call` items on a subscribed
   * controller timeline. It is independent of the notification-delivery on/off switch (the
   * timeline is subscribed whenever a controller is attached) and wrapped in try/catch so an
   * observer failure can never disturb queue promotion or notification delivery.
   */
  onToolCallCompleted?: (controllerAgentId: string, item: unknown) => void;
}

export interface NotificationDelivery {
  /**
   * Register a controller session at open (no subscription yet); attach happens at turn.before.
   * CH-D1: `immediateAttach` is ONLY for a refresh replay of an already-registered session
   * (`agent.open.before` with `request.reason === "refresh"`, see PluginSessionOpenRequest in
   * `@getpaseo/plugin/dist/server/lifecycle.d.ts:130-155`); it covers the turn that is already
   * running when the plugin reloads. A first open must never attach early (Unknown agent, REWORK-4).
   * If the controller is already registered but still unattached, an `immediateAttach` replay
   * attaches it right away instead of being ignored.
   */
  trackController(agentId: string, paseo: PaseoApi, options?: { immediateAttach?: boolean }): void;
  /**
   * CH-L2 (C6): settings were saved — recompute pending delivery immediately. Disabled/not-running
   * controllers drop their force/retry timers; enabled running attached controllers re-arm the
   * force deadline against the latest forceWaitMs (already past due → immediate interrupt).
   */
  settingsChanged(): void;
  /**
   * R200: queue a plain plugin notice to a controller without ever interrupting its current turn.
   * Delivery uses Paseo's public `activeTurnBehavior: "queue"`; it is independent from the
   * sub-result promote machinery above and from the notification-delivery saved on/off switch
   * (supplier recovery notices are policy control-plane wakes, not child result notifications).
   * Returns true only after the host accepted the queued message.
   */
  sendQueuedNotice(agentId: string, text: string, paseo?: PaseoApi): Promise<boolean>;
  dispose(): void;
}

interface ControllerState {
  agentId: string;
  paseo: PaseoApi;
  handle: PaseoAgentHandle | null;
  attached: boolean;
  running: boolean;
  /**
   * G1-07 (dispatch 100-B): true ONLY after attach()'s refreshCheck confirmed from the
   * authoritative refresh that this session is neither a worker nor a sub-session. attach sends
   * queue.subscribe before refresh on the same connection, so the queue snapshot normally arrives
   * BEFORE the identity answer; until this flag is set, neither the onQueue force-timer path nor
   * the onTimeline tool-gap path may emit promote("interrupt"). New registrations start false and
   * every teardown/reconnect resets it: identity is re-verified on each attach round.
   */
  verifiedRoot: boolean;
  items: PaseoAgentQueueItem[];
  inFlight: { messageId: string } | null;
  attemptedInterrupt: Set<string>;
  /** Items the daemon reported gone/dispatching; skipped until the next fresh queue snapshot. */
  staleSkip: Set<string>;
  forceTimer: TimerHandle | null;
  retryTimer: TimerHandle | null;
  attachRetryTimer: TimerHandle | null;
  cleanups: Array<() => void>;
  disposed: boolean;
  /** Consecutive attach/promote/subscription failures; drives the throttled failure log. */
  failStreak: number;
  /**
   * Monotonic attach-round counter (dispatch 47 / R17 R1-1). Every attach round captures its
   * generation; teardownSubscriptions bumps it. Async callbacks of a round (queue onError,
   * timeline ready, refresh, timeline/agent-update events) only act while their generation is
   * current, so a stale RPC answer from an old round can never tear down or mislabel a newer one.
   */
  attachGeneration: number;
  /**
   * Monotonic promote-round counter (dispatch 51-A G1-03). Bumped by teardownSubscriptions,
   * perTurnCleanup, untrack and dispose. A doPromote continuation captured before the bump must not
   * mutate inFlight / failStreak / staleSkip / retryTimer of a newer round, so a stale promote result
   * can neither block nor mislabel the current delivery round.
   */
  promoteGeneration: number;
}

function isAgentSource(item: PaseoAgentQueueItem): boolean {
  return item.sender.kind === "agent_notification" || item.sender.kind === "agent_message";
}

/**
 * Transitional compatibility (REQ-02 retired, dispatch 134-D): recovery messages queued BEFORE the
 * retirement carry the plugin-owned messageId prefix. The retired relay-recovery module is deleted and
 * Paseo 0.22.2 native subscription recovery now owns re-delivery, but during the upgrade window such
 * pre-queued items may still arrive. They are user-sourced (no impersonated child agent) and are the
 * ONLY kind of user-sourced item we promote. The queued item's `id` is the sent messageId (daemon enqueueMessage).
 */
function isRecoveryMessage(item: PaseoAgentQueueItem): boolean {
  return typeof item.id === "string" && item.id.startsWith(RECOVERY_MESSAGE_PREFIX);
}

/** Candidate queued results: agent-sourced or plugin recovery messages; still queued, not held. Other user/change_request items are never candidates. */
function candidates(state: ControllerState): PaseoAgentQueueItem[] {
  return state.items
    .filter(
      (item) =>
        (isAgentSource(item) || isRecoveryMessage(item)) &&
        item.state === "queued" &&
        item.held === false &&
        !state.staleSkip.has(item.id),
    )
    .sort((a, b) => a.seq - b.seq);
}

function isStuck(state: ControllerState, item: PaseoAgentQueueItem, now: number): boolean {
  return now - Date.parse(item.enqueuedAt) >= STUCK_GRACE_MS;
}

/**
 * enqueuedAt as epoch ms, falling back to `fallbackNow` when the daemon sent an unparseable
 * timestamp. NaN would otherwise make `isStuck` permanently false (the item never delivers)
 * and the force deadline NaN (timer never fires or fires immediately).
 */
function enqueuedAtMs(item: PaseoAgentQueueItem, fallbackNow: number): number {
  const parsed = Date.parse(item.enqueuedAt);
  return Number.isFinite(parsed) ? parsed : fallbackNow;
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

/**
 * CHO-O1 (R133): a successful `promote(targetSeq, "interrupt")` releases the whole host-side
 * `seq <= targetSeq` prefix. Retire every local queue entry in that prefix right away so a queue
 * snapshot arriving later than the RPC answer can never make armForceTimer or a tool gap
 * re-promote an already-released earlier item. Entries with `seq > targetSeq` (including ones
 * that appeared in a snapshot while the RPC was in flight) are deliberately left untouched.
 */
function retirePromotedPrefix(state: ControllerState, targetSeq: number): void {
  for (const item of state.items) {
    if (item.seq <= targetSeq) state.attemptedInterrupt.add(item.id);
  }
}

export function createNotificationDelivery(deps: NotificationDeliveryDeps): NotificationDelivery {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const resolveServicePaseo = (observed: PaseoApi | null | undefined): PaseoApi | null | undefined =>
    deps.paseo ?? observed;

  const controllers = new Map<string, ControllerState>();
  const hookRemovers: Array<() => void> = [];
  let disposed = false;

  const enabled = () => deps.getSettings()?.notificationDeliveryEnabled === true;
  // Only consulted after enabled() confirmed a non-null ready configuration.
  const forceWaitMs = () => (deps.getSettings()?.notificationForceWaitSeconds ?? Number.POSITIVE_INFINITY) * 1000;
  const busy = (state: ControllerState) => state.inFlight !== null || state.retryTimer !== null;
  const log = deps.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const logError = deps.logError ?? ((line: string) => process.stderr.write(`${line}\n`));

  function noteFailure(state: ControllerState, context: string, error: unknown): void {
    state.failStreak += 1;
    if (state.failStreak === 1 || state.failStreak % FAILURE_LOG_EVERY === 0) {
      logError(
        `[notification-delivery] ${context} failed agent=${state.agentId} (streak ${state.failStreak}): ${describeError(error)}`,
      );
    }
  }

  function noteRecovered(state: ControllerState, context: string): void {
    if (state.failStreak === 0) return;
    log(`[notification-delivery] ${context} recovered agent=${state.agentId} after ${state.failStreak} failure(s)`);
    state.failStreak = 0;
  }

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

  function clearAttachRetryTimer(state: ControllerState): void {
    if (state.attachRetryTimer !== null) {
      clearTimer(state.attachRetryTimer);
      state.attachRetryTimer = null;
    }
  }

  function armForceTimer(state: ControllerState): void {
    clearForceTimer(state);
    // Unattached controllers have no live queue view; an in-flight promote or a retry backoff
    // re-evaluates when it settles (doPromote / retry callback), so arming here would either
    // fire into a torn-down state or re-fire at delay 0 in a tight loop while busy.
    // G1-07: before refresh confirms the root identity, no force deadline may even be armed —
    // an expired queued candidate would otherwise fire a delay-0 interrupt at a worker/sub-session
    // whose refresh answer has not landed yet.
    if (state.disposed || !enabled() || !state.running || !state.attached || !state.verifiedRoot || busy(state)) return;
    const target = targetCandidate(state);
    // Only UNATTEMPTED candidates decide the deadline: an already-promoted item that still sits
    // in the local snapshot must not pull the force deadline forward (early fire), and the
    // longest-waiting remaining item is the one whose grace actually matters.
    const pending = candidates(state).filter((item) => !state.attemptedInterrupt.has(item.id));
    const earliest = pending[0];
    if (!target || !earliest) return;
    // The longest-waiting (earliest) candidate decides when to force; by then it is well past grace.
    const enqueuedMs = enqueuedAtMs(earliest, now());
    const deadline = enqueuedMs + forceWaitMs();
    // tryInterrupt only acts once an item is past the stuck grace; never arm a zero-delay
    // re-fire loop before that even if forceWaitMs were configured below the grace.
    const delay = Math.max(0, Math.max(deadline, enqueuedMs + STUCK_GRACE_MS) - now());
    state.forceTimer = setTimer(() => {
      state.forceTimer = null;
      // Force delivery regardless of where the turn is (mid tool call included). When the
      // interrupt cannot run (nothing stuck yet, held target, busy), re-arm against the
      // remaining grace instead of dropping the chain; armForceTimer's guards keep this
      // from becoming a tight loop, and it stops entirely once no unattempted candidate is left.
      if (!tryInterrupt(state)) evaluate(state);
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
    // G1-07: the tool-gap path (onTimeline) and every retry/force callback funnel through here;
    // none may promote before the refresh identity confirmation (verifiedRoot).
    if (state.disposed || !state.attached || !state.verifiedRoot || !enabled() || !state.running || busy(state)) return false;
    const cands = candidates(state);
    const stuckExists = cands.some((item) => !state.attemptedInterrupt.has(item.id) && isStuck(state, item, now()));
    if (!stuckExists) return false;
    const target = targetCandidate(state);
    if (!target) return false;
    // Mark before the call so the same item is not re-picked while in flight; removed again on throw.
    state.attemptedInterrupt.add(target.id);
    state.inFlight = { messageId: target.id };
    void doPromote(state, target.id, target.seq);
    return true;
  }

  async function doPromote(state: ControllerState, messageId: string, targetSeq: number): Promise<void> {
    const handle = state.handle;
    if (!handle) {
      state.inFlight = null;
      // Defensive: never strand the remaining candidates when the handle vanished mid-flight.
      evaluate(state);
      return;
    }
    // Dispatch 51-A G1-03: capture this promote's round. A continuation that lands after a teardown /
    // turn boundary / untrack / dispose (or onto a different handle) must not mutate the newer round's
    // inFlight / failStreak / staleSkip / retryTimer.
    const attachGen = state.attachGeneration;
    const promoteGen = state.promoteGeneration;
    const stale = () =>
      state.disposed ||
      state.attachGeneration !== attachGen ||
      state.promoteGeneration !== promoteGen ||
      state.handle !== handle;
    try {
      const result = await handle.queue.promote(messageId, "interrupt");
      if (stale()) return;
      state.inFlight = null;
      // The RPC settled (promoted or already handled elsewhere): any failure streak ends here.
      noteRecovered(state, "promote");
      if (!result.promoted) {
        // not_found / already_dispatching: already handled elsewhere; never an error. Skip the item
        // until the next fresh queue snapshot so a stale local view cannot cause a retry loop.
        state.staleSkip.add(messageId);
        evaluate(state);
        return;
      }
      // CHO-O1: the host released every queued item with seq <= targetSeq. Retire that whole local
      // prefix now, before any late snapshot replaces state.items or a timer/tool gap can re-pick it.
      retirePromotedPrefix(state, targetSeq);
      evaluate(state);
    } catch (error) {
      if (stale()) return;
      // Result unknown (e.g. daemon timeout/disconnect): do not permanently give up the item.
      noteFailure(state, "promote", error);
      state.inFlight = null;
      state.attemptedInterrupt.delete(messageId);
      clearRetryTimer(state);
      // Fixed backoff; busy() blocks any other promote until this fires, so no tight retry loop.
      state.retryTimer = setTimer(() => {
        state.retryTimer = null;
        // The retry may find nothing interruptible (item dispatched, held by a user Stop, turn
        // ended); re-evaluate so remaining candidates keep a force deadline instead of stranding.
        if (!tryInterrupt(state)) evaluate(state);
      }, RETRY_BACKOFF_MS);
    }
  }

  function onQueue(state: ControllerState, queueState: PaseoAgentQueueState): void {
    if (state.disposed || !state.attached) return;
    // Normalize unparseable enqueuedAt once at the snapshot boundary (treated as "enqueued at
    // first observation"), so both the stuck-grace check and the force deadline measure a real
    // wait instead of NaN. armForceTimer keeps the same validation as defense in depth.
    const observedAt = now();
    state.items = queueState.items.map((item) =>
      Number.isFinite(Date.parse(item.enqueuedAt)) ? item : { ...item, enqueuedAt: new Date(observedAt).toISOString() },
    );
    state.staleSkip.clear();
    evaluate(state);
  }

  function onTimeline(state: ControllerState, event: PaseoAgentTimelineEvent): void {
    if (state.disposed || !state.attached) return;
    if (!("event" in event)) return;
    if (event.event.type === "error") {
      onSubscriptionFailure(state, "timeline subscription", event.event.error);
      return;
    }
    if (event.event.type !== "timeline") return;
    const item = event.event.item;
    if (item.type !== "tool_call") return;
    if (item.status !== "completed" && item.status !== "failed" && item.status !== "canceled") return;
    // R252 r2 M-02: forward completed tool calls only after refresh identity verification confirms
    // a non-worker controller root. Before verifiedRoot the worker/sub-session identity window must
    // never leak events to the tagger; teardown/reconnect resets verifiedRoot and re-closes the gate.
    if (item.status === "completed" && state.verifiedRoot === true && typeof deps.onToolCallCompleted === "function") {
      try {
        deps.onToolCallCompleted(state.agentId, item);
      } catch {
        // Observer failures must never affect notification delivery.
      }
    }
    // A terminal tool call while the turn is still running is the gap before the next call.
    tryInterrupt(state);
  }

  /** Tear down subscriptions and delivery timers; mark unattached so a re-attach can follow. */
  function teardownSubscriptions(state: ControllerState): void {
    state.attached = false;
    state.handle = null;
    // G1-07: a reconnect must re-verify identity; never inherit the previous round's confirmation.
    state.verifiedRoot = false;
    // Dispatch 47: invalidate every async callback still pending for the torn-down round.
    state.attachGeneration += 1;
    // Dispatch 51-A G1-03: also invalidate any in-flight promote continuation of this round.
    state.promoteGeneration += 1;
    for (const cleanup of state.cleanups) {
      try {
        cleanup();
      } catch {
        // Best-effort release of subscriptions.
      }
    }
    state.cleanups = [];
    clearForceTimer(state);
    clearRetryTimer(state);
    state.items = [];
    state.inFlight = null;
  }

  /** Any subscription failed: tear down once, then re-attach after a fixed backoff (no tight loop). */
  function onSubscriptionFailure(state: ControllerState, context: string, error: unknown): void {
    if (state.disposed || !state.attached) return;
    noteFailure(state, context, error);
    teardownSubscriptions(state);
    clearAttachRetryTimer(state);
    state.attachRetryTimer = setTimer(() => {
      state.attachRetryTimer = null;
      attach(state);
    }, ATTACH_RETRY_MS);
  }

  /**
   * Register a subscription release. If a synchronous failure already tore the state down while
   * the subscription was being established (`attached` flipped back to false), the just-created
   * subscription is released right away instead of being pushed into a cleanup list nobody runs.
   */
  function registerCleanup(state: ControllerState, cleanup: () => void): void {
    if (state.attached && !state.disposed) {
      state.cleanups.push(cleanup);
      return;
    }
    try {
      cleanup();
    } catch {
      // Best-effort release of a subscription established during a failed attach.
    }
  }

  /**
   * Idempotently attach subscriptions once the agent is registered and a turn is starting.
   *
   * CH-R3-2: `attached` is set BEFORE the establishment block and the whole block is guarded.
   * `handle.queue.subscribe` calls `daemonClient.agentQueue(id)` → `assertAgentMessageQueueSupported()`
   * on its first line (`@getpaseo/client/dist/index.js:431`, `daemon-client-core.js:2992-2994,3059-3064`),
   * which throws synchronously when the host does not advertise the queue feature; `timeline.subscribe`,
   * `handle.subscribe` and an abnormal `handle.refresh()` can throw synchronously as well. Before
   * this guard such a throw left `attached = true` with no subscription and no re-attach, and escaped
   * `attach()` as an uncaught exception from the `agent.open.before` (immediateAttach) hook or the
   * attach-retry timer callback. Every synchronous failure now funnels through
   * `onSubscriptionFailure`: the cleanups that did register are released once, `attached` is reset
   * and the fixed-backoff re-attach is scheduled.
   */
  function attach(state: ControllerState): void {
    if (state.disposed || state.attached) return;
    if (typeof state.paseo?.agents?.ref !== "function") return;
    clearAttachRetryTimer(state);
    // Dispatch 47 (R1-1): this round's generation. Captured AFTER the idempotency guards so a
    // no-op attach call never invalidates the live round's callbacks.
    const gen = ++state.attachGeneration;
    state.attached = true;
    try {
      const handle = state.paseo.agents.ref(state.agentId);
      state.handle = handle;

      const unsubscribeQueue = handle.queue.subscribe(
        (queueState) => {
          if (state.attachGeneration === gen) onQueue(state, queueState);
        },
        {
          onError: (error) => {
            if (state.attachGeneration === gen) onSubscriptionFailure(state, "queue subscription", error);
          },
        },
      );
      registerCleanup(state, unsubscribeQueue);
      // A synchronous onError inside subscribe already tore the state down: stop establishing.
      if (!state.attached) return;
      const timelineSub = handle.timeline.subscribe((event) => {
        if (state.attachGeneration === gen) onTimeline(state, event);
      });
      registerCleanup(state, () => timelineSub());
      if (!state.attached) return;

      // Dispatch 51-A G1-00: handle.subscribe() does NOT send a server subscription RPC — it only
      // registers a local listener fed by paseo.agents.list({subscribe:{}}), which this plugin never
      // calls, so onAgentUpdate would NEVER fire. state.running is therefore driven authoritatively by
      // the agent.turn.before / agent.turn.after lifecycle hooks (and confirmed by refresh below);
      // cleanup stays with agent.close.after / agent.archive.after. The dead subscription is removed.

      // Dispatch 47 (R1-1) + 51-A G1-02: establishment is confirmed by the REAL async answers, not by a
      // microtask. In the 0.22.0 client, ready rejection / refresh failure / queue onError arrive
      // after RPC round-trips (macrotasks), so a microtask here would always run FIRST and log a
      // spurious "attach recovered" before every async failure, defeating the throttle. Contract
      // boundary: timelineSub.ready AND handle.refresh() must both resolve while this generation
      // is still attached before a recovery line is logged. The first onQueue snapshot is
      // deliberately NOT awaited: queue.subscribe exposes no ready promise and an empty queue may
      // not push a snapshot immediately; a queue failure still tears down via its onError.
      // G1-02: both checks are Promise<boolean> that NEVER reject (failure branches return false after
      // the generation-guarded teardown), and refresh is invoked inside a microtask so even a
      // SYNCHRONOUS throw becomes a handled rejection. Promise.all therefore always constructs and
      // always settles — there is no unhandledRejection window from a late ready rejection.
      const readyCheck = Promise.resolve(timelineSub.ready).then(() => true, (error) => {
        if (state.attachGeneration === gen) onSubscriptionFailure(state, "timeline ready", error);
        return false;
      });
      const refreshCheck = Promise.resolve().then(() => handle.refresh()).then((refetched) => {
        if (state.disposed || !state.attached || state.attachGeneration !== gen) return false;
        // G1-CHO-04: fail closed when refresh returns null or omits the agent snapshot;
        // never mark verifiedRoot = true without authoritative labels.
        if (!refetched?.agent) {
          onSubscriptionFailure(state, "refresh empty agent", new Error("refresh returned no agent snapshot"));
          return false;
        }
        // G1-00: validate worker/child labels from the authoritative refresh and auto-untrack so a
        // hot-reloaded worker/sub-session auto-registered at turn.before is never interrupted.
        const labels = refetched.agent.labels ?? {};
        const parentLabel = labels["paseo.parent-agent-id"];
        if (
          labels["orchestrator.role"] === "worker" ||
          labels["dsh-orchestrator.role"] === "worker" ||
          (typeof parentLabel === "string" && parentLabel.trim().length > 0)
        ) {
          untrack(state.agentId);
          return false;
        }
        // Only CONFIRM running — never reset a turn.before-set true back to false on a transient idle
        // (handle.subscribe never pushes, so the hooks are the authority; refresh may only raise it).
        if (handle.status === "running") state.running = true;
        // G1-07: identity confirmed (non-worker / non-sub-session). Open the delivery gate and
        // recompute immediately so a past-due candidate delivers right after confirmation instead
        // of waiting for the next queue/timeline event.
        state.verifiedRoot = true;
        evaluate(state);
        return true;
      }, (error) => {
        if (state.attachGeneration === gen) onSubscriptionFailure(state, "refresh", error);
        return false;
      });
      void Promise.all([readyCheck, refreshCheck]).then(([readyOk, refreshOk]) => {
        if (readyOk && refreshOk && !state.disposed && state.attached && state.attachGeneration === gen) {
          noteRecovered(state, "attach");
        }
      }, () => {});
    } catch (error) {
      onSubscriptionFailure(state, "attach", error);
    }
  }

  /** Turn end keeps subscriptions for the next turn; only delivery timers/state are reset. */
  function perTurnCleanup(state: ControllerState): void {
    // Dispatch 51-A G1-03: invalidate any in-flight promote of the ending turn so its late result
    // cannot pollute the next turn's delivery state (subscriptions stay attached, same attachGen).
    state.promoteGeneration += 1;
    clearForceTimer(state);
    clearRetryTimer(state);
    clearAttachRetryTimer(state);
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
    clearAttachRetryTimer(state);
    teardownSubscriptions(state);
  }

  function trackController(agentId: string, paseo: PaseoApi, options?: { immediateAttach?: boolean }): void {
    if (disposed) return;
    const existing = controllers.get(agentId);
    if (existing) {
      // CH-D1: a refresh replay can arrive while the controller is already registered but NOT yet
      // attached (the first open recorded it; turn.before has not fired). Do not drop the
      // immediateAttach request: attach now so the already-running turn is covered instead of
      // staying blind until the next turn. attach() is idempotent, and any failure still falls
      // into the fixed-backoff re-attach recovery.
      if (options?.immediateAttach && !existing.attached && typeof paseo?.agents?.ref === "function") {
        existing.paseo = paseo;
        attach(existing);
      }
      return;
    }
    // Guard for contexts without a live SDK (e.g. unit tests of the injection hook).
    if (typeof paseo?.agents?.ref !== "function") return;
    // Open fires before the session is registered: only record the controller; attach at turn.before.
    const state: ControllerState = {
      agentId,
      paseo,
      handle: null,
      attached: false,
      running: false,
      verifiedRoot: false,
      items: [],
      inFlight: null,
      attemptedInterrupt: new Set(),
      staleSkip: new Set(),
      forceTimer: null,
      retryTimer: null,
      attachRetryTimer: null,
      cleanups: [],
      disposed: false,
      failStreak: 0,
      attachGeneration: 0,
      promoteGeneration: 0,
    };
    controllers.set(agentId, state);
    // CH-D1: a refresh replay targets an already-registered session, so attaching now is safe and
    // covers the current turn. Any failure still falls into the fixed-backoff re-attach recovery.
    if (options?.immediateAttach) attach(state);
  }

  function settingsChanged(): void {
    if (disposed) return;
    for (const state of controllers.values()) {
      if (state.disposed) continue;
      if (!enabled() || !state.running) {
        // Delivery off / controller not running: drop pending delivery timers (safe after stop).
        clearForceTimer(state);
        clearRetryTimer(state);
        continue;
      }
      if (!state.attached) continue; // subscriptions attach at turn.before / refresh; nothing to recompute yet
      // Re-arm the force deadline against the latest forceWaitMs. armForceTimer clamps the delay
      // to 0, so a deadline that is already reached interrupts immediately.
      clearForceTimer(state);
      evaluate(state);
    }
  }

  hookRemovers.push(
    deps.addHook("agent.turn.before", async ({ agent }, context) => {
      let state = controllers.get(agent.id);
      if (!state) {
        // Dispatch 51-A G1-00: a plugin hot-reload clears the controllers Map; an old controller may
        // enter turn.before WITHOUT an agent.open.before(reason=refresh) replay. Auto-register an
        // eligible root session here (worker/sub-session labels are re-checked on attach's refresh).
        // Dispatch 65-A R2-G1-02: registration is a LIFECYCLE fact, independent of the delivery
        // switch — running/attach happen even while delivery is off, so a mid-turn off→on save
        // resumes via settingsChanged immediately instead of waiting for the next turn. Delivery
        // itself stays gated by enabled() inside evaluate/tryInterrupt.
        if (agent.background || agent.parentAgentId) return;
        trackController(agent.id, resolveServicePaseo(context.paseo) as PaseoApi);
        state = controllers.get(agent.id);
        if (!state) return;
      }
      // Authoritative lifecycle: a turn is starting NOW. handle.subscribe never pushes server updates,
      // so the hook drives running (a lifecycle fact, independent of the delivery setting). Set running,
      // attach (idempotent) and recompute deadlines immediately — regardless of whether this call just
      // attached, so gap/force delivery never stalls. evaluate() itself gates delivery on enabled().
      state.running = true;
      attach(state);
      evaluate(state);
    }),
  );
  hookRemovers.push(
    deps.addHook("agent.turn.after", async ({ agent, outcome }, context) => {
      const state = controllers.get(agent.id);
      if (!state) return;
      // Authoritative turn end: stop delivery and reset per-turn state (subscriptions stay attached).
      state.running = false;
      perTurnCleanup(state);
    }),
  );
  hookRemovers.push(
    deps.addHook("agent.close.after", async ({ agent }) => {
      untrack(agent.id);
    }),
  );
  hookRemovers.push(
    deps.addHook("agent.archive.after", async ({ agent }, context) => {
      untrack(agent.id);
    }),
  );

  return {
    trackController,
    settingsChanged,
    async sendQueuedNotice(agentId: string, text: string, fallbackPaseo?: PaseoApi): Promise<boolean> {
      if (disposed) return false;
      const target = typeof agentId === "string" ? agentId.trim() : "";
      const body = typeof text === "string" ? text : "";
      if (!target || body.trim().length === 0) return false;
      const state = controllers.get(target);
      const api = state?.paseo ?? resolveServicePaseo(fallbackPaseo) ?? fallbackPaseo;
      if (!api || typeof api.agents?.ref !== "function") return false;
      try {
        await api.agents.ref(target).send(body, { activeTurnBehavior: "queue" });
        return true;
      } catch (error) {
        log(`[notification-delivery] queued policy notice failed agent=${target}: ${describeError(error)}`);
        return false;
      }
    },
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
