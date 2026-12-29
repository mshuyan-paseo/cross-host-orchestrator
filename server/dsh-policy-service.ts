import { hostname } from "node:os";
import { join } from "node:path";
import type { AgentToolContext, PluginLifecycleRegistration } from "@getpaseo/plugin/server";
import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";
import {
  AG_REASON_LABEL,
  DSH_CLEAR_BREAKER_RPC_NAME,
  DSH_FACTS_PLUGIN_ID,
  DSH_FACTS_RPC_NAME,
  DSH_POLICY_BACKGROUND_REFRESH_MS,
  DSH_POLICY_FACTS_TIMEOUT_MS,
  DSH_POLICY_MANUAL_PROBE_THROTTLE_MS,
  DSH_POLICY_PROBE_RPC_TIMEOUT_MS,
  DSH_POLICY_PROBE_TIMEOUT_MS,
  DSH_POLICY_REMINDER_DELAY_MS,
  DSH_POLICY_SYNC_RPC_NAME,
  DSH_POLICY_SYNC_TIMEOUT_MS,
  DSH_POLICY_VERSION,
  DSH_PROBE_RPC_NAME,
  PARENT_AGENT_LABEL,
  REQUIREMENT_LABEL,
  applyProbeInconclusive,
  applyProbeQuotaRetired,
  canonicalSupplierId,
  clonePolicyDocument,
  createAvailableSupplierRecord,
  dshPolicyActionInputSchema,
  dshPolicyDocumentSchema,
  dshPolicySyncOutputSchema,
  dshSupplierFailureFactsSchema,
  dshSupplierHealthProbeResultSchema,
  effectiveSupplierState,
  formatRemainingSeconds,
  hasDispatchLabel,
  isAntigravityProvider,
  isCooldownRestricted,
  isDegradedAntigravitySession,
  markSupplierAvailable,
  parseDshManagedProvider,
  reduceSupplierFactsObservation,
  shouldAcceptMirror,
  type DshPolicyActionInput,
  type DshPolicyDocument,
  type DshPolicyRecoverySummary,
  type DshPolicyState,
  type DshPolicySupplierRecord,
  type DshPolicySupplierView,
  type DshPolicySyncOutput,
  type DshPolicyView,
  type DshSupplierFailureFact,
  type DshSupplierHealthProbeResult,
} from "../shared/dsh-policy.ts";
import type { HostFactsReader } from "./host-facts-client.ts";
import {
  DSH_POLICY_AUTHORITY_FILE,
  DSH_POLICY_MIRROR_FILE,
  atomicWriteJson,
  readJsonFile,
  resolveDshPolicyDataDir,
} from "./dsh-policy-store.ts";
export { DSH_POLICY_AUTHORITY_FILE, DSH_POLICY_MIRROR_FILE, resolveDshPolicyDataDir } from "./dsh-policy-store.ts";

/**
 * R200 stage 2 — cross-host DSH supplier policy control plane (controller) and read-only mirror
 * (workers). Data-plane facts/health come exclusively from dsh-orchestrator v0.9.18 RPCs over
 * the existing host-facts-client transport; this module never reads credentials and never
 * classifies raw upstream errors.
 */

export type PaseoApi = AgentToolContext["paseo"];

export interface DegradedAgSession {
  agentId: string;
  serverId: string;
  ownerAgentId: string | null;
  requirement: string | null;
}

export interface DegradedAgInventory {
  ok: boolean;
  scannedAt: number;
  sessions: DegradedAgSession[];
  failedHosts: string[];
  truncatedHosts: string[];
  /** R2-02: expected/registered hosts that could not be attempted because the directory says offline or they are absent. */
  offlineHosts: string[];
}

export interface DshPolicyWakeSink {
  sendQueuedNotice(agentId: string, text: string, paseo?: PaseoApi): Promise<boolean>;
}

