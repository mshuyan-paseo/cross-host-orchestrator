import type { PaseoApi } from "./dsh-policy-service.ts";
import type { DshPolicyRuntime } from "./dsh-policy-runtime.ts";
// Pure extraction from dsh-policy-service.ts (R200 rework #1 stage 2b). Behavior is unchanged.
import {
  AG_REASON_LABEL,
  DSH_CLEAR_BREAKER_RPC_NAME,
  DSH_GET_CAPABILITIES_RPC_NAME,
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
  dshClearBreakerCapabilitiesSchema,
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
import { runBounded } from "./dsh-policy-ag-scan.ts";

export function installBreaker(rt: DshPolicyRuntime): void {
  const { options, nowFn, log, logThrottled, isAuthority } = rt;
  const clearBreakers = async (api: PaseoApi, requestedSupplier: string): Promise<void> => {
    if (options.clearBreakers) {
      try { await options.clearBreakers(api); } catch { /* best effort */ }
      return;
    }
    const supplierId = canonicalSupplierId(requestedSupplier);
    if (!supplierId) return;
    const resolved = await rt.resolvePollTargets(api);
    if (!resolved) return;
    await runBounded(resolved.targets.filter((target) => target.online), 4, async (target) => {
      // A3: only online hosts that have EVER reported facts for this supplier are eligible.
      if (rt.everReportedSupplierHosts.get(supplierId)?.has(target.serverId) !== true) return;
      let supported = rt.breakerCapabilities.get(target.serverId);
      if (supported === undefined) {
        try {
          const raw = await options.hostFactsReader.invoke(target.serverId, DSH_FACTS_PLUGIN_ID, DSH_GET_CAPABILITIES_RPC_NAME, {}, { timeoutMs: 3_000 });
          const parsed = dshClearBreakerCapabilitiesSchema.safeParse(raw);
          supported = parsed.success && parsed.data.clearBreakerBySupplier === true;
        } catch {
          // Old/v0.9.18 dsh-orchestrator has no get-capabilities RPC: unsupported, never fall back to {}.
          supported = false;
        }
        rt.breakerCapabilities.set(target.serverId, supported);
      }
      if (!supported) {
        const entry = rt.manualClearHosts.get(target.serverId) ?? { label: target.label, suppliers: new Set<string>() };
        entry.label = target.label;
        entry.suppliers.add(supplierId);
        rt.manualClearHosts.set(target.serverId, entry);
        logThrottled(`breaker-manual:${target.serverId}:${supplierId}`, `[dsh-policy] host ${target.serverId} uses legacy dsh-orchestrator without clear-by-supplier; breaker for ${supplierId} requires manual clearing`);
        return;
      }
      try {
        await options.hostFactsReader.invoke(target.serverId, DSH_FACTS_PLUGIN_ID, DSH_CLEAR_BREAKER_RPC_NAME, { supplierId }, { timeoutMs: 3_000 });
        const entry = rt.manualClearHosts.get(target.serverId);
        if (entry) {
          entry.suppliers.delete(supplierId);
          if (entry.suppliers.size === 0) rt.manualClearHosts.delete(target.serverId);
        }
      } catch {
        logThrottled(`breaker-clear-failed:${target.serverId}:${supplierId}`, `[dsh-policy] targeted breaker clear failed on host ${target.serverId} for ${supplierId}; it will be retried on the next recovery`);
      }
    });
  };

rt.clearBreakers = clearBreakers;
}
