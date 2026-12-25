import { randomUUID } from "node:crypto";
import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";
import type { PaseoApiLike } from "./target-host-client.ts";
import { describeError } from "./sanitize.ts";
import {
  HOST_LOAD_REMINDER_CHAR_BUDGET,
  buildLoadFingerprint,
  buildLoadReminderText,
  capReminderText,
  isLoadReminderEligible,
  type HostLoadService,
  type HostLoadSnapshot,
} from "./host-load.ts";

/**
 * R115 — 空闲/低负载可承接主机提醒状态机（严格防风暴、绝不误唤醒）。
 *
 * 公开契约核实结论（@getpaseo/plugin 0.22.4）：
 *  - `agent.turn.before` / `agent.turn.after` 是只观察的事件钩子（waits:false，返回值 void），
 *    不能向当前回合注入 appendSystemPrompt 或附加块；唯一能附带指令的是 `agent.open.before`，
 *    且只在会话打开时生效、不是每回合。
 *  - 公开 API 里把文字送进主控的唯一方式是 `paseo.agents.ref(id).send(text, options)`。
 *    对不支持 steer 的执行器直接 steer 会走 allowReplace 替换正在跑的回合；interrupt 会打断；
 *    只有 `{ activeTurnBehavior: "queue", messageId }` 是非替换、非打断的安全语义。
 *
 * 触发条件（缺一不可）：
 *  1. 被追踪的主控已通过 attach 的 refresh 身份确认（verifiedRoot），worker/子会话永不提醒；
 *  2. 主控回合正常以 completed 结束（canceled/failed 或 Stop 后 held 队列一律不提醒）；
 *     首回合在 refresh 确认前结束的合法 completed 回合记入 pendingEndedTurn，确认后补评估；
 *  3. 设置 ready 且 enabled，登记目标 >= 2；
 *  4. fresh 实时快照（仅统计计数完整的可达在线已登记主机；truncated 主机不参与）存在相对
 *     可承接余量（maxRunning > minRunning）且本主控仍有自己派出的在跑子会话；
 *  5. 防风暴：每回合最多 1 次、同事实指纹 TTL 去重、冷却时间、单会话最大真实发送次数上限；
 *     发送失败计入尝试并冷却；成功撤回不消耗真实提醒配额与指纹 TTL。
 *  6. M-02 “提醒空结束抑制”：由负载提醒自身唤醒的回合若正常结束且本主控自有在跑子会话签名
 *     未变化，立即进入抑制态；此后外部主机总计数即使持续波动也不再重复唤醒，直到本主控自有
 *     子会话集合变化或有新的真实（非提醒触发）正常回合完成才解除。
 */

export const HOST_LOAD_REMINDER_MAX_CHARS = HOST_LOAD_REMINDER_CHAR_BUDGET;
export const DEFAULT_HOST_LOAD_REMINDER_COOLDOWN_MS = 120_000;
export const DEFAULT_HOST_LOAD_REMINDER_MAX_PER_SESSION = 3;
export const DEFAULT_HOST_LOAD_REMINDER_FINGERPRINT_TTL_MS = 600_000;
export const DEFAULT_HOST_LOAD_REMINDER_WITHDRAW_BACKOFF_MS = 1000;

type TimerHandle = unknown;

export type HostLoadReminderSendOutcome =
  | "sent"
  | "already_dispatched"
  | "withdraw_uncertain"
  | "withdrawn"
  | "withdraw_failed"
  | "failed";

export interface HostLoadReminderSendResult {
  outcome: HostLoadReminderSendOutcome;
  /** Optional sanitized-on-log detail for failures. */
  detail?: string;
}

export interface HostLoadReminderSendMeta {
  maxChars: number;
}

export interface HostLoadReminderOptions {
  service: Pick<HostLoadService, "getSnapshot">;
  getSettings: () => CrossHostOrchestratorSettingsValues | null;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  cooldownMs?: number;
  maxPerSession?: number;
  fingerprintTtlMs?: number;
  withdrawBackoffMs?: number;
  /** Injectable for tests; default sends a non-interrupting queue message and withdraws on a raced wake. */
  sendReminder?: (
    paseo: PaseoApiLike,
    agentId: string,
    text: string,
    meta: HostLoadReminderSendMeta,
  ) => Promise<HostLoadReminderSendResult>;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}

