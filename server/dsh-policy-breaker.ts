import type { PaseoApi } from "./dsh-policy-service.ts";
import type { DshPolicyRuntime } from "./dsh-policy-runtime.ts";
// R200 A3 / R2-S2: targeted breaker clearing with capability handshake, bounded-TTL cache,
// reconnect/failure invalidation and explicit manual-clear fallback diagnostics.
import {
  DSH_CLEAR_BREAKER_RPC_NAME,
  DSH_FACTS_PLUGIN_ID,
  DSH_GET_CAPABILITIES_RPC_NAME,
  canonicalSupplierId,
  dshClearBreakerCapabilitiesSchema,
} from "../shared/dsh-policy.ts";
import { runBounded } from "./dsh-policy-ag-scan.ts";

/** Capability results are a hint, never permanent: re-probe after 5 minutes or on reconnect/failure. */
export const BREAKER_CAPABILITY_TTL_MS = 5 * 60_000;

export function installBreaker(rt: DshPolicyRuntime): void {
  const { options, nowFn, logThrottled } = rt;
  const markManual = (serverId: string, label: string, supplierId: string): void => {
    const entry = rt.manualClearHosts.get(serverId) ?? { label, suppliers: new Set<string>() };
    entry.label = label;
    entry.suppliers.add(supplierId);
    rt.manualClearHosts.set(serverId, entry);
  };
  const clearManual = (serverId: string, supplierId: string): void => {
    const entry = rt.manualClearHosts.get(serverId);
    if (!entry) return;
    entry.suppliers.delete(supplierId);
    if (entry.suppliers.size === 0) rt.manualClearHosts.delete(serverId);
  };
  const clearBreakers = async (api: PaseoApi, requestedSupplier: string): Promise<void> => {
    if (options.clearBreakers) {
      try { await options.clearBreakers(api); } catch { /* best effort test seam */ }
      return;
    }
    const supplierId = canonicalSupplierId(requestedSupplier);
    if (!supplierId) return;
    const resolved = await rt.resolvePollTargets(api);
    if (!resolved) return;
    await runBounded(resolved.targets.filter((target) => target.online), 4, async (target) => {
      // A3: only online hosts that have EVER reported facts for this supplier are eligible.
      if (rt.everReportedSupplierHosts.get(supplierId)?.has(target.serverId) !== true) return;
      const now = nowFn();
      const cached = rt.breakerCapabilities.get(target.serverId);
      let supported: boolean;
      if (cached && now - cached.checkedAt < rt.breakerCapabilityTtlMs) {
        supported = cached.supported;
      } else {
        try {
          const raw = await options.hostFactsReader.invoke(target.serverId, DSH_FACTS_PLUGIN_ID, DSH_GET_CAPABILITIES_RPC_NAME, {}, { timeoutMs: 3_000 });
          const parsed = dshClearBreakerCapabilitiesSchema.safeParse(raw);
          supported = parsed.success && parsed.data.clearBreakerBySupplier === true;
        } catch {
          // Old/v0.9.18 dsh-orchestrator has no get-capabilities RPC: unsupported, never fall back to {}.
          // Cache the negative result only for the bounded TTL; reconnect and TTL expiry force a re-probe.
          supported = false;
        }
        rt.breakerCapabilities.set(target.serverId, { supported, checkedAt: nowFn() });
      }
      if (!supported) {
        markManual(target.serverId, target.label, supplierId);
        logThrottled(`breaker-manual:${target.serverId}:${supplierId}`, `[dsh-policy] host ${target.serverId} uses legacy dsh-orchestrator without clear-by-supplier; breaker for ${supplierId} requires manual clearing`);
        return;
      }
      try {
        await options.hostFactsReader.invoke(target.serverId, DSH_FACTS_PLUGIN_ID, DSH_CLEAR_BREAKER_RPC_NAME, { supplierId }, { timeoutMs: 3_000 });
        clearManual(target.serverId, supplierId);
      } catch {
        // R2-S2: a supported host can fail transiently (write error/network). Invalidate its cached
        // capability so the next recovery re-probes for an in-place upgrade/restart, and surface the
        // unresolved breaker in the policy view instead of relying on a vague future retry.
        rt.breakerCapabilities.delete(target.serverId);
        markManual(target.serverId, target.label, supplierId);
        logThrottled(`breaker-clear-failed:${target.serverId}:${supplierId}`, `[dsh-policy] targeted breaker clear failed on host ${target.serverId} for ${supplierId}; entered manual-clear fallback and invalidated capability cache for the next recovery`);
      }
    });
  };

  rt.clearBreakers = clearBreakers;
}
