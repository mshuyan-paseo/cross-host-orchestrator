import type { PaseoApi, PollTarget } from "./dsh-policy-service.ts";
import type { DshPolicyRuntime } from "./dsh-policy-runtime.ts";
// R200 A3 / R2-S2 / R3-S1: targeted breaker clearing with capability handshake, bounded-TTL cache,
// reconnect/failure invalidation, manual-clear fallback diagnostics and bounded background retries.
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
/** After the initial failed placement, at most this many bounded exponential-backoff retries. */
export const BREAKER_CLEAR_MAX_RETRIES = 3;
/** First retry delay; subsequent delays double (30s → 60s → 120s). */
export const BREAKER_CLEAR_RETRY_BASE_MS = 30_000;

function retryDelay(retriesAlreadyMade: number): number {
  return BREAKER_CLEAR_RETRY_BASE_MS * 2 ** Math.max(0, Math.min(retriesAlreadyMade, BREAKER_CLEAR_MAX_RETRIES - 1));
}

export function installBreaker(rt: DshPolicyRuntime): void {
  const { options, nowFn, logThrottled, isAuthority } = rt;

  const ensureEntry = (serverId: string, label: string) => {
    let entry = rt.manualClearHosts.get(serverId);
    if (!entry) {
      entry = { label, suppliers: new Set<string>(), failures: new Map() };
      rt.manualClearHosts.set(serverId, entry);
    }
    entry.label = label;
    return entry;
  };
  /** Legacy/unsupported host: manual-only, never eligible for targeted clear retries or `{}`. */
  const markUnsupported = (serverId: string, label: string, supplierId: string): void => {
    const entry = ensureEntry(serverId, label);
    entry.suppliers.add(supplierId);
    entry.failures.delete(supplierId);
  };
  /** Supported plugin accepted the handshake but the targeted clear call failed: record bounded retry state. */
  const markFailure = (serverId: string, label: string, supplierId: string, failedAt: number): void => {
    const entry = ensureEntry(serverId, label);
    entry.suppliers.add(supplierId);
    entry.failures.set(supplierId, { failedAt, attempts: 1, nextRetryAt: failedAt + retryDelay(0) });
  };
  const clearManual = (serverId: string, supplierId: string): void => {
    const entry = rt.manualClearHosts.get(serverId);
    if (!entry) return;
    entry.suppliers.delete(supplierId);
    entry.failures.delete(supplierId);
    if (entry.suppliers.size === 0) rt.manualClearHosts.delete(serverId);
  };

  /** Read fresh capabilities when absent/expired; a negative answer is cached only for the TTL. */
  const resolveCapability = async (target: PollTarget): Promise<boolean> => {
    const now = nowFn();
    const cached = rt.breakerCapabilities.get(target.serverId);
    if (cached && now - cached.checkedAt < rt.breakerCapabilityTtlMs) return cached.supported;
    let supported = false;
    try {
      const raw = await options.hostFactsReader.invoke(target.serverId, DSH_FACTS_PLUGIN_ID, DSH_GET_CAPABILITIES_RPC_NAME, {}, { timeoutMs: 3_000 });
      const parsed = dshClearBreakerCapabilitiesSchema.safeParse(raw);
      supported = parsed.success && parsed.data.clearBreakerBySupplier === true;
    } catch {
      // Old/v0.9.18 dsh-orchestrator has no get-capabilities RPC: unsupported, never fall back to {}.
      supported = false;
    }
    rt.breakerCapabilities.set(target.serverId, { supported, checkedAt: nowFn() });
    return supported;
  };

  const invokeTargetedClear = async (serverId: string, supplierId: string): Promise<void> => {
    await options.hostFactsReader.invoke(serverId, DSH_FACTS_PLUGIN_ID, DSH_CLEAR_BREAKER_RPC_NAME, { supplierId }, { timeoutMs: 3_000 });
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
      const supported = await resolveCapability(target);
      if (!supported) {
        markUnsupported(target.serverId, target.label, supplierId);
        logThrottled(`breaker-manual:${target.serverId}:${supplierId}`, `[dsh-policy] host ${target.serverId} uses legacy dsh-orchestrator without clear-by-supplier; breaker for ${supplierId} requires manual clearing`);
        return;
      }
      const failedAt = nowFn();
      try {
        await invokeTargetedClear(target.serverId, supplierId);
        clearManual(target.serverId, supplierId);
      } catch {
        // R2-S2/R3-S1: supported host clear failure invalidates its cached capability, surfaces the
        // unresolved breaker in the policy view, and schedules bounded exponential-backoff retries.
        rt.breakerCapabilities.delete(target.serverId);
        markFailure(target.serverId, target.label, supplierId, failedAt);
        const entry = rt.manualClearHosts.get(target.serverId)?.failures.get(supplierId);
        logThrottled(`breaker-clear-failed:${target.serverId}:${supplierId}:${failedAt}`, `[dsh-policy] targeted breaker clear failed on host ${target.serverId} for ${supplierId}; entered manual-clear fallback with bounded retry attempt 1/${BREAKER_CLEAR_MAX_RETRIES + 1} at ${entry?.nextRetryAt ?? failedAt}`);
      }
    });
  };

  /**
   * R3-S1: called by the existing reconcile tick (no independent timer). Only supported-host
   * failure records are present in `failures`; legacy/unsupported suppliers are never targeted.
   * A due record first consults capability cache: cached negative results suppress all RPC until
   * TTL expiry; reconnect clears the cache so the next due tick re-probes immediately.
   */
  const retryManualBreakerClears = async (api: PaseoApi, now: number, resolvedTargets?: readonly PollTarget[]): Promise<void> => {
    if (options.clearBreakers || !isAuthority()) return;
    const targets = resolvedTargets ?? (await rt.resolvePollTargets(api))?.targets;
    if (!targets) return;
    const work: Array<{ target: PollTarget; supplierId: string }> = [];
    for (const target of targets) {
      if (!target.online) continue;
      const entry = rt.manualClearHosts.get(target.serverId);
      if (!entry || entry.failures.size === 0) continue;
      for (const [supplierId, state] of entry.failures) {
        if (state.nextRetryAt !== null && now >= state.nextRetryAt) work.push({ target, supplierId });
      }
    }
    if (work.length === 0) return;
    await runBounded(work, 4, async ({ target, supplierId }) => {
      const dueState = rt.manualClearHosts.get(target.serverId)?.failures.get(supplierId);
      if (!dueState || dueState.nextRetryAt === null || now < dueState.nextRetryAt) return;
      const supported = await resolveCapability(target);
      // Unsupported: consume no retry and send nothing (in particular never `{}`). The negative
      // cache is respected until TTL expiry or reconnect invalidation makes this check probe again.
      if (!supported) return;
      // Re-read after the async capability probe: a concurrent recovery may already have cleared it.
      const entry = rt.manualClearHosts.get(target.serverId);
      const current = entry?.failures.get(supplierId);
      if (!entry || !current || !entry.suppliers.has(supplierId) || current.nextRetryAt === null) return;
      current.attempts += 1;
      try {
        await invokeTargetedClear(target.serverId, supplierId);
        clearManual(target.serverId, supplierId);
        logThrottled(`breaker-retry-cleared:${target.serverId}:${supplierId}:${current.attempts}`, `[dsh-policy] targeted breaker clear retry succeeded on host ${target.serverId} for ${supplierId} after ${current.attempts - 1} retry attempt(s); manual-clear marker removed`);
      } catch {
        rt.breakerCapabilities.delete(target.serverId);
        const retriesMade = current.attempts - 1;
        if (retriesMade >= BREAKER_CLEAR_MAX_RETRIES) {
          current.nextRetryAt = null;
          logThrottled(`breaker-retry-exhausted:${target.serverId}:${supplierId}`, `[dsh-policy] targeted breaker clear retries exhausted on host ${target.serverId} for ${supplierId} after ${retriesMade} retries (${current.attempts} total attempts); manual-clear hint retained and no further retries scheduled`);
        } else {
          current.nextRetryAt = now + retryDelay(retriesMade);
          logThrottled(`breaker-retry-failed:${target.serverId}:${supplierId}:${current.attempts}`, `[dsh-policy] targeted breaker clear retry ${retriesMade}/${BREAKER_CLEAR_MAX_RETRIES} failed on host ${target.serverId} for ${supplierId}; next retry scheduled at ${current.nextRetryAt}`);
        }
      }
    });
  };

  rt.clearBreakers = clearBreakers;
  rt.retryManualBreakerClears = retryManualBreakerClears;
}