export interface HostLoadReminder {
  /** agent.turn.before: the controller turn is now running; cancel any pending idle retry. */
  onTurnStarted(agentId: string, paseo: PaseoApiLike): void;
  /** attach refresh confirmed this agent is a real root controller (non-worker / non-sub-session). */
  onVerified(agentId: string, paseo: PaseoApiLike): void;
  /** agent.turn.after: evaluate an idle reminder only for a normally completed, non-held turn. */
  onTurnEnded(agentId: string, paseo: PaseoApiLike, info: { outcomeKind: string; held: boolean }): void;
  /** Controller closed/archived/disposed or failed root verification: forget it and cancel timers. */
  untrack(agentId: string): void;
  settingsChanged(): void;
  dispose(): void;
}

interface ReminderState {
  agentId: string;
  paseo: PaseoApiLike;
  tracked: boolean;
  verified: boolean;
  running: boolean;
  /** Incremented on every turn start/end, untrack, dispose and settings-off; dirties in-flight sends. */
  generation: number;
  timer: TimerHandle | null;
  timerDueAt: number;
  evaluating: boolean;
  inFlight: boolean;
  /** M-03: an evaluation was requested while one was already in flight (e.g. next turn ended). */
  pendingReevaluate: boolean;
  /** M-08: a completed turn ended before refresh confirmed root identity. */
  pendingEndedTurn: boolean;
  /** Real reminders delivered (`sent`) only; drives the per-session reminder quota. */
  attemptCount: number;
  /** Failed / withdraw_failed attempts (separate bounded failure budget; never consumes sent quota). */
  failureCount: number;
  lastAttemptAt: number | null;
  /** Fact fingerprints of actually delivered reminders, with the time they were sent. */
  fingerprintSentAt: Map<string, number>;
  /** M-02: true after a delivered reminder until the next turn starts (that turn is reminder-woken). */
  reminderArmedForTurn: boolean;
  /** M-02: whether the currently running turn was started by our reminder message. */
  currentTurnWasReminder: boolean;
  /** M-02: own running sub-session signature at the time the delivered reminder was sent. */
  signatureAtReminder: string | null;
  /** M-02: set when a reminder-woken turn completed; evaluated against the fresh snapshot. */
  postReminderCheckSignature: string | null;
  /** M-02: while non-null, external count changes cannot wake until own signature changes / normal turn. */
  suppressedOwnSignature: string | null;
  /**
   * R-01: while a send is in flight, remember whether a new turn started/ended inside it. A host may
   * dispatch our queued reminder before handle.send resolves; the structured outcome then lets us
   * bind the still-running turn to this reminder, or suppress immediately if it already ended empty.
   */
  sendTurnTracker: { started: boolean; ended: boolean; completedNonHeld: boolean } | null;
}

function isApplicable(settings: CrossHostOrchestratorSettingsValues | null): settings is CrossHostOrchestratorSettingsValues {
  return settings !== null && settings.enabled === true && Array.isArray(settings.targetHosts) && settings.targetHosts.length >= 2;
}