export interface DshPolicyServiceOptions {
  /** Ready saved settings only; null while loading/invalid. */
  getSettings: () => CrossHostOrchestratorSettingsValues | null;
  /** This installation's orchestration role. Defaults to controller (tests). */
  getRole?: () => string | null | undefined;
  hostFactsReader: Pick<HostFactsReader, "invoke">;
  /** Notification-delivery queue bridge (activeTurnBehavior:"queue"). */
  delivery?: DshPolicyWakeSink;
  addHook?: PluginLifecycleRegistration["addHook"];
  now?: () => number;
  dataDir?: string;
  authorityServerId?: string;
  autoStart?: boolean;
  log?: (line: string) => void;
  /** Deterministic test seams; production uses the real Paseo facts. */
  scanAgents?: (paseo: PaseoApi) => Promise<DegradedAgInventory>;
  /** M9 follow-up deterministic seam: rescan only the listed hosts for one recovery batch. */
  scanAgHosts?: (paseo: PaseoApi, hostIds: readonly string[]) => Promise<DegradedAgInventory>;
  clearBreakers?: (paseo: PaseoApi) => Promise<void>;
  backgroundRefreshMs?: number;
  probeIntervalMs?: number;
  reminderDelayMs?: number;
  /** R2-S2 capability cache TTL, default 5 minutes. */
  breakerCapabilityTtlMs?: number;
  manualProbeThrottleMs?: number;
  /** R202: long cooldown for never-reported hosts explicitly missing dsh-orchestrator (default 10 minutes). */
  pluginAbsentBackoffMs?: number;
  /**
   * r217 (D-A3/S-A1): single long-lived service-identity API source. Production wires the resolver
   * built from `server.paseo` (0.23.0+) with its lazy legacy fallback (0.22.4). Every background
   * tick/refresh/recovery/reminder/action uses only this handle, never an RPC caller scope.
   */
  paseoSource?: ServicePaseoSource;
}

export interface DshFactsRefreshOptions {
  /** Explicit user on-demand refresh: ignore the long absent-plugin cooldown for one pass. */
  manual?: boolean;
}

export interface DshPolicyService {
  /**
   * r217: legacy/seed capture only. Routes through the single service-identity source: on 0.23.0+
   * it can never replace `server.paseo`; RPC handlers no longer call it. Kept for direct
   * embedders/tests that construct the service without a host-bound source.
   */
  attachPaseo(paseo: PaseoApi | null | undefined): void;
  /** 15s fallback + list_host_load hot path: pull DSH facts from every online host now. */
  refreshFacts(paseo?: PaseoApi | null, options?: DshFactsRefreshOptions): Promise<void>;
  /** R202: settings changed — clear absent-plugin cooldowns and make the next background tick probe. */
  resetFactsProbeBackoff(): void;
  refreshAgInventory(paseo?: PaseoApi | null): Promise<DegradedAgInventory | null>;
  refreshHotPath(paseo?: PaseoApi | null): Promise<void>;
  tick(paseo?: PaseoApi | null): Promise<void>;
  getView(): DshPolicyView;
  applySyncedPolicy(input: unknown): DshPolicySyncOutput;
  handleAction(input: DshPolicyActionInput, paseo?: PaseoApi | null): Promise<DshPolicyView>;
  /** Gate for dispatched dsh-managed creations (shared by create.before and the open hook). */
  getCreateBlockedMessage(provider: unknown, labels: Readonly<Record<string, unknown>> | null | undefined, now?: number): string | null;
  /** R200 A4: local corrector reports a successful auto-correction (increments the view counter). */
  recordAgTierCorrection(agentId: string, at?: number): void;
  /** R200 A4: local corrector opened the per-session loop breaker; view marks the agent until `until`. */
  recordAgTierHalt(agentId: string, haltedAt: number, until: number): void;
  dispose(): void;
}

export interface SupplierFactsCacheEntry {
  supplierId: string;
  lastSuccessAt: number | null;
  activeFailure: DshSupplierFailureFact | null;
  hostKeys: Set<string>;
}

export interface HostFactsStatus {
  serverId: string;
  label: string;
  status: "ok" | "unavailable";
  lastOkAt: number | null;
  everReported: boolean;
}

/** R2-03: each notified session owns its own 90s reminder clock and at-most-once send latch. */
export interface ReminderBatchSession extends DegradedAgSession {
  /** Timestamp when this session first SUCCESSFULLY received [DSH 恢复可用]. */
  notifiedAt: number;
  /** True once its single [DSH 恢复提醒] was sent, skipped as finished, or expired. */
  reminderSent: boolean;
}

