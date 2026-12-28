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
  const addReminderBatch = (canonical: string, recoveredAt: number, sessions: readonly DegradedAgSession[]): boolean => {
    const activeKeys = new Set<string>();
    for (const batch of rt.reminderBatches) {
      if (batch.reminded) continue;
      for (const session of batch.sessions) activeKeys.add(sessionKey(session));
    }
    const fresh = sessions.filter((session) => session.ownerAgentId !== null && !activeKeys.has(sessionKey(session)));
    if (fresh.length === 0) return false;
    rt.reminderBatches.push({ id: rt.reminderSequence++, recoveredAt, supplierId: canonical, sessions: fresh, reminded: false });
    return true;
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
    // M9: a partial scan may still contain genuinely running sessions; notify only the known ones
    // once. Re-entering recovery is impossible (state is already available), so repeats are idempotent.
    if (inventory && inventory.sessions.length > 0 && api) {
      woken = await rt.deliverNotice(api, inventory.sessions, { kind: "recovered", supplierId: record.supplierId, source });
      reminderScheduled = rt.addReminderBatch(canonical, now, inventory.sessions);
    }
    rt.lastRecovery = { supplierId: canonical, at: now, source, woken, reminderScheduled };
  };

  const processDueReminders = async (api: PaseoApi, now: number): Promise<void> => {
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
    rt.reminderBatches = rt.reminderBatches.filter((batch) => !batch.reminded);
  };

rt.addReminderBatch = addReminderBatch;
rt.onDshAvailable = onDshAvailable;
rt.processDueReminders = processDueReminders;
}
