import type { HostFactsStatus, PaseoApi, PollTarget } from "./dsh-policy-service.ts";
import type { DshPolicyRuntime } from "./dsh-policy-runtime.ts";
// Pure extraction from dsh-policy-service.ts (R200 rework #1 stage 2b). Behavior is unchanged.
import {
  DSH_FACTS_PLUGIN_ID,
  DSH_FACTS_RPC_NAME,
  DSH_POLICY_FACTS_TIMEOUT_MS,
  DSH_POLICY_MAX_SUPPLIERS,
  DSH_POLICY_PLUGIN_ABSENT_BACKOFF_MS,
  canonicalSupplierId,
  clonePolicyDocument,
  dshSupplierFailureFactsSchema,
  reduceSupplierFactsObservation,
} from "../shared/dsh-policy.ts";
import { POLL_DIRECTORY_TIMEOUT_MS, runBounded, sanitizeLabel, withTimeout } from "./dsh-policy-ag-scan.ts";

/**
 * R202: transport-level classification only. It recognizes a target that explicitly says the
 * dsh-orchestrator plugin/capability is missing, never generic network, TLS, timeout or transient
 * disconnection errors (those keep the original bounded retry cadence and everReported warnings).
 */
export function isDshOrchestratorAbsentError(error: unknown): boolean {
  const messages: string[] = [];
  const codes: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === "string") {
      messages.push(current);
      break;
    }
    if (typeof current !== "object") break;
    if (seen.has(current)) break;
    seen.add(current);
    const record = current as Record<string, unknown>;
    for (const key of ["message", "userMessage", "detail", "reason", "error"]) {
      if (typeof record[key] === "string") messages.push(record[key] as string);
    }
    for (const key of ["code", "errorCode", "name"]) {
      if (typeof record[key] === "string") codes.push(record[key] as string);
    }
    current = record.cause;
  }
  const codeBlob = codes.join(" ").toUpperCase();
  if (/\b(?:PLUGIN_NOT_AVAILABLE|PLUGIN_NOT_INSTALLED|PLUGIN_NOT_FOUND|PLUGIN_UNAVAILABLE|PLUGIN_DISABLED|PLUGIN_NOT_ENABLED)\b/.test(codeBlob)) {
    return true;
  }
  const text = messages.join("\n");
  if (text.length === 0) return false;
  if (/plugin\s+is\s+not\s+available\s*:\s*["'`]?dsh-orchestrator\b/i.test(text)) return true;
  if (/dsh-orchestrator/i.test(text)) {
    if (/\b(?:plugin|插件)\b[^\n]{0,80}\b(?:not\s+(?:available|installed|enabled|found)|unavailable|disabled|missing)\b/i.test(text)) return true;
    if (/dsh-orchestrator\b[^\n]{0,80}\b(?:not\s+(?:available|installed|enabled|found)|unavailable|disabled|missing)\b/i.test(text)) return true;
    if (/(?:未安装|未启用|不可用|未找到)/.test(text)) return true;
  }
  if (/^plugin\s+is\s+not\s+available\s*$/i.test(text.trim())) return true;
  // Older dsh-orchestrator builds without the facts RPC: deterministic capability absence, not a blip.
  if (/unknown\s+(?:rpc\s+)?method\b[^\n]*get-supplier-failure-facts/i.test(text)) return true;
  if (/get-supplier-failure-facts[^\n]{0,80}\b(?:unknown|not\s+found|not\s+supported|unsupported)\b/i.test(text)) return true;
  return false;
}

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

  const configuredAbsentBackoffMs = Number(options.pluginAbsentBackoffMs);
  const absentBackoffMs = Number.isFinite(configuredAbsentBackoffMs) && configuredAbsentBackoffMs > 0
    ? configuredAbsentBackoffMs
    : DSH_POLICY_PLUGIN_ABSENT_BACKOFF_MS;
  /** R202: serverId -> cooldown expiry for never-successful hosts explicitly lacking dsh-orchestrator. */
  const absentProbeBackoff = new Map<string, { until: number }>();
  let factsInFlightManual = false;

  const resetFactsProbeBackoff = (): void => {
    absentProbeBackoff.clear();
    // Settings changed: let the very next background tick run its normal refresh immediately.
    rt.lastFactsAttemptAt = 0;
  };

  /**
   * A1: push + ack + reconcile. Each worker has an in-memory ackedTuple. Only accepted:true with
   * revision >= sent counts as delivered; failures retry with exponential backoff capped at 60s.
   * R202: never-successful hosts that explicitly lack dsh-orchestrator enter a long cooldown;
   * manual policy-page refreshes bypass it for one pass, and settings changes clear it.
   */
  const refreshFacts = async (apiArg?: PaseoApi | null, refreshOptions: { manual?: boolean } = {}): Promise<void> => {
    const api = apiArg ?? rt.paseo;
    if (!api || rt.disposed || !isAuthority()) return;
    const manual = refreshOptions?.manual === true;
    if (rt.factsInFlight) {
      if (!manual || factsInFlightManual) return rt.factsInFlight;
      // A manual refresh arrived while a background pass (which may skip cooling-down hosts) is
      // in flight: let it settle, then run one fresh manual pass instead of joining a skipped scan.
      try { await rt.factsInFlight; } catch { /* background pass already handled its own failure */ }
      if (rt.disposed) return;
      if (rt.factsInFlight && factsInFlightManual) return rt.factsInFlight;
    }
    let run: Promise<void> = Promise.resolve();
    run = (async () => {
      try {
        const resolved = await resolvePollTargets(api);
        if (!resolved || rt.disposed) return;
        const nowAtStart = nowFn();
        const online = resolved.targets.filter((target) => target.online);
        // Drop cooldowns for hosts that are no longer online targets: if they come back online
        // later, probe them once immediately instead of hiding behind an old cooldown.
        for (const serverId of [...absentProbeBackoff.keys()]) {
          if (!online.some((target) => target.serverId === serverId)) absentProbeBackoff.delete(serverId);
        }
        // Skipped hosts stay visible in the authoritative view with their previous status record.
        const carriedStatuses = new Map<string, HostFactsStatus>();
        const toProbe: PollTarget[] = [];
        for (const target of online) {
          const previous = rt.hostStatuses.get(target.serverId);
          const everReported = previous?.everReported === true;
          const cooldown = absentProbeBackoff.get(target.serverId);
          if (!manual && !everReported && cooldown && nowAtStart < cooldown.until) {
            carriedStatuses.set(target.serverId, previous
              ? { ...previous, label: target.label }
              : { serverId: target.serverId, label: target.label, status: "unavailable", lastOkAt: null, everReported: false });
            continue;
          }
          toProbe.push(target);
        }
        const results: Array<{ target: PollTarget; ok: boolean; facts?: ReturnType<typeof dshSupplierFailureFactsSchema.parse>; absent?: boolean }> = new Array(toProbe.length);
        await runBounded(toProbe, 4, async (target, index) => {
          try {
            const raw = await options.hostFactsReader.invoke(target.serverId, DSH_FACTS_PLUGIN_ID, DSH_FACTS_RPC_NAME, {}, { timeoutMs: DSH_POLICY_FACTS_TIMEOUT_MS });
            const parsed = dshSupplierFailureFactsSchema.safeParse(raw);
            results[index] = parsed.success ? { target, ok: true, facts: parsed.data } : { target, ok: false };
          } catch (error) {
            results[index] = { target, ok: false, absent: isDshOrchestratorAbsentError(error) };
          }
        });
        if (rt.disposed) return;
        const now = nowFn();
        const nextStatuses = new Map<string, HostFactsStatus>(carriedStatuses);
        let anyDirty = false;
        let anyPolicyChanged = false;
        const candidate = clonePolicyDocument(rt.authority);
        const policyChangedKeys: string[] = [];
        for (const result of results) {
          if (!result) continue;
          const { target } = result;
          const previous = rt.hostStatuses.get(target.serverId);
          if (!result.ok || !result.facts) {
            const everReported = previous?.everReported === true;
            if (result.absent === true && !everReported) {
              // Never reported + explicitly missing plugin/capability: long cooldown, no log spam.
              absentProbeBackoff.set(target.serverId, { until: now + absentBackoffMs });
            } else {
              // Network/timeout/transient failures and previously healthy hosts stay on the normal cadence.
              absentProbeBackoff.delete(target.serverId);
            }
            nextStatuses.set(target.serverId, {
              serverId: target.serverId,
              label: target.label,
              status: "unavailable",
              lastOkAt: previous?.lastOkAt ?? null,
              everReported,
            });
            // Never-installed / legacy hosts are normal (cage has no dsh-orchestrator); only a host
            // that previously reported facts and now fails is worth a throttled diagnostic line.
            if (everReported) {
              logThrottled(`facts-unavailable:${target.serverId}`, `[dsh-policy] previously healthy DSH facts host is unreachable: ${target.serverId}`);
            }
            continue;
          }
          absentProbeBackoff.delete(target.serverId);
          if (previous?.status === "unavailable" && previous?.everReported === true) {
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
        if (rt.factsInFlight === run) {
          rt.factsInFlight = null;
          factsInFlightManual = false;
        }
      }
    })();
    rt.factsInFlight = run;
    factsInFlightManual = manual;
    return run;
  };

  const refreshHotPath = async (apiArg?: PaseoApi | null): Promise<void> => {
    const api = apiArg ?? rt.paseo;
    if (!api || rt.disposed || !isAuthority()) return;
    await Promise.allSettled([rt.refreshFacts(api), rt.refreshAgInventory(api)]);
  };

rt.resolvePollTargets = resolvePollTargets;
rt.refreshFacts = refreshFacts;
rt.resetFactsProbeBackoff = resetFactsProbeBackoff;
rt.refreshHotPath = refreshHotPath;
}
