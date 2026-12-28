import type { DegradedAgSession, PaseoApi, ReminderBatchSession } from "./dsh-policy-service.ts";
import type { DshPolicyRecoveryHints, DshPolicyRuntime } from "./dsh-policy-runtime.ts";
// R200 recovery orchestration: the single non-available → available exit, targeted per-session
// reminder clocks (R2-03) and bounded offline/failed catch-up tasks (M9 / R2-02).
import { clonePolicyDocument, isCooldownRestricted, markSupplierAvailable } from "../shared/dsh-policy.ts";
import { REMINDER_BATCH_MAX_AGE_MS, sessionKey } from "./dsh-policy-ag-scan.ts";

export function installRecovery(rt: DshPolicyRuntime): void {
  const { log } = rt;
  // M9 follow-up bounds: 15 minutes covers normal transient host disconnects/reconnects while
  // bounding how long a stale recovery may emit queued switchback wakeups; at most 8 concurrent
  // recovery tasks and 32 unfinished hosts per task keep per-cycle targeted rescans bounded.
  const PENDING_RECOVERY_MAX_AGE_MS = 15 * 60_000;
  const MAX_PENDING_RECOVERY_TASKS = 8;
  const MAX_PENDING_RECOVERY_HOSTS = 32;

  const addReminderBatch = (canonical: string, recoveredAt: number, sessions: readonly DegradedAgSession[], forceEmpty = false): number | null => {
    const activeKeys = new Set<string>();
    for (const batch of rt.reminderBatches) {
      for (const session of batch.sessions) activeKeys.add(sessionKey(session));
    }
    const fresh: ReminderBatchSession[] = sessions
      .filter((session) => session.ownerAgentId !== null && !activeKeys.has(sessionKey(session)))
      .map((session) => ({ ...session, notifiedAt: recoveredAt, reminderSent: false }));
    if (fresh.length === 0 && !forceEmpty) return null;
    const id = rt.reminderSequence++;
    rt.reminderBatches.push({ id, recoveredAt, supplierId: canonical, sessions: fresh, reminded: false });
    return id;
  };

  /**
   * R2-03: notify only sessions whose owner actually accepted the queued wakeup. `notifiedAt` is
   * the successful first-delivery timestamp and starts that session's independent 90s clock.
   * Sessions are grouped by owner exactly like deliverNotice did before (one message per owner).
   */
  const deliverFirstWakeups = async (
    api: PaseoApi,
    sessions: readonly DegradedAgSession[],
    supplierId: string,
    source: "probe" | "manual" | "natural",
    notifiedAt: number,
  ): Promise<{ woken: number; delivered: ReminderBatchSession[] }> => {
    const deliveredOwners = new Set<string>();
    let woken = 0;
    try {
      // One call preserves the original per-owner messages each containing the FULL running list.
      woken = await rt.deliverNotice(api, sessions, { kind: "recovered", supplierId, source, onOwnerDelivered: (owner) => deliveredOwners.add(owner) });
    } catch {
      woken = 0;
    }
    const delivered: ReminderBatchSession[] = sessions
      .filter((session): session is DegradedAgSession & { ownerAgentId: string } => session.ownerAgentId !== null && deliveredOwners.has(session.ownerAgentId))
      .map((session) => ({ ...session, notifiedAt, reminderSent: false }));
    if (woken !== delivered.length) {
      // Defensive: never attach a reminder clock without matching successful delivery receipts.
      return { woken: Math.min(woken, delivered.length), delivered };
    }
    return { woken, delivered };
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
    // M9 + R2-02: failed, truncated and registered-but-offline/unscanned hosts are all unfinished.
    // Known sessions from a partial scan are woken once; unfinished hosts get one bounded in-memory
    // catch-up task tied to this batch id. Offline hosts are therefore never silently omitted.
    const unfinishedHosts = inventory
      ? [...new Set([...inventory.failedHosts, ...inventory.truncatedHosts, ...inventory.offlineHosts])].filter((host) => host !== "<directory>" && host !== "<scan>")
      : [];
    const hasIncompleteInventory = unfinishedHosts.length > 0;
    if (inventory && api && (inventory.sessions.length > 0 || hasIncompleteInventory)) {
      const receipt = await deliverFirstWakeups(api, inventory.sessions, record.supplierId, source, now);
      woken = receipt.woken;
      const batchId = rt.addReminderBatch(canonical, now, receipt.delivered, hasIncompleteInventory);
      reminderScheduled = batchId !== null;
      if (batchId !== null && hasIncompleteInventory) schedulePendingRecovery(batchId, canonical, source, unfinishedHosts, now);
    }
    rt.lastRecovery = { supplierId: canonical, at: now, source, woken, reminderScheduled };
  };

  const processDueReminders = async (api: PaseoApi, now: number): Promise<void> => {
    // Catch-up first: a late session's notifiedAt is always `now`, so its own reminder can only
    // become due in a later tick (never in the same tick as its first recovered wakeup).
    expirePendingRecoveries(now);
    for (const task of [...rt.pendingRecoveryTasks]) {
      if (!rt.pendingRecoveryTasks.includes(task) || task.pendingHosts.length === 0) continue;
      const inventory = await rt.scanAgentsForHosts(api, task.pendingHosts);
      task.lastAttemptAt = now;
      const batch = rt.reminderBatches.find((item) => item.id === task.batchId);
      if (inventory.sessions.length > 0) {
        // Dedupe first wakeups by agentId across all retained recovery batches. Each tracked
        // session was already successfully notified, so only unseen agentIds are fresh.
        const knownAgentIds = new Set<string>();
        for (const item of rt.reminderBatches) for (const session of item.sessions) knownAgentIds.add(session.agentId);
        const fresh = inventory.sessions.filter((session) => session.ownerAgentId !== null && !knownAgentIds.has(session.agentId));
        if (fresh.length > 0) {
          const display = rt.authority.suppliers[task.supplierId]?.supplierId ?? task.supplierId;
          const receipt = await deliverFirstWakeups(api, fresh, display, task.source, now);
          if (batch && receipt.delivered.length > 0) batch.sessions.push(...receipt.delivered);
          if (rt.lastRecovery && rt.lastRecovery.supplierId === task.supplierId && rt.lastRecovery.at === task.createdAt) {
            rt.lastRecovery = { ...rt.lastRecovery, woken: rt.lastRecovery.woken + receipt.woken };
          }
        }
      }
      // R3-01: inventory.ok certifies online targets only. For catch-up tasks an offline target is
      // still unfinished work until it returns or the bounded task expires, while a successful
      // targeted scan with no failed/truncated/offline hosts completes the task.
      const stillUnfinished = new Set([...inventory.failedHosts, ...inventory.truncatedHosts, ...inventory.offlineHosts]);
      if (stillUnfinished.size > 0) {
        task.pendingHosts = task.pendingHosts.filter((host) => stillUnfinished.has(host));
      } else if (inventory.ok) {
        task.pendingHosts = [];
      }
    }
    rt.pendingRecoveryTasks = rt.pendingRecoveryTasks.filter((task) => task.pendingHosts.length > 0);
    const referencedBatchIds = new Set(rt.pendingRecoveryTasks.map((task) => task.batchId));
    for (const batch of rt.reminderBatches) {
      if (batch.reminded) continue;
      const unresolved = batch.sessions.filter((session) => !session.reminderSent);
      for (const session of unresolved) {
        // Per-session max lifetime counts from its own successful notification timestamp.
        if (now > session.notifiedAt + REMINDER_BATCH_MAX_AGE_MS) session.reminderSent = true;
      }
      const due = unresolved.filter((session) => !session.reminderSent && now >= session.notifiedAt + rt.reminderDelayMs);
      if (due.length === 0) continue;
      const inventory = await rt.refreshAgInventory(api);
      if (!inventory?.ok) continue;
      // Latch before sending: each session gets at most one reminder attempt, even if delivery fails.
      for (const session of due) session.reminderSent = true;
      const keys = new Set(due.map((session) => sessionKey(session)));
      const stillRunning = inventory.sessions.filter((session) => keys.has(sessionKey(session)));
      if (stillRunning.length === 0) continue;
      await rt.deliverNotice(api, stillRunning, { kind: "reminder", supplierId: rt.authority.suppliers[batch.supplierId]?.supplierId ?? batch.supplierId });
    }
    // A batch is retained for agentId dedupe only while a catch-up task references it or any
    // session reminder is unresolved. Closed batches are finalized and dropped from memory.
    rt.reminderBatches = rt.reminderBatches.filter((batch) => {
      const referenced = referencedBatchIds.has(batch.id);
      const unresolved = batch.sessions.some((session) => !session.reminderSent);
      if (!referenced && !unresolved) {
        batch.reminded = true;
        return false;
      }
      return true;
    });
  };

  rt.addReminderBatch = addReminderBatch;
  rt.onDshAvailable = onDshAvailable;
  rt.processDueReminders = processDueReminders;
}