export interface ReminderBatch {
  id: number;
  recoveredAt: number;
  supplierId: string;
  sessions: ReminderBatchSession[];
  /** True only when the batch is closed: no pending recovery task and no unresolved session reminder. */
  reminded: boolean;
}

/** M9 follow-up: bounded in-memory recovery catch-up task (never restored across controller restarts). */
export interface PendingRecoveryTask {
  id: number;
  batchId: number;
  supplierId: string;
  source: "probe" | "manual" | "natural";
  pendingHosts: string[];
  createdAt: number;
  deadline: number;
  lastAttemptAt: number | null;
}

export interface PollTarget {
  serverId: string;
  label: string;
  online: boolean;
}

export interface AuthorityTuple {
  authorityServerId: string;
  authorityEpoch: number;
  revision: number;
}

export interface WorkerSyncState {
  acked: AuthorityTuple | null;
  attempts: number;
  nextAttemptAt: number;
  lastAttemptAt: number;
}

import { installAgScan } from "./dsh-policy-ag-scan.ts";
import { sanitizeLabel } from "./dsh-policy-ag-scan.ts";
import { installMirror } from "./dsh-policy-mirror.ts";
import { BREAKER_CAPABILITY_TTL_MS, installBreaker } from "./dsh-policy-breaker.ts";
import { installProbe } from "./dsh-policy-probe.ts";
import { installFacts } from "./dsh-policy-facts.ts";
import { installRecovery } from "./dsh-policy-recovery.ts";
import { installView } from "./dsh-policy-view.ts";
import type { DshPolicyRuntime } from "./dsh-policy-runtime.ts";
import { createServicePaseoSource, type ServicePaseoSource } from "./service-paseo.ts";

const RECOVERY_MAX_FACTS_AGE_LOG_MS = 60_000;

