import type { HostFactsStatus, PaseoApi, PollTarget } from "./dsh-policy-service.ts";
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
  DSH_POLICY_MAX_SUPPLIERS,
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
import { POLL_DIRECTORY_TIMEOUT_MS, runBounded, sanitizeLabel, withTimeout } from "./dsh-policy-ag-scan.ts";

export function installFacts(rt: DshPolicyRuntime): void {
  const { options, nowFn, log, logThrottled, isAuthority } = rt;
  const resolvePollTargets = async (api: PaseoApi): Promise<{ selfId: string; targets: PollTarget[] } | null> => {
    let directory: Awaited<ReturnType<PaseoApi["hosts"]["list"]>>;
    try {
      directory = await withTimeout(Promise.resolve().then(() => api.hosts.list()), POLL_DIRECTORY_TIMEOUT_MS, "host directory timeout");
    } catch {
      return null;
    }
    const selfId = typeof directory?.self?.serverId === "string" ? directory.self.serverId.trim() : "";
    const onlineById = new Map<string, boolean>();
    for (const item of directory?.hosts ?? []) {
      if (typeof item?.serverId !== "string" || item.serverId.length === 0) continue;
      onlineById.set(item.serverId, item.enabled === true && item.status === "online");
    }
    const settings = options.getSettings();
    const configured = Array.isArray(settings?.targetHosts) ? settings.targetHosts : [];
    const targets: PollTarget[] = [];
    const seen = new Set<string>();
    const configuredLabel = new Map<string, string>();
    for (const item of configured) {
      const id = typeof item?.serverId === "string" ? item.serverId.trim() : "";
      if (!id) continue;
      configuredLabel.set(id, sanitizeLabel(item.label, id));
    }
    if (selfId) {
      targets.push({ serverId: selfId, label: configuredLabel.get(selfId) ?? "本机", online: true });
      seen.add(selfId);
    }
    for (const item of configured) {
      const id = typeof item?.serverId === "string" ? item.serverId.trim() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const online = id === selfId || onlineById.get(id) === true;
      targets.push({ serverId: id, label: sanitizeLabel(item.label, id), online });
    }
    return { selfId, targets };
  };

  /**
   * A1: push + ack + reconcile. Each worker has an in-memory ackedTuple. Only accepted:true with
   * revision >= sent counts as delivered; failures retry with exponential backoff capped at 60s.
   */
  const refreshFacts = async (apiArg?: PaseoApi | null): Promise<void> => {
    const api = apiArg ?? rt.paseo;
    if (!api || rt.disposed || !isAuthority()) return;
    if (rt.factsInFlight) return rt.factsInFlight;
    const run = (async () => {
      try {
        const resolved = await resolvePollTargets(api);
        if (!resolved || rt.disposed) return;
        const online = resolved.targets.filter((target) => target.online);
        const results: Array<{ target: PollTarget; ok: boolean; facts?: ReturnType<typeof dshSupplierFailureFactsSchema.parse> }> = new Array(online.length);
        await runBounded(online, 4, async (target, index) => {
          try {
            const raw = await options.hostFactsReader.invoke(target.serverId, DSH_FACTS_PLUGIN_ID, DSH_FACTS_RPC_NAME, {}, { timeoutMs: DSH_POLICY_FACTS_TIMEOUT_MS });
            const parsed = dshSupplierFailureFactsSchema.safeParse(raw);
            results[index] = parsed.success ? { target, ok: true, facts: parsed.data } : { target, ok: false };
          } catch {
            results[index] = { target, ok: false };
          }
        });
        if (rt.disposed) return;
        const now = nowFn();
        const nextStatuses = new Map<string, HostFactsStatus>();
        let anyDirty = false;
        let anyPolicyChanged = false;
        const candidate = clonePolicyDocument(rt.authority);
        const policyChangedKeys: string[] = [];
        for (const result of results) {
          if (!result) continue;
          const { target } = result;
          if (!result.ok || !result.facts) {
            const everReported = rt.hostStatuses.get(target.serverId)?.everReported === true;
            nextStatuses.set(target.serverId, {
              serverId: target.serverId,
              label: target.label,
              status: "unavailable",
              lastOkAt: rt.hostStatuses.get(target.serverId)?.lastOkAt ?? null,
              everReported,
            });
            // Never-installed / legacy hosts are normal (cage has no dsh-orchestrator); only a host
            // that previously reported facts and now fails is worth a throttled diagnostic line.
            if (everReported) {
              logThrottled(`facts-unavailable:${target.serverId}`, `[dsh-policy] previously healthy DSH facts host is unreachable: ${target.serverId}`);
            }
            continue;
          }
          if (rt.hostStatuses.get(target.serverId)?.status === "unavailable" && rt.hostStatuses.get(target.serverId)?.everReported === true) {
            logThrottled(`facts-recovered:${target.serverId}`, `[dsh-policy] previously unreachable DSH facts host recovered: ${target.serverId}`);
          }
          nextStatuses.set(target.serverId, { serverId: target.serverId, label: target.label, status: "ok", lastOkAt: now, everReported: true });
          // This host's fresh answer supersedes its previous supplier membership.
          for (const entry of rt.factsCache.values()) entry.hostKeys.delete(target.serverId);
          for (const row of result.facts.suppliers) {
            const key = canonicalSupplierId(row.canonicalSupplierId || row.supplierId);
            if (!key) continue;
            const cached = rt.factsCache.get(key);
            if (!cached && !Object.prototype.hasOwnProperty.call(candidate.suppliers, key)) {
              // S10: the authority/mirror schema accepts at most 64 suppliers. Enforce the same cap
              // while aggregating real facts (including records carried over across a restart).
              const occupied = new Set<string>([...Object.keys(candidate.suppliers), ...rt.factsCache.keys()]);
              if (occupied.size >= DSH_POLICY_MAX_SUPPLIERS) {
                logThrottled("facts-supplier-limit", `[dsh-policy] supplier limit ${DSH_POLICY_MAX_SUPPLIERS} reached; ignoring additional DSH supplier facts`);
                continue;
              }
            }
            // A3: durable-for-process history; membership is removed from factsCache on later answers,
            // but "ever reported this supplier" remains true for targeted breaker clearing.
            const everHosts = rt.everReportedSupplierHosts.get(key) ?? new Set<string>();
            everHosts.add(target.serverId);
            rt.everReportedSupplierHosts.set(key, everHosts);
            if (cached) {
              cached.supplierId = row.supplierId || cached.supplierId;
              if (row.lastSuccessAt !== null && Number.isFinite(row.lastSuccessAt)) {
                cached.lastSuccessAt = cached.lastSuccessAt === null ? row.lastSuccessAt : Math.max(cached.lastSuccessAt, row.lastSuccessAt);
              }
              cached.activeFailure = row.activeFailure;
              cached.hostKeys.add(target.serverId);
            } else {
              rt.factsCache.set(key, {
                supplierId: row.supplierId || key,
                lastSuccessAt: row.lastSuccessAt,
                activeFailure: row.activeFailure,
                hostKeys: new Set([target.serverId]),
              });
            }
            const reduced = reduceSupplierFactsObservation(
              candidate.suppliers[key],
              {
                hostKey: target.serverId,
                canonicalSupplierId: key,
                supplierId: row.supplierId || key,
                lastSuccessAt: row.lastSuccessAt,
                activeFailure: row.activeFailure,
              },
              now,
            );
            if (reduced.dirty) {
              candidate.suppliers[key] = reduced.record;
              anyDirty = true;
              if (reduced.policyChanged) {
                anyPolicyChanged = true;
                policyChangedKeys.push(key);
              }
            }
          }
        }
        rt.hostStatuses = nextStatuses;
        rt.lastRefreshedAt = now;
        if (anyDirty) {
          candidate.updatedAt = now;
          if (anyPolicyChanged) candidate.revision += 1;
          if (rt.commitAuthority(candidate)) {
            for (const key of policyChangedKeys) rt.bumpTransition(key);
            if (anyPolicyChanged) await rt.broadcastAuthority(api);
          }
        }
      } catch {
        logThrottled("refresh-failed", "[dsh-policy] DSH facts refresh failed; keeping the last authoritative policy");
      } finally {
        rt.factsInFlight = null;
      }
    })();
    rt.factsInFlight = run;
    return run;
  };

  const refreshHotPath = async (apiArg?: PaseoApi | null): Promise<void> => {
    const api = apiArg ?? rt.paseo;
    if (!api || rt.disposed || !isAuthority()) return;
    await Promise.allSettled([rt.refreshFacts(api), rt.refreshAgInventory(api)]);
  };

rt.resolvePollTargets = resolvePollTargets;
rt.refreshFacts = refreshFacts;
rt.refreshHotPath = refreshHotPath;
}
