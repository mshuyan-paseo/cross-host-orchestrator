import type { DegradedAgSession, PaseoApi } from "./dsh-policy-service.ts";
import type { DshPolicyRecoveryHints } from "./dsh-policy-runtime.ts";
import type { DshPolicyRuntime } from "./dsh-policy-runtime.ts";
// Pure extraction from dsh-policy-service.ts (R200 rework #1 stage 2b). Behavior is unchanged.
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
} from "../shared/dsh-policy.ts";

import { REMINDER_BATCH_MAX_AGE_MS, sessionKey } from "./dsh-policy-ag-scan.ts";
export function installRecovery(rt: DshPolicyRuntime): void {
  const { options, nowFn, log, logThrottled, isAuthority } = rt;
  // M9 follow-up bounds: 15 minutes covers normal transient host disconnects/reconnects while
  // bounding how long a stale recovery may emit queued switchback wakeups; at most 8 concurrent
  // recovery tasks and 32 unfinished hosts per task keep per-cycle targeted rescans bounded.
  const PENDING_RECOVERY_MAX_AGE_MS = 15 * 60_000;
  const MAX_PENDING_RECOVERY_TASKS = 8;
  const MAX_PENDING_RECOVERY_HOSTS = 32;
  const addReminderBatch = (canonical: string, recoveredAt: number, sessions: readonly DegradedAgSession[], forceEmpty = false): number | null => {
    const activeKeys = new Set<string>();
    for (const batch of rt.reminderBatches) {
      if (batch.reminded) continue;
      for (const session of batch.sessions) activeKeys.add(sessionKey(session));
    }
    const fresh = sessions.filter((session) => session.ownerAgentId !== null && !activeKeys.has(sessionKey(session)));
    if (fresh.length === 0 && !forceEmpty) return null;
    const id = rt.reminderSequence++;
    rt.reminderBatches.push({ id, recoveredAt, supplierId: canonical, sessions: fresh, reminded: false });
    return id;
  };

  const expirePendingRecoveries = (now: number): void => {
    const kept = [];
    for (const task of rt.pendingRecoveryTasks) {
      if (task.deadline <= now) {
        log(`[dsh-policy] recovery catch-up batch ${task.batchId} for supplier ${task.supplierId} expired after ${Math.round(PENDING_RECOVERY_MAX_AGE_MS / 60_000)}m; hosts never fully scanned: ${task.pendingHosts.join(", ")}`);
      } else kept.push(task);
    }
    rt.pendingRecoveryTasks = kept;
  };

  const schedulePendingRecovery = (batchId: number, canonical: string, source: "probe" | "manual" | "natural", hosts: readonly string[], now: number): void => {
    expirePendingRecoveries(now);
    if (rt.pendingRecoveryTasks.length >= MAX_PENDING_RECOVERY_TASKS) {
      const evicted = rt.pendingRecoveryTasks.shift();
      if (evicted) log(`[dsh-policy] pending recovery task limit ${MAX_PENDING_RECOVERY_TASKS} reached; evicted oldest batch ${evicted.batchId} for supplier ${evicted.supplierId}; unscanned hosts dropped: ${evicted.pendingHosts.join(", ")}`);
    }
    rt.pendingRecoveryTasks.push({ id: rt.pendingRecoverySequence++, batchId, supplierId: canonical, source, pendingHosts: hosts.slice(0, MAX_PENDING_RECOVERY_HOSTS), createdAt: now, deadline: now + PENDING_RECOVERY_MAX_AGE_MS, lastAttemptAt: null });
  };

  /** The ONE non-available → available exit. */
  const onDshAvailable = async (canonical: string, now: number, source: "probe" | "manual" | "natural", api: PaseoApi | null, hints: DshPolicyRecoveryHints = {}): Promise<void> => {
    const existing = rt.authority.suppliers[canonical];
    if (!existing) return;
    if (existing.state === "available") return;
    // Retired is left ONLY by an explicit human restore; a late probe result can never revive it.
    if (existing.state === "retired" && source !== "manual") return;
    const restricted = source === "manual" || existing.state === "retired" || existing.state === "cooldown" && (source === "natural" || isCooldownRestricted(existing, now) || rt.probing.has(canonical));
    if (!restricted) return;
    const record = markSupplierAvailable(existing, canonical, now);
    if (hints.probeResult) {
      record.lastProbeAt = Number.isFinite(hints.probeResult.probedAt) ? hints.probeResult.probedAt : now;
      record.lastProbeClassification = "available";
    }
    const candidate = clonePolicyDocument(rt.authority);
    candidate.suppliers[canonical] = record;
    candidate.updatedAt = now;
    candidate.revision += 1;
    if (!rt.commitAuthority(candidate)) return;
    rt.probing.delete(canonical);
    rt.bumpTransition(canonical);
    if (api) {
      await rt.broadcastAuthority(api);
      await rt.clearBreakers(api, canonical);
    }
    let inventory = hints.inventory ?? null;
    if (!inventory && api) inventory = (await rt.refreshAgInventory(api)) ?? null;
    let woken = 0;
    let reminderScheduled = false;
    // M9: partial scans may still contain known running sessions; wake only known ones once.
    // Unfinished hosts are recorded as one bounded in-memory catch-up task tied to this batch id.
    const unfinishedHosts = inventory
      ? [...new Set([...inventory.failedHosts, ...inventory.truncatedHosts])].filter((host) => host !== "<directory>" && host !== "<scan>")
      : [];
    const hasIncompleteInventory = unfinishedHosts.length > 0;
    if (inventory && api && (inventory.sessions.length > 0 || hasIncompleteInventory)) {
      if (inventory.sessions.length > 0) woken = await rt.deliverNotice(api, inventory.sessions, { kind: "recovered", supplierId: record.supplierId, source });
      const batchId = rt.addReminderBatch(canonical, now, inventory.sessions, hasIncompleteInventory);
      reminderScheduled = batchId !== null;
      if (batchId !== null && hasIncompleteInventory) schedulePendingRecovery(batchId, canonical, source, unfinishedHosts, now);
    }
    rt.lastRecovery = { supplierId: canonical, at: now, source, woken, reminderScheduled };
  };

  const processDueReminders = async (api: PaseoApi, now: number): Promise<void> => {
    // M9 follow-up: process catch-up tasks before reminders so sessions discovered before the
    // reminder deadline are appended to the same batch and included in its single reminder.
    expirePendingRecoveries(now);
    for (const task of [...rt.pendingRecoveryTasks]) {
      if (!rt.pendingRecoveryTasks.includes(task) || task.pendingHosts.length === 0) continue;
      const inventory = await rt.scanAgentsForHosts(api, task.pendingHosts);
      task.lastAttemptAt = now;
      const batch = rt.reminderBatches.find((item) => item.id === task.batchId);
      if (inventory.sessions.length > 0) {
        // Dedupe first wakeups by agentId across all retained recovery batches.
        const knownAgentIds = new Set<string>();
        for (const item of rt.reminderBatches) for (const session of item.sessions) knownAgentIds.add(session.agentId);
        const fresh = inventory.sessions.filter((session) => session.ownerAgentId !== null && !knownAgentIds.has(session.agentId));
        if (fresh.length > 0) {
          const display = rt.authority.suppliers[task.supplierId]?.supplierId ?? task.supplierId;
          const woken = await rt.deliverNotice(api, fresh, { kind: "recovered", supplierId: display, source: task.source });
          // A reminded batch keeps its sessions only for dedupe; late discoveries get first wakeup
          // but never trigger another reminder.
          if (batch) batch.sessions.push(...fresh);
          if (rt.lastRecovery && rt.lastRecovery.supplierId === task.supplierId && rt.lastRecovery.at === task.createdAt) {
            rt.lastRecovery = { ...rt.lastRecovery, woken: rt.lastRecovery.woken + woken };
          }
        }
      }
      if (inventory.ok) {
        task.pendingHosts = [];
      } else {
        const stillUnfinished = new Set([...inventory.failedHosts, ...inventory.truncatedHosts]);
        // Only remove hosts that completed; if the scanner gave no per-host detail for this task, keep all hosts.
        if (task.pendingHosts.some((host) => stillUnfinished.has(host))) task.pendingHosts = task.pendingHosts.filter((host) => stillUnfinished.has(host));
      }
    }
    rt.pendingRecoveryTasks = rt.pendingRecoveryTasks.filter((task) => task.pendingHosts.length > 0);
    for (const batch of rt.reminderBatches) {
      if (batch.reminded) continue;
      if (now < batch.recoveredAt + rt.reminderDelayMs) continue;
      if (now > batch.recoveredAt + REMINDER_BATCH_MAX_AGE_MS) {
        batch.reminded = true;
        continue;
      }
      const inventory = await rt.refreshAgInventory(api);
      if (!inventory?.ok) continue;
      batch.reminded = true;
      const keys = new Set(batch.sessions.map((session) => sessionKey(session)));
      const stillRunning = inventory.sessions.filter((session) => keys.has(sessionKey(session)));
      if (stillRunning.length === 0) continue;
      await rt.deliverNotice(api, stillRunning, { kind: "reminder", supplierId: rt.authority.suppliers[batch.supplierId]?.supplierId ?? batch.supplierId });
    }
    const referencedBatchIds = new Set(rt.pendingRecoveryTasks.map((task) => task.batchId));
    rt.reminderBatches = rt.reminderBatches.filter((batch) => !batch.reminded || referencedBatchIds.has(batch.id));
  };

rt.addReminderBatch = addReminderBatch;
rt.onDshAvailable = onDshAvailable;
rt.processDueReminders = processDueReminders;
}
