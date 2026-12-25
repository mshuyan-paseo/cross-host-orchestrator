import { randomUUID } from "node:crypto";
import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";
import type { PaseoApiLike } from "./target-host-client.ts";
import { describeError } from "./sanitize.ts";
import {
  buildLoadFingerprint,
  buildLoadReminderText,
  isLoadReminderEligible,
  type HostLoadService,
  type HostLoadSnapshot,
} from "./host-load.ts";

/**
 * R115 — 空闲主机负载提醒状态机（严格防风暴、绝不误唤醒）。
 *
 * 公开契约核实结论（@getpaseo/plugin 0.22.4）：
 *  - `agent.turn.before` / `agent.turn.after` 是只观察的事件钩子（waits:false，返回值 void），
 *    不能向当前回合注入 appendSystemPrompt 或附加块；唯一能附带指令的是 `agent.open.before`，
 *    且只在会话打开时生效、不是每回合——所以“每回合开头注入一行快照”的途径 A 在 0.22.4 不可行。
 *  - 公开 API 里把文字送进主控的唯一方式是 `paseo.agents.ref(id).send(text, options)`。
 *    `activeTurnBehavior:"steer"` 对不支持 steer 的执行器会走 allowReplace 替换正在跑的回合；
 *    `"interrupt"` 会打断；只有 `{ activeTurnBehavior: "queue", messageId }` 是非替换、非打断的安全语义：
 *    主控运行中它排在回合结束后，主控已空闲时它才开启一个新回合。我们只在主控回合已正常结束（idle）
 *    之后才调用，因此这条消息就是“空闲提醒”本身；若发送途中主控被原生完成通知/用户重新唤醒，
 *    消息会排在那个回合之后成为迟到二次唤醒，故发送返回后一旦发现主控已重新 running 就立刻
 *    `queue.withdraw(messageId)` 撤回。
 *
 * 触发条件（缺一不可）：
 *  1. 被追踪的主控已通过 attach 的 refresh 身份确认（verifiedRoot），worker/子会话永不提醒；
 *  2. 主控回合刚以 `completed` 正常结束（canceled/failed 或 Stop 后 held 队列一律不提醒）；
 *  3. 设置 ready 且 enabled，登记目标 >= 2；
 *  4. fresh 实时快照：>=2 台可达在线已登记主机中存在相对可承接余量（最空闲主机严格低于最忙主机；
 *     空闲机或有空闲/低负载可承接主机，不再局限 0-vs-2+ 的窄倾斜——例如 [1,3,3]、[1,2,2]、[0,1]
 *     都在范围），且本主控仍有自己派出的在跑子会话（controllerRunningCount 合计 > 0）——全机 0 在跑绝不发；
 *  5. 防风暴四道闸：同回合最多 1 次（仅 turn end 触发一次）、同事实指纹 TTL 去重、冷却时间、
 *     单会话最大次数上限；发送失败也计入尝试并进入冷却，绝不紧循环重试。
 */

export const HOST_LOAD_REMINDER_MAX_CHARS = 400;
export const DEFAULT_HOST_LOAD_REMINDER_COOLDOWN_MS = 120_000;
export const DEFAULT_HOST_LOAD_REMINDER_MAX_PER_SESSION = 3;
export const DEFAULT_HOST_LOAD_REMINDER_FINGERPRINT_TTL_MS = 600_000;

type TimerHandle = unknown;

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
  /** Injectable for tests; default sends a non-interrupting queue message and withdraws on a raced wake. */
  sendReminder?: (paseo: PaseoApiLike, agentId: string, text: string, meta: HostLoadReminderSendMeta) => Promise<void>;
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
  generation: number;
  timer: TimerHandle | null;
  timerDueAt: number;
  evaluating: boolean;
  inFlight: boolean;
  /** Total send attempts (successes + failures) for this controller session. */
  attemptCount: number;
  lastAttemptAt: number | null;
  /** Fact fingerprints already delivered, with the time they were sent. */
  fingerprintSentAt: Map<string, number>;
}

function isApplicable(settings: CrossHostOrchestratorSettingsValues | null): settings is CrossHostOrchestratorSettingsValues {
  return settings !== null && settings.enabled === true && Array.isArray(settings.targetHosts) && settings.targetHosts.length >= 2;
}

