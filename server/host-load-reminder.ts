import { randomUUID } from "node:crypto";
import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";
import type { PaseoApiLike } from "./target-host-client.ts";
import { describeError } from "./sanitize.ts";
import {
  HOST_LOAD_REMINDER_CHAR_BUDGET,
  buildLoadReminderText,
  capReminderText,
  type HostLoadService,
  type HostLoadSnapshot,
} from "./host-load.ts";
import {
  projectionSupportsEmptyWakeSuppression,
  readRequirementWakeProjection,
  type RequirementProjectionStatus,
} from "../shared/requirement-wake.ts";
import {
  createRequirementWakeLeaseCoordinator,
  type RequirementWakeLeaseCoordinator,
  type RequirementWakeLeasePatch,
} from "./requirement-wake-lease.ts";
import {
  DEFAULT_SINGLE_STEP_WAKE_LEASE_MS,
  WAKE_IDLE_BACKOFF_SCHEDULE_MS,
  WAKE_IDLE_MAX_CONSECUTIVE_SPINS,
  clearControllerWakeProgress,
  cloneElasticWakeState,
  createElasticWakeState,
  grantWakeLease,
  planElasticWake,
  recordIdleSpin,
  releaseWakeLease,
  type ElasticWakeState,
  type WakeControllerInput,
} from "./elastic-wake.ts";

/**
 * R124 — local elastic single-step wake orchestrator (replaces the R115 session-count reminder
 * trigger in place).
 *
 * The old "relative runningCount slack" eligibility is gone. A wake is sent only when ALL hold:
 *  1. saved settings are ready, enabled and register >= 2 target hosts;
 *  2. the elastic scheduler engine reports at least one real `admitted === true` target (never
 *     paused/cruise/full/backing_off/offline; `half_open` only through the single-probe gate);
 *  3. at least one managed controller is verified, tracked, settled/idle, not running, not paused,
 *     has no pending user message/permission and publishes a valid, fresh session-workbench R126
 *     projection with `hasDispatchableWork === true`, non-empty `emptyIds` and `emptyWakeEligible`;
 *  4. no other single-step wake lease is active.
 *
 * Exactly ONE controller is woken per step. Selection is deterministic round-robin (least recently
 * granted / never granted first) with an in-memory single-step lease (default 60s). If the woken
 * controller's reminder-started turn completes without adding its own child sessions, the lease is
 * released immediately and the next waiting controller is woken without waiting for the lease TTL;
 * repeated empty spins for the same fact back off on a bounded schedule and are eventually deduped
 * until the work fact changes or real progress occurs. Rotation/lease/backoff live only in this
 * plugin instance — there is no cross-host distributed lock and restart clears everything.
 *
 * session-workbench coordination: for every managed controller with a valid projection advertising
 * `suppress_empty_requirements`, this plugin writes/renews ONLY the exclusive top-level metadata
 * key `cross-host-orchestrator-requirement-wake-lease` (half-TTL cadence) and actively deletes it on
 * untrack/archive, settings-off or dispose, so SW immediately restores its pure standalone fallback.
 *
 * Controllers without session-workbench (or without a requirement list) fail closed: they are
 * never auto-woken, never polled, never assumed to have work. A single gentle onboarding notice is
 * available strictly on demand via `requestOnboarding(agentId)` and is deduped forever per instance.
 */

export const HOST_LOAD_REMINDER_MAX_CHARS = HOST_LOAD_REMINDER_CHAR_BUDGET;
export const DEFAULT_SINGLE_STEP_WAKE_LEASE_TTL_MS = DEFAULT_SINGLE_STEP_WAKE_LEASE_MS;
export const DEFAULT_HOST_LOAD_REMINDER_WITHDRAW_BACKOFF_MS = 1000;
export const WAKE_SEND_FAILURE_BACKOFF_MS: readonly number[] = Object.freeze([5_000, 15_000, 60_000, 300_000]);
export const ONBOARDING_NOTICE_TEXT =
  "[跨主机弹性调度] 未检测到 session-workbench 需求唤醒投影，本主控暂不会被自动唤醒，也不会反复催办。如希望接入跨主机精准单次唤醒：请启用或升级 session-workbench 并建立需求清单；登记完成后将自动按可推进需求与主机余量精准唤醒。此为一次性登记提示，不会重复发送。";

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
  detail?: string;
}

export type HostLoadReminderSendKind = "elastic_wake" | "half_open_probe" | "onboarding";

export interface HostLoadReminderSendMeta {
  maxChars: number;
  kind?: HostLoadReminderSendKind;
  targetServerIds?: string[];
  targetLabel?: string;
  workKey?: string;
}

export interface ControllerAgentSnapshotLike {
  status?: unknown;
  metadata?: unknown;
  nextTurnPending?: unknown;
  activeTurn?: unknown;
  pendingPermissions?: unknown;
  archivedAt?: unknown;
}

export interface ControllerReadResult {
  ok?: boolean;
  metadata?: unknown;
  agent?: ControllerAgentSnapshotLike | null;
}

