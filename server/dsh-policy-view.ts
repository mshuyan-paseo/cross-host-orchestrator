import type { DshPolicyState, DshPolicySupplierView, DshPolicyView } from "../shared/dsh-policy.ts";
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
import { sanitizeLabel } from "./dsh-policy-ag-scan.ts";

export function installView(rt: DshPolicyRuntime): void {
  const { options, nowFn, log, logThrottled, isAuthority } = rt;
  const buildAuthorityView = (now: number): DshPolicyView => {
    const keys = new Set<string>([...Object.keys(rt.authority.suppliers), ...rt.factsCache.keys()]);
    const suppliers: DshPolicySupplierView[] = [];
    for (const key of keys) {
      const record = rt.authority.suppliers[key];
      const facts = rt.factsCache.get(key);
      const probingNow = rt.probing.has(key);
      const state: DshPolicyState = effectiveSupplierState(record, now, probingNow);
      const active = state !== "available";
      const cooldown = state === "cooldown";
      const remainingMs = cooldown ? Math.max(0, Math.ceil((record?.until ?? 0) - now)) : 0;
      suppliers.push({
        canonicalSupplierId: key,
        supplierId: (facts?.supplierId || record?.supplierId || key).trim() || key,
        state,
        probing: probingNow,
        reason: active ? record?.reason ?? null : null,
        startedAt: cooldown ? record?.startedAt ?? null : null,
        until: cooldown ? record?.until ?? null : null,
        nextProbeAt: cooldown ? record?.nextProbeAt ?? null : null,
        retiredAt: state === "retired" ? record?.retiredAt ?? null : null,
        holding: cooldown && record?.holdUntil !== null && record?.holdUntil !== undefined && now < record.holdUntil,
        holdUntil: cooldown ? record?.holdUntil ?? null : null,
        remainingMs,
        remainingSeconds: Math.ceil(remainingMs / 1000),
        lastSuccessAt: facts?.lastSuccessAt ?? null,
        lastProbeAt: record?.lastProbeAt ?? null,
        lastProbeClassification: record?.lastProbeClassification ?? null,
      });
    }
    const rank: Record<DshPolicyState, number> = { available: 0, cooldown: 1, retired: 2 };
    suppliers.sort((a, b) => rank[a.state] - rank[b.state] || a.canonicalSupplierId.localeCompare(b.canonicalSupplierId));
    return {
      version: DSH_POLICY_VERSION,
      role: "controller",
      generatedAt: now,
      authorityServerId: rt.authority.authorityServerId,
      authorityEpoch: rt.authority.authorityEpoch,
      revision: rt.authority.revision,
      suppliers,
      facts: {
        lastRefreshedAt: rt.lastRefreshedAt,
        hosts: [...rt.hostStatuses.values()]
          .sort((a, b) => a.serverId.localeCompare(b.serverId))
          .map((host) => ({
            serverId: host.serverId,
            label: sanitizeLabel(host.label, host.serverId),
            status: host.status,
            lastOkAt: host.lastOkAt,
            everReported: host.everReported,
          })),
      },
      degradedAgCount: rt.lastAgInventory?.ok ? rt.lastAgInventory.sessions.length : null,
      pendingReminders: rt.reminderBatches.filter((batch) => !batch.reminded).length,
      lastRecovery: rt.lastRecovery ? { ...rt.lastRecovery } : null,
      manualClearHosts: [...rt.manualClearHosts.entries()]
        .map(([serverId, entry]) => ({ serverId, label: sanitizeLabel(entry.label, serverId), suppliers: [...entry.suppliers].sort() }))
        .sort((a, b) => a.serverId.localeCompare(b.serverId)),
      agTierCorrections: {
        count: rt.agTierCorrectionCount,
        lastAt: rt.agTierCorrectionLastAt,
        haltedAgents: [...rt.agTierHaltedAgents.entries()]
          .filter(([, entry]) => entry.until > now)
          .map(([agentId, entry]) => ({ agentId, haltedAt: entry.haltedAt, until: entry.until }))
          .sort((a, b) => a.agentId.localeCompare(b.agentId)),
      },
    };
  };

  const buildWorkerView = (now: number): DshPolicyView => {
    const doc = rt.mirror;
    const suppliers: DshPolicySupplierView[] = [];
    for (const key of Object.keys(doc?.suppliers ?? {}).sort()) {
      const record = doc!.suppliers[key];
      const state = effectiveSupplierState(record, now, false);
      const active = state !== "available";
      const cooldown = state === "cooldown";
      const remainingMs = cooldown ? Math.max(0, Math.ceil((record.until ?? 0) - now)) : 0;
      suppliers.push({
        canonicalSupplierId: key,
        supplierId: record.supplierId || key,
        state,
        probing: false,
        reason: active ? record.reason : null,
        startedAt: cooldown ? record.startedAt : null,
        until: cooldown ? record.until : null,
        nextProbeAt: cooldown ? record.nextProbeAt : null,
        retiredAt: state === "retired" ? record.retiredAt : null,
        holding: cooldown && record.holdUntil !== null && now < record.holdUntil,
        holdUntil: cooldown ? record.holdUntil : null,
        remainingMs,
        remainingSeconds: Math.ceil(remainingMs / 1000),
        lastSuccessAt: null,
        lastProbeAt: record.lastProbeAt,
        lastProbeClassification: record.lastProbeClassification,
      });
    }
    const rank: Record<DshPolicyState, number> = { available: 0, cooldown: 1, retired: 2 };
    suppliers.sort((a, b) => rank[a.state] - rank[b.state] || a.canonicalSupplierId.localeCompare(b.canonicalSupplierId));
    return {
      version: DSH_POLICY_VERSION,
      role: "worker",
      generatedAt: now,
      authorityServerId: doc?.authorityServerId ?? "",
      authorityEpoch: doc?.authorityEpoch ?? 0,
      revision: doc?.revision ?? 0,
      suppliers,
      facts: { lastRefreshedAt: null, hosts: [] },
      degradedAgCount: null,
      pendingReminders: 0,
      lastRecovery: null,
      manualClearHosts: [],
      agTierCorrections: {
        count: rt.agTierCorrectionCount,
        lastAt: rt.agTierCorrectionLastAt,
        haltedAgents: [...rt.agTierHaltedAgents.entries()]
          .filter(([, entry]) => entry.until > now)
          .map(([agentId, entry]) => ({ agentId, haltedAt: entry.haltedAt, until: entry.until }))
          .sort((a, b) => a.agentId.localeCompare(b.agentId)),
      },
    };
  };

rt.buildAuthorityView = buildAuthorityView;
rt.buildWorkerView = buildWorkerView;
}
