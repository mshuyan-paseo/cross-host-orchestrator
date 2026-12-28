import type { PaseoApi } from "./dsh-policy-service.ts";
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
import { runBounded } from "./dsh-policy-ag-scan.ts";

export function installBreaker(rt: DshPolicyRuntime): void {
  const { options, nowFn, log, logThrottled, isAuthority } = rt;
  const clearBreakers = async (api: PaseoApi): Promise<void> => {
    if (options.clearBreakers) {
      try { await options.clearBreakers(api); } catch { /* best effort */ }
      return;
    }
    const resolved = await rt.resolvePollTargets(api);
    if (!resolved) return;
    await runBounded(resolved.targets.filter((target) => target.online), 4, async (target) => {
      try {
        await options.hostFactsReader.invoke(target.serverId, DSH_FACTS_PLUGIN_ID, DSH_CLEAR_BREAKER_RPC_NAME, {}, { timeoutMs: 3_000 });
      } catch {
        // A host without dsh-orchestrator (for example cage) or an older node is skipped silently.
      }
    });
  };

rt.clearBreakers = clearBreakers;
}