export interface HostLoadReminderOptions {
  service: Pick<HostLoadService, "getSnapshot">;
  getSettings: () => CrossHostOrchestratorSettingsValues | null;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  /** Local single-step wake lease TTL (default 60000ms; 45s~60s is the intended range). */
  leaseTtlMs?: number;
  idleBackoffScheduleMs?: readonly number[];
  maxIdleSpins?: number;
  withdrawBackoffMs?: number;
  /** SW suppression lease TTL (default 180000ms, <= 300000ms) and instance id. */
  requirementLeaseTtlMs?: number;
  requirementLeaseInstanceId?: string;
  requirementLeaseRetryDelayMs?: number;
  /** Injectable metadata reader; default uses public `handle.refresh()` and only reads metadata. */
  readController?: (paseo: PaseoApiLike, agentId: string) => Promise<ControllerReadResult | null | undefined>;
  /** Injectable metadata writer; default patches only the exclusive lease top-level key. */
  writeLeaseMetadata?: (paseo: PaseoApiLike, agentId: string, patch: RequirementWakeLeasePatch) => Promise<void>;
  /** Injectable sender; default sends a non-interrupting queued message and withdraws on raced wakes. */
  sendReminder?: (
    paseo: PaseoApiLike,
    agentId: string,
    text: string,
    meta: HostLoadReminderSendMeta,
  ) => Promise<HostLoadReminderSendResult>;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}

export interface OnboardingResult {
  sent: boolean;
  reason: string;
}

export interface HostLoadReminder {
  onTurnStarted(agentId: string, paseo: PaseoApiLike): void;
  onVerified(agentId: string, paseo: PaseoApiLike): void;
  onTurnEnded(agentId: string, paseo: PaseoApiLike, info: { outcomeKind: string; held: boolean }): void;
  untrack(agentId: string): void;
  settingsChanged(): void;
  /** Explicit on-demand one-time registration notice for a controller without SW projection. */
  requestOnboarding(agentId: string): Promise<OnboardingResult>;
  getDiagnostics(): {
    lease: ElasticWakeState["lease"];
    grantSeq: number;
    idle: ElasticWakeState["idle"];
    controllers: Array<{ agentId: string; tracked: boolean; verified: boolean; running: boolean; settled: boolean; projectionStatus: RequirementProjectionStatus | "unknown"; onboardingSent: boolean }>;
  };
  dispose(): void;
}

interface TurnEndFact {
  outcomeKind: string;
  held: boolean;
  wasReminder: boolean;
}

interface ControllerState {
  agentId: string;
  paseo: PaseoApiLike;
  tracked: boolean;
  verified: boolean;
  running: boolean;
  settled: boolean;
  pendingEndedTurn: boolean;
  runtimeGeneration: number;
  metadata: unknown;
  lastReadOk: boolean | null;
  projectionStatus: RequirementProjectionStatus | "unknown";
  hasLiveSnapshot: boolean;
  liveStatus: string | null;
  liveNextTurnPending: boolean;
  liveActiveTurn: boolean;
  livePendingPermissions: number;
  liveArchived: boolean;
  turnJustEnded: TurnEndFact | null;
  reminderArmedForTurn: boolean;
  currentTurnWasReminder: boolean;
  signatureAtReminder: string | null;
  /** Baseline captured when this controller was last granted a wake (kept for slow turns past lease TTL). */
  lastWakeBaselineSignature: string | null;
  lastWakeFactKey: string | null;
  sendTurnTracker: { started: boolean; ended: boolean; completedNonHeld: boolean } | null;
  sendFailureCount: number;
  blockedUntil: number;
  degradedLogged: boolean;
}

function isApplicable(settings: CrossHostOrchestratorSettingsValues | null): settings is CrossHostOrchestratorSettingsValues {
  return settings !== null && settings.enabled === true && Array.isArray(settings.targetHosts) && settings.targetHosts.length >= 2;
}