export function createHostLoadReminder(options: HostLoadReminderOptions): HostLoadReminder {
  const now = options.now ?? (() => Date.now());
  const cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_HOST_LOAD_REMINDER_COOLDOWN_MS);
  const maxPerSession = Math.max(0, options.maxPerSession ?? DEFAULT_HOST_LOAD_REMINDER_MAX_PER_SESSION);
  const fingerprintTtlMs = Math.max(0, options.fingerprintTtlMs ?? DEFAULT_HOST_LOAD_REMINDER_FINGERPRINT_TTL_MS);
  const withdrawBackoffMs = Math.max(0, options.withdrawBackoffMs ?? DEFAULT_HOST_LOAD_REMINDER_WITHDRAW_BACKOFF_MS);
  const defaultSetTimer = (callback: () => void, ms: number): TimerHandle => {
    const handle = setTimeout(callback, Math.max(0, ms));
    if (typeof handle === "object" && handle !== null && "unref" in handle && typeof handle.unref === "function") {
      handle.unref();
    }
    return handle;
  };
  const defaultClearTimer = (handle: TimerHandle) => clearTimeout(handle as ReturnType<typeof setTimeout>);
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const logError = options.logError ?? ((line: string) => process.stderr.write(`${line}\n`));
  const log = options.log ?? (() => {});

  const states = new Map<string, ReminderState>();
  let disposed = false;

  function getState(agentId: string, paseo: PaseoApiLike): ReminderState {
    let state = states.get(agentId);
    if (!state) {
      state = {
        agentId,
        paseo,
        tracked: true,
        verified: false,
        running: false,
        generation: 0,
        timer: null,
        timerDueAt: 0,
        evaluating: false,
        inFlight: false,
        pendingReevaluate: false,
        pendingEndedTurn: false,
        attemptCount: 0,
        failureCount: 0,
        lastAttemptAt: null,
        fingerprintSentAt: new Map(),
        reminderArmedForTurn: false,
        currentTurnWasReminder: false,
        signatureAtReminder: null,
        postReminderCheckSignature: null,
        suppressedOwnSignature: null,
        sendTurnTracker: null,
      };
      states.set(agentId, state);
    } else {
      state.paseo = paseo;
    }
    return state;
  }

  function clearStateTimer(state: ReminderState): void {
    if (state.timer !== null) {
      clearTimer(state.timer);
      state.timer = null;
      state.timerDueAt = 0;
    }
  }

  function hasReachedLimit(state: ReminderState): boolean {
    return state.attemptCount >= maxPerSession || state.failureCount >= maxPerSession;
  }

  function scheduleEvaluation(agentId: string, delayMs: number): void {
    if (disposed) return;
    const state = states.get(agentId);
    if (!state || !state.tracked) return;
    const delay = Math.max(0, delayMs);
    const dueAt = now() + delay;
    if (state.timer !== null) {
      if (state.timerDueAt <= dueAt) return;
      clearTimer(state.timer);
      state.timer = null;
    }
    state.timerDueAt = dueAt;
    state.timer = setTimer(() => {
      const current = states.get(agentId);
      if (!current || current.timer === null) return;
      current.timer = null;
      current.timerDueAt = 0;
      void evaluate(agentId);
    }, delay);
  }

  /**
   * M-04/M-07: default sender. Captures the handle and generation before sending; after send
   * returns, if ANY turn started (even one that already ended), untrack, dispose or settings-off
   * happened while in flight, it retracts the message with the captured handle and reports the
   * real structured outcome instead of pretending it was cleanly delivered.
   */
  async function defaultSend(paseo: PaseoApiLike, agentId: string, text: string): Promise<HostLoadReminderSendResult> {
    const stateAtSend = states.get(agentId);
    const generationAtSend = stateAtSend?.generation ?? -1;
    let handle: ReturnType<PaseoApiLike["agents"]["ref"]>;
    try {
      handle = paseo.agents.ref(agentId);
    } catch (error) {
      return { outcome: "failed", detail: describeError(error) };
    }
    const boundedText = capReminderText(text, HOST_LOAD_REMINDER_MAX_CHARS);
    const messageId = `cho-host-load-${randomUUID()}`;
    try {
      await handle.send(boundedText, { activeTurnBehavior: "queue", messageId });
    } catch (error) {
      return { outcome: "failed", detail: describeError(error) };
    }
    const current = states.get(agentId);
    const dirty =
      disposed ||
      !stateAtSend ||
      !current ||
      current !== stateAtSend ||
      !current.tracked ||
      current.generation !== generationAtSend ||
      !isApplicable(options.getSettings());
    if (!dirty) return { outcome: "sent" };
    const aliveAtReturn = () =>
      !disposed &&
      stateAtSend !== undefined &&
      current === stateAtSend &&
      current.tracked &&
      isApplicable(options.getSettings());
    if (typeof handle.queue?.withdraw !== "function") {
      if (aliveAtReturn()) return { outcome: "withdraw_uncertain", detail: "queue.withdraw unavailable" };
      return { outcome: "withdraw_failed", detail: "queue.withdraw unavailable" };
    }
    try {
      const result = await handle.queue.withdraw(messageId);
      if (result?.withdrawn === true) return { outcome: "withdrawn" };
      const reason = typeof result?.reason === "string" ? result.reason : "";
      if (reason === "already_dispatching" || reason === "not_found") {
        // R-01: the host accepted and dispatched/consumed OUR reminder before handle.send resolved.
        // Both public @getpaseo/server@0.22.4 reasons mean delivery. Only treat it as delivered while
        // the same controller state is alive and still applicable; a lifecycle termination/disable
        // must leave a warn trace (B-01), never silently become a success.
        if (aliveAtReturn()) return { outcome: "already_dispatched" };
        return { outcome: "withdraw_failed", detail: `withdraw returned withdrawn=false reason=${reason} during lifecycle termination` };
      }
      const reasonText = reason.length > 0 ? ` reason=${reason}` : "";
      const detail = `withdraw returned withdrawn=${String(result?.withdrawn)}${reasonText}`;
      // R-01 completion: an unknown false reason cannot prove the message was retracted. The host
      // may already have consumed it, so an active state warns once but conservatively records it
      // as possibly delivered (fingerprint + M-02 guard) and never schedules a cooldown re-wake.
      if (aliveAtReturn()) return { outcome: "withdraw_uncertain", detail };
      return { outcome: "withdraw_failed", detail };
    } catch (error) {
      const detail = describeError(error);
      if (aliveAtReturn()) return { outcome: "withdraw_uncertain", detail };
      return { outcome: "withdraw_failed", detail };
    }
  }

  async function evaluate(agentId: string): Promise<void> {
    const state = states.get(agentId);
    if (disposed || !state) return;
    if (state.evaluating || state.inFlight) {
      // M-03: remember that a newer event arrived while the old evaluation/send is still in flight.
      state.pendingReevaluate = true;
      return;
    }
    if (!state.tracked || !state.verified || state.running) return;
    if (!isApplicable(options.getSettings())) return;
    if (hasReachedLimit(state)) return;
    state.evaluating = true;
    const generation = state.generation;
    try {
      let snapshot: HostLoadSnapshot;
      try {
        snapshot = await options.service.getSnapshot(state.paseo, { controllerAgentId: agentId, fresh: true });
      } catch {
        // A failed/cancelled scan never wakes anyone and never leaks raw error text.
        return;
      }
      const current = states.get(agentId);
      if (disposed || !current || current !== state) return;
      if (current.generation !== generation || !current.tracked || !current.verified || current.running) return;
      if (!isApplicable(options.getSettings())) return;
      if (hasReachedLimit(current)) return;

      const signature = snapshot.controllerRunningSignature ?? "";
      // M-02: was this completed turn started by our own reminder? If own running sub-sessions did
      // not change at all, the controller looked and chose to stay in pure wait: suppress until
      // own signature changes or a real non-reminder turn completes (external count drift ignored).
      if (current.postReminderCheckSignature !== null) {
        const signatureAtSend = current.postReminderCheckSignature;
        current.postReminderCheckSignature = null;
        if (signature === signatureAtSend) {
          current.suppressedOwnSignature = signature;
          log(`[host-load-reminder] suppressed agent=${agentId} own-signature-unchanged`);
          return;
        }
        current.suppressedOwnSignature = null;
      }
      if (current.suppressedOwnSignature !== null) {
        if (signature === current.suppressedOwnSignature) return;
        current.suppressedOwnSignature = null;
      }
      if (!isLoadReminderEligible(snapshot)) return;

      const t = now();
      const fingerprint = buildLoadFingerprint(snapshot);
      const sentAt = current.fingerprintSentAt.get(fingerprint);
      if (sentAt !== undefined && t - sentAt < fingerprintTtlMs) return;
      if (current.lastAttemptAt !== null && t - current.lastAttemptAt < cooldownMs) {
        scheduleEvaluation(agentId, cooldownMs - (t - current.lastAttemptAt));
        return;
      }

      const text = capReminderText(buildLoadReminderText(snapshot), HOST_LOAD_REMINDER_MAX_CHARS);
      const send = options.sendReminder ?? defaultSend;
      // R-01: bind a reminder-woken turn to this delivery so its empty end enters M-02 suppression.
      // If the turn already ended before send resolved, cancel any timer/pending re-eval armed while
      // it was still misclassified, then compare a truly current signature against signatureAtSend.
      const bindReminderTurn = async (
        current: ReminderState,
        tracker: ReminderState["sendTurnTracker"],
        signatureAtSend: string,
      ) => {
        if (tracker?.started && tracker.ended) {
          current.currentTurnWasReminder = false;
          if (tracker.completedNonHeld) {
            clearStateTimer(current);
            current.pendingReevaluate = false;
            current.sendTurnTracker = null;
            let currentSignature = signatureAtSend;
            try {
              const latestSnapshot = await options.service.getSnapshot(current.paseo, { controllerAgentId: agentId, fresh: true });
              currentSignature = latestSnapshot.controllerRunningSignature ?? "";
            } catch {
              // A failed post-dispatch scan keeps the safe pre-send signature for suppression.
            }
            if (!disposed && states.get(agentId) === current && current.tracked && current.verified && !current.running) {
              if (currentSignature === signatureAtSend) {
                current.suppressedOwnSignature = signatureAtSend;
                log(`[host-load-reminder] suppressed agent=${agentId} own-signature-unchanged`);
              } else {
                current.suppressedOwnSignature = null;
                current.postReminderCheckSignature = null;
              }
            }
          }
        } else if (tracker?.started || current.running) {
          // Still running: later normal empty completion must go through M-02 suppression.
          current.currentTurnWasReminder = true;
        } else {
          // Defensive fallback when the host gave no turn event before send resolved.
          current.reminderArmedForTurn = true;
        }
      };
      current.inFlight = true;
      current.sendTurnTracker = { started: false, ended: false, completedNonHeld: false };
      let result: HostLoadReminderSendResult;
      try {
        const rawResult = await send(current.paseo, agentId, text, { maxChars: HOST_LOAD_REMINDER_MAX_CHARS });
        result = rawResult && typeof rawResult === "object" && typeof rawResult.outcome === "string" ? rawResult : { outcome: "failed", detail: "send returned no structured outcome" };
      } catch (error) {
        result = { outcome: "failed", detail: describeError(error) };
      }
      const still = states.get(agentId);
      const active = !disposed && still === current;
      const failedOutcome = result.outcome === "failed" || result.outcome === "withdraw_failed" || result.outcome === "withdraw_uncertain";
      // B-01: failure warnings are emitted OUTSIDE the lifecycle/state guard so a withdraw error that
      // races dispose()/untrack() is never silently swallowed. Every failed outcome logs exactly once.
      if (failedOutcome) {
        const label = result.outcome === "failed" ? "send failed" : "withdraw failed";
        logError(`[host-load-reminder] ${label} agent=${agentId}: ${describeError(result.detail ?? result.outcome)}`);
      }
      if (active) {
        if (result.outcome === "sent" || result.outcome === "already_dispatched") {
          const at = now();
          current.attemptCount += 1;
          current.lastAttemptAt = at;
          current.fingerprintSentAt.set(fingerprint, at);
          current.signatureAtReminder = signature;
          current.postReminderCheckSignature = null;
          if (result.outcome === "sent") {
            current.reminderArmedForTurn = true;
            log(`[host-load-reminder] sent agent=${agentId} chars=${text.length}`);
            // Sustained-skew retry: cancelled by onTurnStarted when the reminder's own turn begins.
            if (cooldownMs > 0 && !current.running) scheduleEvaluation(agentId, cooldownMs);
          } else {
            // R-01: our own queued reminder was already accepted/dispatched by the host.
            current.reminderArmedForTurn = false;
            log(`[host-load-reminder] sent agent=${agentId} chars=${text.length} via=already_dispatched`);
            await bindReminderTurn(current, current.sendTurnTracker, signature);
          }
        } else if (result.outcome === "withdraw_uncertain") {
          // R-01 completion: the warn was already emitted once above, but the host may have consumed
          // the message. Conservatively record the fingerprint + bind the current turn to M-02, and
          // never schedule a cooldown re-wake (nor consume sent/failure quotas or log sent).
          const at = now();
          current.lastAttemptAt = at;
          current.fingerprintSentAt.set(fingerprint, at);
          current.signatureAtReminder = signature;
          current.postReminderCheckSignature = null;
          current.reminderArmedForTurn = false;
          await bindReminderTurn(current, current.sendTurnTracker, signature);
        } else if (result.outcome === "withdrawn") {
          // M-05: a successfully retracted reminder never happened from the controller's view:
          // do not record its fingerprint, do not consume the real-reminder attempt quota.
          log(`[host-load-reminder] withdrawn agent=${agentId} chars=${text.length}`);
          if (current.tracked && current.verified && !current.running && withdrawBackoffMs > 0 && isApplicable(options.getSettings())) {
            scheduleEvaluation(agentId, withdrawBackoffMs);
          }
        } else {
          // "failed" or "withdraw_failed" in a still-active state: bounded cooldown, never logged as sent.
          current.failureCount += 1;
          current.lastAttemptAt = now();
          if (cooldownMs > 0 && !current.running && current.tracked && current.failureCount < maxPerSession) scheduleEvaluation(agentId, cooldownMs);
        }
      }
    } finally {
      state.sendTurnTracker = null;
      state.evaluating = false;
      state.inFlight = false;
      if (state.pendingReevaluate) {
        state.pendingReevaluate = false;
        const latest = states.get(agentId);
        if (
          !disposed &&
          latest === state &&
          state.tracked &&
          state.verified &&
          !state.running &&
          !hasReachedLimit(state) &&
          isApplicable(options.getSettings())
        ) {
          // M-03: a newer completed turn arrived while the previous evaluation was in flight.
          void evaluate(agentId);
        }
      }
    }
  }

  return {
    onTurnStarted(agentId, paseo) {
      if (disposed) return;
      const state = getState(agentId, paseo);
      state.tracked = true;
      // Notification-delivery may call onTurnStarted a second time for the same running turn via
      // attach's refresh confirmation; only a real idle -> running transition starts a new turn.
      if (!state.running) {
        state.running = true;
        state.generation += 1;
        if (state.inFlight && state.sendTurnTracker !== null) {
          state.sendTurnTracker.started = true;
          state.sendTurnTracker.ended = false;
          state.sendTurnTracker.completedNonHeld = false;
        }
        clearStateTimer(state);
        state.pendingEndedTurn = false;
        state.postReminderCheckSignature = null;
        if (state.reminderArmedForTurn) {
          state.reminderArmedForTurn = false;
          state.currentTurnWasReminder = true;
        } else {
          state.currentTurnWasReminder = false;
        }
      }
    },
    onVerified(agentId, paseo) {
      if (disposed) return;
      const state = getState(agentId, paseo);
      state.tracked = true;
      state.verified = true;
      // M-08: a completed turn that ended before refresh confirmed root identity is evaluated now.
      if (state.pendingEndedTurn && !state.running) {
        state.pendingEndedTurn = false;
        if (!hasReachedLimit(state) && isApplicable(options.getSettings())) {
          scheduleEvaluation(agentId, 0);
        }
      }
    },
    onTurnEnded(agentId, paseo, info) {
      if (disposed) return;
      const state = states.get(agentId);
      if (!state) return;
      state.paseo = paseo;
      const wasRunning = state.running;
      state.running = false;
      state.generation += 1;
      clearStateTimer(state);
      if (!wasRunning) return;
      if (state.inFlight && state.sendTurnTracker?.started) {
        state.sendTurnTracker.ended = true;
        state.sendTurnTracker.completedNonHeld = info.outcomeKind === "completed" && info.held !== true;
      }
      const wasReminderTurn = state.currentTurnWasReminder;
      state.currentTurnWasReminder = false;
      if (!state.tracked) return;
      if (info.outcomeKind !== "completed") {
        state.pendingEndedTurn = false;
        state.postReminderCheckSignature = null;
        return;
      }
      if (info.held) {
        state.pendingEndedTurn = false;
        state.postReminderCheckSignature = null;
        return;
      }
      if (!state.verified) {
        // M-08: keep the legitimate completed turn until refresh confirms whether this is a root.
        state.pendingEndedTurn = true;
        return;
      }
      state.pendingEndedTurn = false;
      if (wasReminderTurn && state.signatureAtReminder !== null) {
        state.postReminderCheckSignature = state.signatureAtReminder;
      } else {
        // A new real user/child-callback turn completed normally: lift any empty-ending suppression.
        state.postReminderCheckSignature = null;
        state.suppressedOwnSignature = null;
      }
      if (!isApplicable(options.getSettings())) return;
      if (hasReachedLimit(state)) return;
      scheduleEvaluation(agentId, 0);
    },
    untrack(agentId) {
      const state = states.get(agentId);
      if (!state) return;
      clearStateTimer(state);
      state.tracked = false;
      state.verified = false;
      state.running = false;
      state.generation += 1;
      state.pendingReevaluate = false;
      state.pendingEndedTurn = false;
      states.delete(agentId);
    },
    settingsChanged() {
      if (disposed) return;
      if (isApplicable(options.getSettings())) return;
      for (const state of states.values()) {
        clearStateTimer(state);
        // M-04: disabling settings while a send is in flight makes that send dirty (must withdraw).
        state.generation += 1;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const state of states.values()) {
        clearStateTimer(state);
        state.tracked = false;
        state.running = false;
        state.generation += 1;
      }
      states.clear();
    },
  };
}
