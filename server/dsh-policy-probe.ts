import type { DshPolicySupplierRecord, DshSupplierHealthProbeResult } from "../shared/dsh-policy.ts";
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
  isDshProbeResultConsistent,
  markSupplierAvailable,
  parseDshManagedProvider,
  reduceSupplierFactsObservation,
  shouldAcceptMirror,
  type DshPolicyActionInput,
} from "../shared/dsh-policy.ts";
import { HOLD_LEASE_MS } from "./dsh-policy-ag-scan.ts";

export function installProbe(rt: DshPolicyRuntime): void {
  const { options, nowFn, log, logThrottled, isAuthority } = rt;
  const scheduleInconclusiveRetry = (canonical: string, now: number): boolean => {
    const current = rt.authority.suppliers[canonical];
    if (!current || current.state !== "cooldown") return false;
    const record = JSON.parse(JSON.stringify(current)) as DshPolicySupplierRecord;
    record.holdUntil = null;
    if (now >= (record.until ?? 0)) {
      record.startedAt = now;
      record.until = now + (options.probeIntervalMs ?? 5 * 60_000);
    }
    record.nextProbeAt = now + (options.probeIntervalMs ?? 5 * 60_000);
    const candidate = clonePolicyDocument(rt.authority);
    candidate.suppliers[canonical] = record;
    candidate.updatedAt = now;
    candidate.revision += 1;
    if (!rt.commitAuthority(candidate)) return false;
    rt.bumpTransition(canonical);
    return true;
  };

  const pickProbeHost = async (canonical: string, api: PaseoApi): Promise<string | null> => {
    const resolved = await rt.resolvePollTargets(api);
    if (!resolved) return null;
    const known = rt.factsCache.get(canonical)?.hostKeys;
    const candidates = resolved.targets
      .filter((target) => target.online && (known ? known.has(target.serverId) : false))
      .map((target) => target.serverId)
      .sort();
    if (candidates.length === 0) return null;
    const cursor = rt.probeHostCursor.get(canonical) ?? 0;
    const chosen = candidates[cursor % candidates.length];
    rt.probeHostCursor.set(canonical, cursor + 1);
    return chosen;
  };

  const runProbe = async (canonical: string, api: PaseoApi | null, now: number, manual: boolean): Promise<void> => {
    if (rt.disposed || !api) return;
    // M8: reserve both single-flight flags SYNCHRONOUSLY before the first await.
    if (rt.probing.has(canonical) || rt.probeInFlight) return;
    const initial = rt.authority.suppliers[canonical];
    if (!initial || initial.state !== "cooldown") return;
    if (!manual && (initial.nextProbeAt ?? 0) > now) return;
    rt.probeInFlight = true;
    rt.probing.add(canonical);
    const startedGen = rt.bumpTransition(canonical);
    let result: DshSupplierHealthProbeResult | null = null;
    try {
      const hostId = await pickProbeHost(canonical, api);
      if (rt.disposed || !hostId) {
        if (rt.disposed) return;
        if (manual) rt.lastManualProbeAt.delete(canonical);
        // No online host that reported this supplier: bounded cooldown, retry next interval.
        const changed = scheduleInconclusiveRetry(canonical, now);
        if (changed) await rt.broadcastAuthority(api);
        return;
      }
      // A2: probing hold is a bounded, persisted, broadcast lease starting at probe start.
      const probeRecord = rt.authority.suppliers[canonical];
      if (!probeRecord || probeRecord.state !== "cooldown") return;
      const leased = JSON.parse(JSON.stringify(probeRecord)) as DshPolicySupplierRecord;
      leased.holdUntil = now + HOLD_LEASE_MS;
      const leasedCandidate = clonePolicyDocument(rt.authority);
      leasedCandidate.suppliers[canonical] = leased;
      leasedCandidate.updatedAt = now;
      leasedCandidate.revision += 1;
      if (!rt.commitAuthority(leasedCandidate)) return;
      await rt.broadcastAuthority(api);
      const raw = await options.hostFactsReader.invoke(
        hostId,
        DSH_FACTS_PLUGIN_ID,
        DSH_PROBE_RPC_NAME,
        { supplierId: canonical, timeoutMs: DSH_POLICY_PROBE_TIMEOUT_MS },
        { timeoutMs: DSH_POLICY_PROBE_RPC_TIMEOUT_MS },
      );
      const parsed = dshSupplierHealthProbeResultSchema.safeParse(raw);
      if (parsed.success) {
        if (isDshProbeResultConsistent(parsed.data, canonical)) {
          result = parsed.data;
        } else {
          // S7: malformed cross-field results are neither success nor quota evidence. Treat them
          // exactly like an inconclusive probe (bounded retry, never restore/retire on bad data).
          log(`[dsh-policy] inconsistent probe result for supplier ${canonical} ignored as inconclusive: ok=${String(parsed.data.ok)} classification=${parsed.data.classification}`);
        }
      }
    } catch {
      result = null;
    }
    try {
      if (rt.disposed) return;
      const finishedAt = nowFn();
      // M2/M8: any state transition since probe start invalidates this late result.
      if (rt.transitionGen.get(canonical) !== startedGen) {
        log(`[dsh-policy] discarded stale probe result for supplier ${canonical}: transition generation changed`);
        return;
      }
      const current = rt.authority.suppliers[canonical];
      if (!current) return;
      if (!result || result.throttled === true) {
        if (current.state === "cooldown") {
          // Transport/protocol failure keeps the block, never retires and never renews the natural window early.
          if (finishedAt >= (current.until ?? 0)) {
            if (scheduleInconclusiveRetry(canonical, finishedAt)) await rt.broadcastAuthority(api);
          } else {
            // Manual probe inside the original window: release the probe lease, keep original until.
            const cleared = JSON.parse(JSON.stringify(current)) as DshPolicySupplierRecord;
            cleared.holdUntil = null;
            cleared.lastProbeAt = finishedAt;
            cleared.lastProbeClassification = null;
            const clearedCandidate = clonePolicyDocument(rt.authority);
            clearedCandidate.suppliers[canonical] = cleared;
            clearedCandidate.updatedAt = finishedAt;
            clearedCandidate.revision += 1;
            if (!rt.commitAuthority(clearedCandidate)) return;
            rt.bumpTransition(canonical);
            await rt.broadcastAuthority(api);
          }
        }
        return;
      }
      if (result.classification === "available") {
        await rt.onDshAvailable(canonical, finishedAt, manual ? "manual" : "probe", api, { probeResult: result });
        return;
      }
      if (result.classification === "quota_exhausted") {
        const reduced = applyProbeQuotaRetired(current, result, finishedAt);
        rt.probing.delete(canonical);
        if (reduced.changed) {
          const retiredCandidate = clonePolicyDocument(rt.authority);
          retiredCandidate.suppliers[canonical] = reduced.record;
          retiredCandidate.updatedAt = finishedAt;
          retiredCandidate.revision += 1;
          if (!rt.commitAuthority(retiredCandidate)) return;
          rt.bumpTransition(canonical);
          await rt.broadcastAuthority(api);
        }
        return;
      }
      // non_quota / config_error / probe_protocol_error (including HTTP 400) never retire.
      const reduced = applyProbeInconclusive(current, result, finishedAt, options.probeIntervalMs ?? 5 * 60_000);
      if (reduced.changed) {
        const retryCandidate = clonePolicyDocument(rt.authority);
        retryCandidate.suppliers[canonical] = reduced.record;
        retryCandidate.updatedAt = finishedAt;
        retryCandidate.revision += 1;
        if (!rt.commitAuthority(retryCandidate)) return;
        rt.bumpTransition(canonical);
        await rt.broadcastAuthority(api);
      }
    } finally {
      rt.probing.delete(canonical);
      rt.probeInFlight = false;
    }
  };

  const processDueCooldowns = async (api: PaseoApi, now: number): Promise<void> => {
    const cooldownKeys = Object.keys(rt.authority.suppliers).filter((key) => rt.authority.suppliers[key]?.state === "cooldown");
    if (cooldownKeys.length === 0) return;
    const dueKeys = cooldownKeys.filter((key) => {
      const record = rt.authority.suppliers[key];
      if (rt.probing.has(key) || now < (record.until ?? 0)) return false;
      // In-flight probes are skipped above; an uncertainty lease from a partial scan is retried every cycle.
      return true;
    });
    if (dueKeys.length === 0) return;
    let inventory = await rt.refreshAgInventory(api);
    if (!inventory) return;
    for (const key of dueKeys.sort()) {
      if (rt.disposed || rt.probeInFlight || rt.probing.has(key)) continue;
      const record = rt.authority.suppliers[key];
      if (!record || record.state !== "cooldown") continue;
      if (now < (record.until ?? 0)) continue;
      if (!inventory.ok) {
        // M9: never naturally release on partial/incomplete evidence. Hold a bounded lease while retrying next cycle.
        const holdUntil = now + HOLD_LEASE_MS;
        if (record.holdUntil === null || record.holdUntil - now <= HOLD_LEASE_MS / 2) {
          const uncertain = clonePolicyDocument(rt.authority);
          const held = JSON.parse(JSON.stringify(record)) as DshPolicySupplierRecord;
          held.holdUntil = holdUntil;
          uncertain.suppliers[key] = held;
          uncertain.updatedAt = now;
          uncertain.revision += 1;
          if (rt.commitAuthority(uncertain)) await rt.broadcastAuthority(api);
        }
        continue;
      }
      const hasDegradedAg = inventory.sessions.length > 0;
      if (!hasDegradedAg) {
        // M1: natural expiry is an explicit durable transition through the single recovery exit.
        await rt.onDshAvailable(key, now, "natural", api, { inventory });
        continue;
      }
      await runProbe(key, api, now, false);
    }
  };

  /** A2: while a probe is genuinely in flight, each background cycle extends its lease. */
  const renewProbeLeases = async (api: PaseoApi, now: number): Promise<void> => {
    for (const key of [...rt.probing].sort()) {
      const record = rt.authority.suppliers[key];
      if (!record || record.state !== "cooldown") continue;
      const nextHoldUntil = now + HOLD_LEASE_MS;
      if (record.holdUntil !== null && nextHoldUntil <= record.holdUntil + 1_000) continue;
      const renewed = JSON.parse(JSON.stringify(record)) as DshPolicySupplierRecord;
      renewed.holdUntil = nextHoldUntil;
      const renewedCandidate = clonePolicyDocument(rt.authority);
      renewedCandidate.suppliers[key] = renewed;
      renewedCandidate.updatedAt = now;
      renewedCandidate.revision += 1;
      if (!rt.commitAuthority(renewedCandidate)) continue;
      await rt.broadcastAuthority(api);
    }
  };

rt.scheduleInconclusiveRetry = scheduleInconclusiveRetry;
rt.pickProbeHost = pickProbeHost;
rt.runProbe = runProbe;
rt.processDueCooldowns = processDueCooldowns;
rt.renewProbeLeases = renewProbeLeases;
}