export function createHostLoadReminder(options: HostLoadReminderOptions): HostLoadReminder {
  const now = options.now ?? (() => Date.now());
  const leaseTtlMs = typeof options.leaseTtlMs === "number" && Number.isFinite(options.leaseTtlMs) && options.leaseTtlMs > 0 ? options.leaseTtlMs : DEFAULT_SINGLE_STEP_WAKE_LEASE_TTL_MS;
  const idleSchedule = Array.isArray(options.idleBackoffScheduleMs) && options.idleBackoffScheduleMs.length > 0 ? options.idleBackoffScheduleMs : WAKE_IDLE_BACKOFF_SCHEDULE_MS;
  const maxIdleSpins = typeof options.maxIdleSpins === "number" && options.maxIdleSpins >= 1 ? Math.floor(options.maxIdleSpins) : WAKE_IDLE_MAX_CONSECUTIVE_SPINS;
  const withdrawBackoffMs = Math.max(0, options.withdrawBackoffMs ?? DEFAULT_HOST_LOAD_REMINDER_WITHDRAW_BACKOFF_MS);
  const defaultSetTimer = (callback: () => void, ms: number): TimerHandle => {
    const handle = setTimeout(callback, Math.max(0, ms));
    if (typeof handle === "object" && handle !== null && "unref" in handle && typeof (handle as { unref?: () => void }).unref === "function") {
      (handle as { unref: () => void }).unref();
    }
    return handle;
  };
  const defaultClearTimer = (handle: TimerHandle) => clearTimeout(handle as ReturnType<typeof setTimeout>);
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const logError = options.logError ?? ((line: string) => process.stderr.write(`${line}\n`));
  const log = options.log ?? (() => {});

  const states = new Map<string, ControllerState>();
  const onboardedAgents = new Set<string>();
  let wakeState: ElasticWakeState = createElasticWakeState();
  let disposed = false;
  let evaluatorRunning = false;
  let pendingReevaluate = false;
  let timer: TimerHandle | null = null;
  let timerDueAt = 0;
  let lastPaseo: PaseoApiLike | null = null;

  async function defaultReadController(paseo: PaseoApiLike, agentId: string): Promise<ControllerReadResult> {
    try {
      const handle = paseo?.agents?.ref?.(agentId);
      if (!handle || typeof handle.refresh !== "function") return { ok: false };
      const refreshed = await handle.refresh();
      const agent = refreshed?.agent;
      if (!agent || typeof agent !== "object") return { ok: false };
      return { ok: true, metadata: (agent as { metadata?: unknown }).metadata, agent: agent as ControllerAgentSnapshotLike };
    } catch {
      return { ok: false };
    }
  }

  async function defaultWriteLeaseMetadata(paseo: PaseoApiLike, agentId: string, patch: RequirementWakeLeasePatch): Promise<void> {
    const handle = paseo?.agents?.ref?.(agentId);
    if (!handle || typeof handle.setMetadata !== "function") throw new Error("agent setMetadata unavailable");
    await handle.setMetadata(patch as never);
  }

  const readController = options.readController ?? defaultReadController;
  const writeLeaseMetadata = options.writeLeaseMetadata ?? defaultWriteLeaseMetadata;

  const leaseCoordinator: RequirementWakeLeaseCoordinator = createRequirementWakeLeaseCoordinator({
    instanceId: options.requirementLeaseInstanceId,
    ttlMs: options.requirementLeaseTtlMs,
    now,
    writeMetadata: (agentId, patch) => {
      const paseo = states.get(agentId)?.paseo ?? lastPaseo;
      if (!paseo) return Promise.reject(new Error("no paseo handle for lease write"));
      return writeLeaseMetadata(paseo, agentId, patch);
    },
    log,
    logError,
    retryDelayMs: options.requirementLeaseRetryDelayMs,
  });

  function getState(agentId: string, paseo: PaseoApiLike): ControllerState {
    let state = states.get(agentId);
    if (!state) {
      state = {
        agentId,
        paseo,
        tracked: true,
        verified: false,
        running: false,
        settled: true,
        pendingEndedTurn: false,
        runtimeGeneration: 0,
        metadata: undefined,
        lastReadOk: null,
        projectionStatus: "unknown",
        hasLiveSnapshot: false,
        liveStatus: null,
        liveNextTurnPending: false,
        liveActiveTurn: false,
        livePendingPermissions: 0,
        liveArchived: false,
        turnJustEnded: null,
        reminderArmedForTurn: false,
        currentTurnWasReminder: false,
        signatureAtReminder: null,
        lastWakeBaselineSignature: null,
        lastWakeFactKey: null,
        sendTurnTracker: null,
        sendFailureCount: 0,
        blockedUntil: 0,
        degradedLogged: false,
      };
      states.set(agentId, state);
    } else {
      state.paseo = paseo;
    }
    return state;
  }

  function clearEvaluationTimer(): void {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
      timerDueAt = 0;
    }
  }

  function scheduleEvaluation(delayMs: number): void {
    if (disposed) return;
    const delay = Math.max(0, Number.isFinite(delayMs) ? delayMs : 0);
    const dueAt = now() + delay;
    if (timer !== null) {
      if (timerDueAt <= dueAt) return;
      clearTimer(timer);
      timer = null;
    }
    timerDueAt = dueAt;
    timer = setTimer(() => {
      const current = timer;
      if (current === null) return;
      timer = null;
      timerDueAt = 0;
      void evaluate();
    }, delay);
  }

  function armNext(at: number | null | undefined, current: number): void {
    if (typeof at !== "number" || !Number.isFinite(at)) return;
    scheduleEvaluation(Math.max(0, at - current));
  }

  function ownSignatureFor(snapshot: HostLoadSnapshot, agentId: string): string {
    const signatures = (snapshot as HostLoadSnapshot & { controllerSignatures?: Record<string, string> }).controllerSignatures;
    if (signatures && typeof signatures === "object" && !Array.isArray(signatures)) {
      const value = signatures[agentId];
      return typeof value === "string" ? value : "";
    }
    if (states.size === 1) return typeof snapshot.controllerRunningSignature === "string" ? snapshot.controllerRunningSignature : "";
    return "";
  }

  async function bindReminderTurn(state: ControllerState, tracker: ControllerState["sendTurnTracker"]): Promise<void> {
    if (tracker?.started && tracker.ended) {
      state.currentTurnWasReminder = false;
      state.reminderArmedForTurn = false;
      if (tracker.completedNonHeld) {
        state.turnJustEnded = { outcomeKind: "completed", held: false, wasReminder: true };
        pendingReevaluate = true;
      }
      return;
    }
    if (tracker?.started || state.running) {
      state.currentTurnWasReminder = true;
      state.reminderArmedForTurn = false;
    } else {
      state.reminderArmedForTurn = true;
    }
  }

  async function defaultSend(paseo: PaseoApiLike, agentId: string, text: string): Promise<HostLoadReminderSendResult> {
    const stateAtSend = states.get(agentId);
    const generationAtSend = stateAtSend?.runtimeGeneration ?? -1;
    let handle: ReturnType<PaseoApiLike["agents"]["ref"]>;
    try {
      handle = paseo.agents.ref(agentId);
    } catch (error) {
      return { outcome: "failed", detail: describeError(error) };
    }
    const bounded = capReminderText(text, HOST_LOAD_REMINDER_CHAR_BUDGET);
    const messageId = `cho-elastic-wake-${randomUUID()}`;
    try {
      await handle.send(bounded, { activeTurnBehavior: "queue", messageId });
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
      current.runtimeGeneration !== generationAtSend ||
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
        if (aliveAtReturn()) return { outcome: "already_dispatched" };
        return { outcome: "withdraw_failed", detail: `withdraw returned withdrawn=false reason=${reason} during lifecycle termination` };
      }
      const reasonText = reason.length > 0 ? ` reason=${reason}` : "";
      const detail = `withdraw returned withdrawn=${String(result?.withdrawn)}${reasonText}`;
      if (aliveAtReturn()) return { outcome: "withdraw_uncertain", detail };
      return { outcome: "withdraw_failed", detail };
    } catch (error) {
      const detail = describeError(error);
      if (aliveAtReturn()) return { outcome: "withdraw_uncertain", detail };
      return { outcome: "withdraw_failed", detail };
    }
  }

  async function refreshControllers(at: number): Promise<void> {
    for (const state of Array.from(states.values())) {
      if (!state.tracked || !state.verified) continue;
      let result: ControllerReadResult | null | undefined;
      try {
        result = await readController(state.paseo, state.agentId);
      } catch {
        result = { ok: false };
      }
      if (disposed || states.get(state.agentId) !== state) continue;
      if (!result || result.ok === false) {
        state.lastReadOk = false;
        state.projectionStatus = "unknown";
        continue;
      }
      state.lastReadOk = true;
      const agent = result.agent && typeof result.agent === "object" ? result.agent : null;
      let metadata: unknown;
      if (result.metadata !== undefined) metadata = result.metadata;
      else if (agent) metadata = agent.metadata;
      state.metadata = metadata;
      if (agent) {
        state.hasLiveSnapshot = true;
        state.liveStatus = typeof agent.status === "string" ? agent.status : null;
        state.liveNextTurnPending = agent.nextTurnPending === true;
        state.liveActiveTurn = agent.activeTurn !== undefined && agent.activeTurn !== null;
        state.livePendingPermissions = Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions.length : 0;
        state.liveArchived = typeof agent.archivedAt === "string" && agent.archivedAt.length > 0;
      } else {
        state.hasLiveSnapshot = false;
        state.liveStatus = null;
        state.liveNextTurnPending = false;
        state.liveActiveTurn = false;
        state.livePendingPermissions = 0;
        state.liveArchived = false;
      }
      const read = readRequirementWakeProjection(metadata, at);
      state.projectionStatus = read.status;
      if (read.status !== "valid") {
        if (!state.degradedLogged) {
          state.degradedLogged = true;
          log(`[elastic-wake] degraded agent=${state.agentId} reason=${read.status}`);
        }
      } else {
        state.degradedLogged = false;
      }
    }
  }

  function buildControllerInputs(at: number): WakeControllerInput[] {
    const inputs: WakeControllerInput[] = [];
    // The same one-click DND / 暂不接单 flag also makes local controllers non-wakeable: a paused
    // machine is neither a dispatch target nor a machine whose controllers we chase autonomously.
    const controllerPaused = options.getSettings()?.paused === true;
    for (const state of states.values()) {
      const hasLive = state.hasLiveSnapshot;
      const liveBusy = hasLive && (state.liveStatus === "running" || state.liveStatus === "initializing");
      const running = state.running || liveBusy;
      const liveSettled = !hasLive
        ? true
        : (state.liveStatus === "idle" || state.liveStatus === "closed")
          && state.liveNextTurnPending !== true
          && state.liveActiveTurn !== true
          && state.livePendingPermissions === 0;
      const pendingUserMessage = hasLive && (state.liveNextTurnPending === true || state.liveActiveTurn === true || state.livePendingPermissions > 0);
      const archived = hasLive && state.liveArchived === true;
      inputs.push({
        agentId: state.agentId,
        tracked: state.tracked,
        verified: state.verified,
        running,
        settled: state.settled && liveSettled && !running,
        paused: controllerPaused,
        hasPendingUserMessage: pendingUserMessage,
        archived,
        metadataUnavailable: state.lastReadOk !== true,
        metadata: state.metadata,
        ...(state.blockedUntil > at ? { blockedUntil: state.blockedUntil } : {}),
      });
    }
    return inputs;
  }

  async function evaluate(): Promise<void> {
    if (disposed) return;
    if (evaluatorRunning) {
      pendingReevaluate = true;
      return;
    }
    if (!isApplicable(options.getSettings())) return;
    const paseo = lastPaseo ?? Array.from(states.values())[0]?.paseo ?? null;
    if (!paseo) return;
    evaluatorRunning = true;
    let wakeGrantedThisRound = false;
    try {
      const startedAt = now();
      await refreshControllers(startedAt);
      if (disposed || !isApplicable(options.getSettings())) return;

      // session-workbench R126 yield lease: only valid projection + suppression capability is active.
      const leaseEntries: Array<{ agentId: string; status: "active" | "inactive" | "unknown" }> = [];
      const syncAt = now();
      for (const state of states.values()) {
        if (!state.tracked || !state.verified) {
          leaseEntries.push({ agentId: state.agentId, status: "inactive" });
          continue;
        }
        if (state.lastReadOk !== true) {
          leaseEntries.push({ agentId: state.agentId, status: "unknown" });
          continue;
        }
        const read = readRequirementWakeProjection(state.metadata, syncAt);
        leaseEntries.push({
          agentId: state.agentId,
          status: read.status === "valid" && projectionSupportsEmptyWakeSuppression(read.projection) ? "active" : "inactive",
        });
      }
      await leaseCoordinator.sync(leaseEntries);
      if (disposed || !isApplicable(options.getSettings())) return;

      let snapshot: HostLoadSnapshot;
      try {
        snapshot = await options.service.getSnapshot(paseo, { fresh: true });
      } catch {
        return;
      }
      if (disposed || !isApplicable(options.getSettings())) return;
      const at = now();

      // ---- local single-step lease settlement (turn completion / idle spin / expiry) ----
      let leaseProgressCompleted = false;
      const leaseBefore = wakeState.lease;
      if (leaseBefore) {
        const holder = states.get(leaseBefore.agentId);
        if (!holder || !holder.tracked) {
          wakeState = releaseWakeLease(wakeState);
          log(`[elastic-wake] early-release agent=${leaseBefore.agentId} reason=untracked`);
        }
      }
      // Process every pending turn-end fact once. A woken turn that started while holding the
      // lease but finished after the lease TTL expired still compares against its own captured
      // baseline and earns the bounded idle-spin backoff; stale facts from other controllers are
      // consumed harmlessly instead of lingering until they later acquire a lease.
      for (const state of states.values()) {
        const info = state.turnJustEnded;
        if (!info) continue;
        state.turnJustEnded = null;
        const holdsLease = wakeState.lease !== null && wakeState.lease.agentId === state.agentId;
        if (holdsLease && wakeState.lease) {
          const lease = wakeState.lease;
          if (info.outcomeKind !== "completed" || info.held) {
            wakeState = releaseWakeLease(wakeState);
            state.lastWakeBaselineSignature = null;
            state.lastWakeFactKey = null;
            log(`[elastic-wake] early-release agent=${state.agentId} reason=${info.outcomeKind}${info.held ? "-held" : ""}`);
          } else if (info.wasReminder) {
            const freshSignature = ownSignatureFor(snapshot, state.agentId);
            if (freshSignature === lease.baselineOwnSignature) {
              wakeState = recordIdleSpin(wakeState, { agentId: state.agentId, now: at, factKey: lease.factKey, scheduleMs: idleSchedule, maxConsecutive: maxIdleSpins });
              const count = wakeState.idle[state.agentId]?.count ?? 1;
              wakeState = releaseWakeLease(wakeState);
              state.lastWakeBaselineSignature = null;
              state.lastWakeFactKey = null;
              log(`[elastic-wake] idle-spin agent=${state.agentId} count=${count} -> early-release`);
            } else {
              wakeState = clearControllerWakeProgress(wakeState, state.agentId);
              leaseProgressCompleted = true;
              state.lastWakeBaselineSignature = null;
              state.lastWakeFactKey = null;
              log(`[elastic-wake] progress agent=${state.agentId} own-signature-changed -> early-release`);
            }
          } else {
            wakeState = clearControllerWakeProgress(wakeState, state.agentId);
            wakeState = releaseWakeLease(wakeState);
            state.lastWakeBaselineSignature = null;
            state.lastWakeFactKey = null;
            log(`[elastic-wake] early-release agent=${state.agentId} reason=real-turn`);
          }
        } else if (info.wasReminder && info.outcomeKind === "completed" && !info.held) {
          if (state.lastWakeBaselineSignature !== null) {
            const freshSignature = ownSignatureFor(snapshot, state.agentId);
            if (freshSignature === state.lastWakeBaselineSignature) {
              wakeState = recordIdleSpin(wakeState, { agentId: state.agentId, now: at, factKey: state.lastWakeFactKey ?? "", scheduleMs: idleSchedule, maxConsecutive: maxIdleSpins });
              log(`[elastic-wake] idle-spin agent=${state.agentId} reason=late-completion count=${wakeState.idle[state.agentId]?.count ?? 1}`);
            } else {
              wakeState = clearControllerWakeProgress(wakeState, state.agentId);
            }
          }
          state.lastWakeBaselineSignature = null;
          state.lastWakeFactKey = null;
        } else if (!info.wasReminder && info.outcomeKind === "completed" && !info.held) {
          state.lastWakeBaselineSignature = null;
          state.lastWakeFactKey = null;
        }
      }
      if (wakeState.lease && at >= wakeState.lease.expiresAt) {
        const expired = wakeState.lease;
        const holder = states.get(expired.agentId);
        if (holder && holder.tracked && !holder.running && holder.settled && ownSignatureFor(snapshot, expired.agentId) === expired.baselineOwnSignature) {
          wakeState = recordIdleSpin(wakeState, { agentId: expired.agentId, now: at, factKey: expired.factKey, scheduleMs: idleSchedule, maxConsecutive: maxIdleSpins });
          log(`[elastic-wake] idle-spin agent=${expired.agentId} reason=lease-expired count=${wakeState.idle[expired.agentId]?.count ?? 1}`);
        }
        if (holder && (!holder.running || holder.settled)) {
          holder.lastWakeBaselineSignature = null;
          holder.lastWakeFactKey = null;
        }
        wakeState = releaseWakeLease(wakeState);
        log(`[elastic-wake] early-release agent=${expired.agentId} reason=lease-expired`);
      }

      // ---- build pure planner input ----
      const controllers = buildControllerInputs(at);
      const rotation = Array.from(states.keys());
      if (leaseProgressCompleted && wakeState.lease) {
        const holderId = wakeState.lease.agentId;
        const dry = planElasticWake({
          now: at,
          snapshot,
          controllers,
          rotation,
          state: { ...cloneElasticWakeState(wakeState), lease: null },
          leaseTtlMs,
        });
        if (dry.action === "wake" && dry.candidate && dry.candidate.agentId !== holderId) {
          wakeState = releaseWakeLease(wakeState);
          log(`[elastic-wake] early-release agent=${holderId} reason=next-waiting-and-capacity`);
        } else if (dry.targets.admitted.length === 0) {
          wakeState = releaseWakeLease(wakeState);
          log(`[elastic-wake] early-release agent=${holderId} reason=no-admitted-capacity`);
        }
      }
      const plan = planElasticWake({ now: at, snapshot, controllers, rotation, state: wakeState, leaseTtlMs });
      wakeState = plan.state;

      if (plan.action === "wake" && plan.candidate && !disposed && isApplicable(options.getSettings())) {
        const candidate = plan.candidate;
        const targetState = states.get(candidate.agentId);
        if (targetState && targetState.tracked && targetState.verified && !targetState.running) {
          const text = capReminderText(buildLoadReminderText(snapshot), HOST_LOAD_REMINDER_CHAR_BUDGET);
          const baselineSignature = ownSignatureFor(snapshot, candidate.agentId);
          const meta: HostLoadReminderSendMeta = {
            maxChars: HOST_LOAD_REMINDER_CHAR_BUDGET,
            kind: candidate.kind === "half_open_probe" ? "half_open_probe" : "elastic_wake",
            targetServerIds: [...candidate.targetServerIds],
            targetLabel: candidate.target.label,
            workKey: candidate.workKey,
          };
          targetState.sendTurnTracker = { started: false, ended: false, completedNonHeld: false };
          const send = options.sendReminder ?? defaultSend;
          let result: HostLoadReminderSendResult;
          try {
            const raw = await send(targetState.paseo, candidate.agentId, text, meta);
            result = raw && typeof raw === "object" && typeof raw.outcome === "string" ? raw : { outcome: "failed", detail: "send returned no structured outcome" };
          } catch (error) {
            result = { outcome: "failed", detail: describeError(error) };
          }
          const tracker = targetState.sendTurnTracker;
          targetState.sendTurnTracker = null;
          const active = !disposed && states.get(candidate.agentId) === targetState && targetState.tracked && isApplicable(options.getSettings());
          const failedOutcome = result.outcome === "failed" || result.outcome === "withdraw_failed" || result.outcome === "withdraw_uncertain";
          if (failedOutcome) {
            const label = result.outcome === "failed" ? "send failed" : "withdraw failed";
            logError(`[host-load-reminder] ${label} agent=${candidate.agentId}: ${describeError(result.detail ?? result.outcome)}`);
          }
          if (active) {
            if (result.outcome === "sent" || result.outcome === "already_dispatched") {
              const sentAt = now();
              wakeGrantedThisRound = true;
              targetState.sendFailureCount = 0;
              targetState.blockedUntil = 0;
              wakeState = grantWakeLease(wakeState, {
                agentId: candidate.agentId,
                now: sentAt,
                ttlMs: leaseTtlMs,
                kind: candidate.kind,
                targetServerId: candidate.target.serverId,
                baselineOwnSignature: baselineSignature,
                factKey: candidate.workKey,
                probeCycleKey: candidate.probeCycleKey,
              });
              targetState.signatureAtReminder = baselineSignature;
              targetState.lastWakeBaselineSignature = baselineSignature;
              targetState.lastWakeFactKey = candidate.workKey;
              await bindReminderTurn(targetState, tracker);
              log(
                `[elastic-wake] sent agent=${candidate.agentId} kind=${candidate.kind} target=${candidate.target.serverId} chars=${text.length}` +
                `${result.outcome === "already_dispatched" ? " via=already_dispatched" : ""} leaseUntil=${wakeState.lease?.expiresAt ?? sentAt + leaseTtlMs} seq=${wakeState.lease?.grantSeq ?? wakeState.grantSeq}`,
              );
            } else if (result.outcome === "withdraw_uncertain") {
              // The host may already have consumed the queued reminder: conservatively hold the
              // single-step lease (no duplicate wake) and bind the raced turn for idle-spin logic.
              const sentAt = now();
              wakeGrantedThisRound = true;
              wakeState = grantWakeLease(wakeState, {
                agentId: candidate.agentId,
                now: sentAt,
                ttlMs: leaseTtlMs,
                kind: candidate.kind,
                targetServerId: candidate.target.serverId,
                baselineOwnSignature: baselineSignature,
                factKey: candidate.workKey,
                probeCycleKey: candidate.probeCycleKey,
              });
              targetState.signatureAtReminder = baselineSignature;
              targetState.lastWakeBaselineSignature = baselineSignature;
              targetState.lastWakeFactKey = candidate.workKey;
              await bindReminderTurn(targetState, tracker);
            } else if (result.outcome === "withdrawn") {
              log(`[elastic-wake] withdrawn agent=${candidate.agentId} chars=${text.length}`);
              if (tracker?.started && tracker.ended && tracker.completedNonHeld) {
                wakeState = clearControllerWakeProgress(wakeState, candidate.agentId);
              }
              if (withdrawBackoffMs > 0 && !disposed && isApplicable(options.getSettings())) scheduleEvaluation(withdrawBackoffMs);
            } else {
              targetState.sendFailureCount += 1;
              const schedule = WAKE_SEND_FAILURE_BACKOFF_MS;
              const backoff = schedule[Math.min(targetState.sendFailureCount - 1, schedule.length - 1)];
              targetState.blockedUntil = now() + backoff;
            }
          }
        }
      }

      // ---- arm the single local timer for the earliest future need ----
      let nextAt: number | null = wakeGrantedThisRound && wakeState.lease ? wakeState.lease.expiresAt : plan.nextWakeAt;
      const consider = (value: number | null | undefined) => {
        if (typeof value !== "number" || !Number.isFinite(value)) return;
        if (nextAt === null || value < nextAt) nextAt = value;
      };
      if (wakeState.lease) consider(wakeState.lease.expiresAt);
      consider(leaseCoordinator.nextDueAt());
      for (const state of states.values()) if (state.blockedUntil > at) consider(state.blockedUntil);
      armNext(nextAt, now());
    } finally {
      evaluatorRunning = false;
      if (pendingReevaluate) {
        pendingReevaluate = false;
        if (!disposed && isApplicable(options.getSettings())) scheduleEvaluation(0);
      }
    }
  }

  return {
    onTurnStarted(agentId, paseo) {
      if (disposed) return;
      lastPaseo = paseo;
      const state = getState(agentId, paseo);
      state.tracked = true;
      if (!state.running) {
        state.running = true;
        state.settled = false;
        state.runtimeGeneration += 1;
        state.pendingEndedTurn = false;
        state.turnJustEnded = null;
        if (state.sendTurnTracker !== null) {
          state.sendTurnTracker.started = true;
          state.sendTurnTracker.ended = false;
          state.sendTurnTracker.completedNonHeld = false;
        }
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
      lastPaseo = paseo;
      const state = getState(agentId, paseo);
      state.tracked = true;
      state.verified = true;
      if (state.pendingEndedTurn && !state.running) {
        state.pendingEndedTurn = false;
      }
      if (isApplicable(options.getSettings())) scheduleEvaluation(0);
    },
    onTurnEnded(agentId, paseo, info) {
      if (disposed) return;
      lastPaseo = paseo;
      const state = states.get(agentId);
      if (!state) return;
      state.paseo = paseo;
      const wasRunning = state.running;
      state.running = false;
      state.runtimeGeneration += 1;
      const normalCompleted = info.outcomeKind === "completed" && info.held !== true;
      state.settled = normalCompleted;
      if (state.sendTurnTracker !== null) {
        if (wasRunning) {
          state.sendTurnTracker.ended = true;
          state.sendTurnTracker.completedNonHeld = normalCompleted;
        }
        return;
      }
      if (!wasRunning) return;
      const wasReminderTurn = state.currentTurnWasReminder;
      state.currentTurnWasReminder = false;
      if (!state.tracked) return;
      if (normalCompleted) {
        if (!wasReminderTurn) wakeState = clearControllerWakeProgress(wakeState, agentId);
        state.turnJustEnded = { outcomeKind: "completed", held: false, wasReminder: wasReminderTurn };
        if (!state.verified) {
          state.pendingEndedTurn = true;
          state.turnJustEnded = null;
          return;
        }
        if (isApplicable(options.getSettings())) scheduleEvaluation(0);
        return;
      }
      // Canceled / failed / held never count as normal idle-spin progress, but a lease holder
      // must release the single-step lease promptly so waiting controllers are not blocked.
      if (wakeState.lease?.agentId === agentId || wasReminderTurn) {
        state.turnJustEnded = { outcomeKind: info.outcomeKind, held: info.held === true, wasReminder: wasReminderTurn };
        if (isApplicable(options.getSettings())) scheduleEvaluation(0);
      }
    },
    untrack(agentId) {
      const state = states.get(agentId);
      if (state) {
        state.tracked = false;
        state.verified = false;
        state.running = false;
        state.runtimeGeneration += 1;
        state.turnJustEnded = null;
        state.pendingEndedTurn = false;
        lastPaseo = state.paseo ?? lastPaseo;
        if (wakeState.lease?.agentId === agentId) {
          wakeState = releaseWakeLease(wakeState);
          log(`[elastic-wake] early-release agent=${agentId} reason=untracked`);
        }
        states.delete(agentId);
      }
      void leaseCoordinator.release(agentId).catch(() => {});
    },
    settingsChanged() {
      if (disposed) return;
      if (!isApplicable(options.getSettings())) {
        clearEvaluationTimer();
        wakeState = createElasticWakeState();
        for (const state of states.values()) {
          state.runtimeGeneration += 1;
          state.turnJustEnded = null;
          state.reminderArmedForTurn = false;
          state.currentTurnWasReminder = false;
          state.blockedUntil = 0;
          state.sendFailureCount = 0;
        }
        void leaseCoordinator.releaseAll().catch(() => {});
        return;
      }
      scheduleEvaluation(0);
    },
    async requestOnboarding(agentId) {
      const state = states.get(agentId);
      if (!state || !state.tracked) return { sent: false, reason: "not_tracked" };
      if (!state.verified) return { sent: false, reason: "not_verified" };
      if (state.running) return { sent: false, reason: "running" };
      if (onboardedAgents.has(agentId)) return { sent: false, reason: "already_sent" };
      if (!isApplicable(options.getSettings())) return { sent: false, reason: "not_applicable" };
      try {
        const read = await readController(state.paseo, agentId);
        if (read && read.ok !== false) {
          const metadata = read.metadata !== undefined ? read.metadata : read.agent?.metadata;
          const projection = readRequirementWakeProjection(metadata, now());
          if (projection.status === "valid") return { sent: false, reason: "projection_available" };
        }
      } catch {
        // On-demand onboarding can still explain the missing projection.
      }
      if (disposed) return { sent: false, reason: "disposed" };
      const text = capReminderText(ONBOARDING_NOTICE_TEXT, HOST_LOAD_REMINDER_CHAR_BUDGET);
      const send = options.sendReminder ?? defaultSend;
      let result: HostLoadReminderSendResult;
      try {
        const raw = await send(state.paseo, agentId, text, { maxChars: HOST_LOAD_REMINDER_CHAR_BUDGET, kind: "onboarding" });
        result = raw && typeof raw === "object" && typeof raw.outcome === "string" ? raw : { outcome: "failed", detail: "send returned no structured outcome" };
      } catch (error) {
        result = { outcome: "failed", detail: describeError(error) };
      }
      if (result.outcome === "sent" || result.outcome === "already_dispatched") {
        onboardedAgents.add(agentId);
        log(`[elastic-wake] onboarding-notice agent=${agentId} chars=${text.length}`);
        return { sent: true, reason: result.outcome };
      }
      if (result.outcome !== "withdrawn") {
        logError(`[host-load-reminder] onboarding send failed agent=${agentId}: ${describeError(result.detail ?? result.outcome)}`);
      }
      return { sent: false, reason: result.outcome };
    },
    getDiagnostics() {
      return {
        lease: wakeState.lease ? { ...wakeState.lease } : null,
        grantSeq: wakeState.grantSeq,
        idle: Object.fromEntries(Object.entries(wakeState.idle).map(([id, record]) => [id, { ...record }])),
        controllers: Array.from(states.values()).map((state) => ({
          agentId: state.agentId,
          tracked: state.tracked,
          verified: state.verified,
          running: state.running,
          settled: state.settled,
          projectionStatus: state.projectionStatus,
          onboardingSent: onboardedAgents.has(state.agentId),
        })),
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearEvaluationTimer();
      pendingReevaluate = false;
      for (const state of states.values()) {
        state.tracked = false;
        state.running = false;
        state.runtimeGeneration += 1;
        state.turnJustEnded = null;
      }
      wakeState = createElasticWakeState();
      // Coordinator cleanup uses lastPaseo as fallback after states are cleared.
      states.clear();
      leaseCoordinator.dispose();
    },
  };
}