/** R200 stage 2 service assembly only. All behavior lives in the extracted policy modules (pure move). */
export function createDshPolicyService(options: DshPolicyServiceOptions): DshPolicyService {
  const nowFn = options.now ?? (() => Date.now());
  const autoStart = options.autoStart !== false;
  // r217 D-A3: the only long-lived API authority for background policy work.
  const paseoSource = options.paseoSource ?? createServicePaseoSource(null);
  const backgroundRefreshMs = options.backgroundRefreshMs ?? DSH_POLICY_BACKGROUND_REFRESH_MS;
  const reminderDelayMs = options.reminderDelayMs ?? DSH_POLICY_REMINDER_DELAY_MS;
  const manualProbeThrottleMs = options.manualProbeThrottleMs ?? DSH_POLICY_MANUAL_PROBE_THROTTLE_MS;
  const log = options.log ?? (() => {});
  const dataDir = options.dataDir ?? resolveDshPolicyDataDir();
  const authorityFile = join(dataDir, DSH_POLICY_AUTHORITY_FILE);
  const mirrorFile = join(dataDir, DSH_POLICY_MIRROR_FILE);
  const defaultAuthorityId = sanitizeLabel(options.authorityServerId ?? hostname(), "cho-authority").slice(0, 200) || "cho-authority";
  const loadAuthority = (): DshPolicyDocument => {
    const parsed = dshPolicyDocumentSchema.safeParse(readJsonFile(authorityFile));
    if (parsed.success) return parsed.data;
    const now = nowFn();
    return { version: DSH_POLICY_VERSION, authorityServerId: defaultAuthorityId, authorityEpoch: Math.max(1, Math.trunc(now)), revision: 0, updatedAt: now, suppliers: {} };
  };
  const loadMirror = (): DshPolicyDocument | null => {
    const parsed = dshPolicyDocumentSchema.safeParse(readJsonFile(mirrorFile));
    return parsed.success ? parsed.data : null;
  };
  const isAuthority = (): boolean => (options.getRole?.() ?? "controller") === "controller";
  // Module installers attach the shared methods below before any runtime use; until then the
  // object intentionally holds only data + base closures. This single assertion records that contract.
  const rt = {
    options, nowFn, log, isAuthority, servicePaseo: () => paseoSource.get(), disposed: false, timer: null as ReturnType<typeof setInterval> | null,
    authority: loadAuthority(), mirror: loadMirror(), probing: new Set<string>(), lastManualProbeAt: new Map<string, number>(),
    probeHostCursor: new Map<string, number>(), transitionGen: new Map<string, number>(), factsCache: new Map<string, SupplierFactsCacheEntry>(),
    lastLogAt: new Map<string, number>(), hostStatuses: new Map<string, HostFactsStatus>(), everReportedSupplierHosts: new Map<string, Set<string>>(), breakerCapabilities: new Map(), lastTargetOnline: new Map(), manualClearHosts: new Map(), agTierCorrectionCount: 0, agTierCorrectionLastAt: null as number | null, agTierHaltedAgents: new Map<string, { haltedAt: number; until: number }>(), lastRefreshedAt: null as number | null,
    lastAgInventory: null as DegradedAgInventory | null, reminderBatches: [] as ReminderBatch[], reminderSequence: 1, pendingRecoveryTasks: [] as PendingRecoveryTask[], pendingRecoverySequence: 1, lastRecovery: null as DshPolicyRecoverySummary | null,
    workerSyncStates: new Map(), lastWorkerDirectorySignature: "", factsInFlight: null as Promise<void> | null, tickInFlight: null as Promise<void> | null,
    probeInFlight: false, reminderDelayMs, breakerCapabilityTtlMs: options.breakerCapabilityTtlMs ?? BREAKER_CAPABILITY_TTL_MS, lastFactsAttemptAt: 0,
  } as DshPolicyRuntime;
  rt.logThrottled = (key: string, line: string): void => {
    const now = nowFn();
    const previous = rt.lastLogAt.get(key);
    if (previous !== undefined && now - previous < RECOVERY_MAX_FACTS_AGE_LOG_MS) return;
    rt.lastLogAt.set(key, now);
    try { log(line); } catch { /* logging must never break policy */ }
  };
  rt.bumpTransition = (key: string): number => { const next = (rt.transitionGen.get(key) ?? 0) + 1; rt.transitionGen.set(key, next); return next; };
  rt.sessionKey = (session: Pick<DegradedAgSession, "serverId" | "agentId">): string => `${session.serverId}\u0000${session.agentId}`;
  rt.persistAuthorityDocument = (candidate: DshPolicyDocument): boolean => {
    try { atomicWriteJson(authorityFile, candidate); return true; } catch { rt.logThrottled("persist-authority", "[dsh-policy] authority persistence failed; state and revision unchanged"); return false; }
  };
  rt.commitAuthority = (candidate: DshPolicyDocument): boolean => { if (!rt.persistAuthorityDocument(candidate)) return false; rt.authority = candidate; return true; };
  rt.persistMirrorDocument = (candidate: DshPolicyDocument): boolean => {
    try { atomicWriteJson(mirrorFile, candidate); return true; } catch { rt.logThrottled("persist-mirror", "[dsh-policy] mirror persistence failed; previous mirror remains active"); return false; }
  };
  installAgScan(rt); installFacts(rt); installMirror(rt); installBreaker(rt); installProbe(rt); installRecovery(rt); installView(rt);

  const tick = async (apiArg?: PaseoApi | null): Promise<void> => {
    if (rt.disposed) return;
    const api = apiArg ?? rt.servicePaseo();
    if (!api || !isAuthority()) return;
    if (rt.tickInFlight) return rt.tickInFlight;
    const run = (async () => {
      try {
        const start = nowFn();
        if (start - rt.lastFactsAttemptAt >= backgroundRefreshMs) { rt.lastFactsAttemptAt = start; await Promise.allSettled([rt.refreshFacts(api)]); }
        const resolved = await rt.resolvePollTargets(api);
        if (resolved) {
          const signature = resolved.targets.filter((target: PollTarget) => target.online && target.serverId !== resolved.selfId).map((target: PollTarget) => `${target.serverId}:${target.label}`).sort().join("|");
          const directoryChanged = signature !== rt.lastWorkerDirectorySignature;
          rt.lastWorkerDirectorySignature = signature;
          if (directoryChanged) rt.breakerCapabilities.clear();
          // R2-S2: even with identical id/label/directory signature, an offline→online transition
          // (or going offline) invalidates cached capability knowledge for that host.
          for (const target of resolved.targets) {
            const previous = rt.lastTargetOnline.get(target.serverId);
            if (previous !== undefined && previous !== target.online) rt.breakerCapabilities.delete(target.serverId);
            rt.lastTargetOnline.set(target.serverId, target.online);
          }
          await rt.reconcileAuthority(api, nowFn(), directoryChanged, resolved);
          // R3-S1: reuse this existing reconcile tick for bounded background retries of failed
          // targeted breaker clears; no independent timer is created.
          await rt.retryManualBreakerClears(api, nowFn(), resolved.targets);
        }
        await rt.renewProbeLeases(api, nowFn());
        const afterFacts = nowFn();
        await rt.processDueCooldowns(api, afterFacts);
        await rt.processDueReminders(api, nowFn());
      } catch { rt.logThrottled("tick", "[dsh-policy] background tick degraded; retrying next interval"); } finally { rt.tickInFlight = null; }
    })();
    rt.tickInFlight = run;
    return run;
  };
  const getViewSafe = (): DshPolicyView => (isAuthority() ? rt.buildAuthorityView(nowFn()) : rt.buildWorkerView(nowFn()));
  const getCreateBlockedMessage = (provider: unknown, labels: Readonly<Record<string, unknown>> | null | undefined, at?: number): string | null => {
    try {
      // S10: resolve the clock inside the guarded region too — even a throwing time source must not
      // turn the advisory dispatch gate into a hard failure for manual/top-level sessions.
      const nowAt = at ?? nowFn();
      const parsed = parseDshManagedProvider(provider);
      if (!parsed) return null;
      if (!hasDispatchLabel(labels)) return null;
      const doc = isAuthority() ? rt.authority : rt.mirror;
      if (!doc) return null;
      const record = doc.suppliers[parsed.supplierKey];
      if (!record) return null;
      const state = effectiveSupplierState(record, nowAt, isAuthority() && rt.probing.has(parsed.supplierKey));
      if (state === "available") return null;
      const display = record.supplierId || parsed.supplier;
      if (state === "retired") return `供应商 ${display} 已退役（${record.reason ?? "额度耗尽"}），主控已暂停向它派发新的 dsh-managed 会话；请在跨主机主控设置中充值或续期后点击「恢复可用」。`;
      const remaining = Math.max(0, (record.until ?? 0) - nowAt);
      const tail = remaining > 0 ? `约 ${formatRemainingSeconds(remaining)} 后自动恢复` : record.holdUntil !== null && nowAt < record.holdUntil ? "冷却窗口已到期，因仍有运行中的降级 Antigravity 子会话，正在等待健康探测确认可用" : "正在健康探测，确认可用后自动恢复";
      return `供应商 ${display} 处于冷却期（${record.reason ?? "供应商暂不可用"}），${tail}；冷却期间不向它派发新的 dsh-managed 子会话。`;
    } catch {
      // S10 + I1: this advisory gate must never false-kill manual/top-level sessions or crash a
      // create hook because of an internal fault. Fail open, but emit one throttled sanitized log
      // (never the raw exception message) so operators can diagnose the degraded gating.
      rt.logThrottled("create-gate-internal-error", "[dsh-policy] create gate failed open (I1 manual/top-level protection): internal error while evaluating dispatch block; dispatching is temporarily unrestricted until the next successful check");
      return null;
    }
  };
  const collectVisibleLabels = (request: unknown): Record<string, unknown> | null => {
    if (!request || typeof request !== "object") return null;
    const req = request as Record<string, unknown>; const out: Record<string, unknown> = {};
    const pick = (source: unknown): void => { if (!source || typeof source !== "object" || Array.isArray(source)) return; const record = source as Record<string, unknown>; for (const key of [PARENT_AGENT_LABEL, REQUIREMENT_LABEL, AG_REASON_LABEL]) if (typeof record[key] === "string" && typeof out[key] !== "string") out[key] = record[key]; };
    // S8 / R2-S1: only explicit authoritative label containers count. `metadata` is arbitrary
    // plugin-owned data and must never be interpreted as CHO dispatch identity (I1).
    pick(req.labels); const config = req.config as Record<string, unknown> | undefined; pick(config?.labels);
    return Object.keys(out).length > 0 ? out : null;
  };
  const removeHooks: Array<() => void> = [];
  if (options.addHook) {
    try {
      removeHooks.push(options.addHook("agent.create.before", async ({ request }) => {
        if (rt.disposed) return;
        const labels = collectVisibleLabels(request); if (!labels) return;
        const provider = (request as { config?: { provider?: unknown } } | null)?.config?.provider;
        const block = getCreateBlockedMessage(provider, labels, nowFn()); if (block) throw new Error(`[R200-DSH] ${block}`);
      }));
    } catch { /* Registration failures surface through the host; policy view still works. */ }
  }
  // r217: capture-only legacy/seed seam. On 0.23.0+ `paseoSource` is fixed to server.paseo and this
  // capture is a no-op; index.server.ts never calls it from any RPC handler.
  const attachPaseo = (next: PaseoApi | null | undefined): void => {
    if (!next || rt.disposed) return;
    paseoSource.captureLongLived(next);
    if (autoStart && isAuthority()) void tick().catch(() => undefined);
  };
  if (autoStart) { rt.timer = setInterval(() => { void tick().catch(() => undefined); }, 1_000); (rt.timer as { unref?: () => void }).unref?.(); }
  const service: DshPolicyService = {
    attachPaseo, refreshFacts: rt.refreshFacts, refreshAgInventory: rt.refreshAgInventory, refreshHotPath: rt.refreshHotPath, tick, getView: getViewSafe,
    resetFactsProbeBackoff: () => rt.resetFactsProbeBackoff(),
    applySyncedPolicy(input: unknown): DshPolicySyncOutput {
      const rejected = (): DshPolicySyncOutput => ({ accepted: false, authorityServerId: rt.mirror?.authorityServerId ?? "", authorityEpoch: rt.mirror?.authorityEpoch ?? 0, revision: rt.mirror?.revision ?? 0 });
      if (rt.disposed) return rejected();
      if (isAuthority()) return { accepted: false, authorityServerId: rt.authority.authorityServerId, authorityEpoch: rt.authority.authorityEpoch, revision: rt.authority.revision };
      const parsed = dshPolicyDocumentSchema.safeParse(input); if (!parsed.success) return rejected();
      const incoming = parsed.data; if (!shouldAcceptMirror(rt.mirror, incoming)) return rejected();
      const next = clonePolicyDocument(incoming); if (!rt.persistMirrorDocument(next)) return rejected();
      rt.mirror = next; return { accepted: true, authorityServerId: next.authorityServerId, authorityEpoch: next.authorityEpoch, revision: next.revision };
    },
    async handleAction(input: DshPolicyActionInput, paseoArg?: PaseoApi | null): Promise<DshPolicyView> {
      if (!isAuthority()) throw new Error("当前节点是只读镜像，只有主控节点可以执行供应商策略操作");
      let action: DshPolicyActionInput; try { action = dshPolicyActionInputSchema.parse(input); } catch { throw new Error("供应商策略操作参数无效"); }
      const api = paseoArg ?? rt.servicePaseo(); const key = canonicalSupplierId(action.supplier); const now = nowFn();
      if (action.action === "restore") { const existing = rt.authority.suppliers[key]; if (existing && existing.state !== "available") await rt.onDshAvailable(key, now, "manual", api); return getViewSafe(); }
      const existing = rt.authority.suppliers[key];
      if (existing && existing.state === "cooldown" && api && !rt.probing.has(key) && !rt.probeInFlight) {
        const last = rt.lastManualProbeAt.get(key); if (last === undefined || now - last >= manualProbeThrottleMs) { rt.lastManualProbeAt.set(key, now); await rt.runProbe(key, api, now, true); }
      }
      return getViewSafe();
    },
    getCreateBlockedMessage,
    recordAgTierCorrection(_agentId: string, at: number = nowFn()): void { rt.agTierCorrectionCount += 1; rt.agTierCorrectionLastAt = at; },
    recordAgTierHalt(agentId: string, haltedAt: number, until: number): void { rt.agTierHaltedAgents.set(agentId, { haltedAt, until }); },
    dispose(): void { if (rt.disposed) return; rt.disposed = true; if (rt.timer) clearInterval(rt.timer); rt.timer = null; for (const remove of removeHooks.splice(0)) { try { remove(); } catch { /* host already torn down */ } } rt.probing.clear(); rt.reminderBatches = []; rt.pendingRecoveryTasks = []; },
  };
  return service;
}