export function createHostLoadReminder(options: HostLoadReminderOptions): HostLoadReminder {
  const now = options.now ?? (() => Date.now());
  const cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_HOST_LOAD_REMINDER_COOLDOWN_MS);
  const maxPerSession = Math.max(0, options.maxPerSession ?? DEFAULT_HOST_LOAD_REMINDER_MAX_PER_SESSION);
  const fingerprintTtlMs = Math.max(0, options.fingerprintTtlMs ?? DEFAULT_HOST_LOAD_REMINDER_FINGERPRINT_TTL_MS);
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
        attemptCount: 0,
        lastAttemptAt: null,
        fingerprintSentAt: new Map(),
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

  async function defaultSend(paseo: PaseoApiLike, agentId: string, text: string): Promise<void> {
    const handle = paseo.agents.ref(agentId);
    const messageId = `cho-host-load-${randomUUID()}`;
    // Only queue: non-replacing, non-interrupting. When the controller is idle this starts the
    // single reminder turn; it can never replace a running turn (steer may) or interrupt one.
    await handle.send(text, { activeTurnBehavior: "queue", messageId });
    const current = states.get(agentId);
    if (!disposed && current && current.running && typeof handle.queue?.withdraw === "function") {
      // A native completion wake (or the user) started a real turn while the send was in flight:
      // the reminder is now queued behind that turn and would cause a second, stale wake, so retract it.
      try {
        await handle.queue.withdraw(messageId);
      } catch {
        // Best-effort retraction; a consumed/already-gone message is harmless.
      }
    }
  }

  async function evaluate(agentId: string): Promise<void> {
    const state = states.get(agentId);
    if (disposed || !state || state.evaluating || state.inFlight) return;
    if (!state.tracked || !state.verified || state.running) return;
    if (!isApplicable(options.getSettings())) return;
    if (state.attemptCount >= maxPerSession) return;
    state.evaluating = true;
    const generation = state.generation;
    try {
      let snapshot: HostLoadSnapshot;
      try {
        snapshot = await options.service.getSnapshot(state.paseo, { controllerAgentId: agentId, fresh: true });
      } catch {
        // A failed scan never wakes anyone and never leaks raw error text into the controller.
        return;
      }
      const current = states.get(agentId);
      if (disposed || !current || current !== state) return;
      if (current.generation !== generation || !current.tracked || !current.verified || current.running) return;
      if (!isApplicable(options.getSettings())) return;
      if (current.attemptCount >= maxPerSession) return;
      if (!isLoadReminderEligible(snapshot)) return;

      const t = now();
      const fingerprint = buildLoadFingerprint(snapshot);
      const sentAt = current.fingerprintSentAt.get(fingerprint);
      if (sentAt !== undefined && t - sentAt < fingerprintTtlMs) return;
      if (current.lastAttemptAt !== null && t - current.lastAttemptAt < cooldownMs) {
        scheduleEvaluation(agentId, cooldownMs - (t - current.lastAttemptAt));
        return;
      }

      const text = buildLoadReminderText(snapshot);
      const send = options.sendReminder ?? defaultSend;
      current.inFlight = true;
      try {
        await send(current.paseo, agentId, text, { maxChars: HOST_LOAD_REMINDER_MAX_CHARS });
        const still = states.get(agentId);
        if (!disposed && still === current) {
          const at = now();
          current.attemptCount += 1;
          current.lastAttemptAt = at;
          current.fingerprintSentAt.set(fingerprint, at);
          log(`[host-load-reminder] sent agent=${agentId} chars=${text.length}`);
          // Sustained-skew retry: if the controller stays idle until the cooldown ends, re-check the
          // live snapshot once. A new turn (including the one this reminder just woke) cancels it in
          // onTurnStarted; an unchanged fingerprint or all-idle snapshot stops the chain.
          if (cooldownMs > 0 && !current.running) scheduleEvaluation(agentId, cooldownMs);
        }
      } catch (error) {
        if (!disposed && states.get(agentId) === current) {
          current.attemptCount += 1;
          current.lastAttemptAt = now();
          logError(`[host-load-reminder] send failed agent=${agentId}: ${describeError(error)}`);
          if (cooldownMs > 0 && !current.running) scheduleEvaluation(agentId, cooldownMs);
        }
      }
    } finally {
      state.evaluating = false;
      state.inFlight = false;
    }
  }

  return {
    onTurnStarted(agentId, paseo) {
      if (disposed) return;
      const state = getState(agentId, paseo);
      state.tracked = true;
      state.running = true;
      state.generation += 1;
      clearStateTimer(state);
    },
    onVerified(agentId, paseo) {
      if (disposed) return;
      const state = getState(agentId, paseo);
      state.tracked = true;
      state.verified = true;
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
      if (!state.verified || !state.tracked) return;
      if (info.outcomeKind !== "completed") return;
      if (info.held) return;
      if (!isApplicable(options.getSettings())) return;
      if (state.attemptCount >= maxPerSession) return;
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
      states.delete(agentId);
    },
    settingsChanged() {
      if (disposed) return;
      if (isApplicable(options.getSettings())) return;
      for (const state of states.values()) clearStateTimer(state);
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
