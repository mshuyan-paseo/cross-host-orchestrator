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
 * Rework #1 (M2): classification is anchored to the innermost original error. Outer wrapper
 * context (e.g. "dsh-orchestrator facts probe failed: ..."), other plugin identities and generic
 * PLUGIN_* codes alone can never turn a transient/foreign-plugin failure into a long cooldown.
 */
const DSH_ORCHESTRATOR_ID = "dsh-orchestrator";
const DSH_ABSENT_CODE_RE = /\b(?:PLUGIN_NOT_AVAILABLE|PLUGIN_NOT_INSTALLED|PLUGIN_NOT_FOUND|PLUGIN_UNAVAILABLE|PLUGIN_DISABLED|PLUGIN_NOT_ENABLED)\b/;
// Rework #2 M1: transient/overload/startup wording always wins (never a long absent-plugin cooldown).
const TRANSIENT_TRANSPORT_RE = /\b(?:timeout|timed\s*out|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|closed|unreachable|hang(?:ing)?\s*up|socket|websocket|disconnected|abort(?:ed)?|cancel(?:led|ed)?|temporarily|overload(?:ed|ing)?|rate[\s_-]*limit(?:ed|ing)?|still[\s-]+starting|starting(?:[\s-]+up)?|not\s+ready(?:\s+yet)?|retry[\s-]+later|too\s+many\s+requests|(?:429|502|503|504)|network\s+(?:down|error|unreachable|timeout)|connection\s+(?:reset|refused|closed|lost))\b/i;
/** Hyphenated status words are absence predicates, never foreign plugin IDs. */
const STATUS_KEBAB_RE = /^(?:plugin-)?(?:not-(?:available|installed|enabled|found|present|ready)|unavailable|disabled|missing)$/i;
/** Auxiliary/copula/stop words must never be mistaken for a plugin identity. */
const AUXILIARY_PLUGIN_TOKENS = new Set([
  "is", "was", "are", "were", "be", "been", "being", "has", "have", "had", "do", "does", "did",
  "not", "no", "still", "temporarily", "currently", "already", "yet", "the", "a", "an", "this", "that",
  "these", "those", "its", "our", "your", "their", "plugin", "plugins",
]);

/** Normalize hyphenated status words such as not-installed/plugin-not-installed to plain predicates. */
function normalizeStatusCompounds(text: string): string {
  return text
    .replace(/\bplugin-not-(available|installed|enabled|found|present|ready)\b/gi, "plugin not $1")
    .replace(/\bplugin-(unavailable|disabled|missing)\b/gi, "plugin $1")
    .replace(/\bnot-(available|installed|enabled|found|present|ready)\b/gi, "not $1");
}

function errorLayers(error: unknown): Array<{ texts: string[]; codes: string[] }> {
  const layers: Array<{ texts: string[]; codes: string[] }> = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === "string") {
      layers.push({ texts: [current], codes: [] });
      break;
    }
    if (typeof current !== "object") break;
    if (seen.has(current)) break;
    seen.add(current);
    const record = current as Record<string, unknown>;
    const texts: string[] = [];
    for (const key of ["message", "userMessage", "detail", "reason", "error"]) {
      if (typeof record[key] === "string" && (record[key] as string).trim().length > 0) texts.push(record[key] as string);
    }
    const codes: string[] = [];
    for (const key of ["code", "errorCode", "name"]) {
      if (typeof record[key] === "string" && (record[key] as string).trim().length > 0) codes.push(record[key] as string);
    }
    layers.push({ texts, codes });
    current = record.cause;
  }
  return layers;
}

/** Strip outer error labels and "... failed: " wrappers so only the original inner error remains. */
function innermostMessageText(raw: string): string {
  let text = raw.trim();
  for (let i = 0; i < 4; i += 1) {
    const before = text;
    text = text.replace(/^[A-Za-z_$][\w$]*(?:Error|Exception)\s*:\s*/i, "").trim();
    const separators = [...text.matchAll(/\bfailed\s*:\s*/gi)];
    if (separators.length > 0) {
      const last = separators[separators.length - 1];
      text = text.slice((last.index ?? 0) + last[0].length).trim();
    }
    if (text === before) break;
  }
  return text;
}

export function isDshOrchestratorAbsentError(error: unknown): boolean {
  const layers = errorLayers(error);
  if (layers.length === 0) return false;
  // Innermost layer with an original message is authoritative; outer wrapper text is ignored.
  const originalLayer = [...layers].reverse().find((layer) => layer.texts.length > 0) ?? layers[layers.length - 1];
  const rawOriginal = originalLayer.texts[0] ?? "";
  const original = innermostMessageText(rawOriginal);
  if (original.length === 0) return false;
  // Rework #2 M1: transient/overload/startup wording disqualifies first, even when dsh-orchestrator
  // is named or a generic PLUGIN_* code is attached.
  if (TRANSIENT_TRANSPORT_RE.test(original)) return false;
  // If the innermost error explicitly names any other plugin-looking identity (kebab-case id such
  // as session-workbench), it is pointing at a foreign plugin even if dsh-orchestrator also appears.
  // Hyphenated status words (not-installed/plugin-not-installed) are explicitly not plugin IDs.
  const foreignPluginToken = [...original.matchAll(/\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/gi)]
    .map((match) => match[0].toLowerCase())
    .find((token) => !(
      token === DSH_ORCHESTRATOR_ID
      || token.startsWith(`${DSH_ORCHESTRATOR_ID}.`)
      || token.includes("get-supplier-failure-facts")
      || STATUS_KEBAB_RE.test(token)
    ));
  if (foreignPluginToken) return false;
  const matchText = normalizeStatusCompounds(original);
  const isUsablePluginId = (value: string): boolean => value.length > 0 && !AUXILIARY_PLUGIN_TOKENS.has(value.toLowerCase());
  const isDshId = (value: string): boolean => {
    const id = value.toLowerCase();
    return id === DSH_ORCHESTRATOR_ID || id.startsWith(`${DSH_ORCHESTRATOR_ID}.`);
  };
  const hasDshIdentity = /\bdsh-orchestrator\b/i.test(matchText);

  // Explicit daemon phrases that name a plugin: the named identity decides true/false.
  const explicitUnavailable = /plugin\s+is\s+not\s+available\s*:\s*["'`]?([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)/i.exec(matchText);
  if (explicitUnavailable) return isUsablePluginId(explicitUnavailable[1]) && isDshId(explicitUnavailable[1]);
  const absencePredicate = "(?:not\\s+(?:available|installed|enabled|found|present|ready)|unavailable|disabled|missing)";
  const copula = "(?:(?:is|was|are|were|has\\s+been|have\\s+been)\\s+)?";
  // Rework #2 M1: check "<plugin-id> plugin ... absent" first and never treat copula/aux words as IDs.
  const pluginFirstAbsent = new RegExp(`\\b([A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*)\\s+plugin\\s+${copula}${absencePredicate}\\b`, "i").exec(matchText);
  if (pluginFirstAbsent && isUsablePluginId(pluginFirstAbsent[1])) return isDshId(pluginFirstAbsent[1]);
  const namedPluginAbsent = new RegExp(`\\bplugin\\s+["'\`]?([A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*)["'\`]?\\s+${copula}${absencePredicate}\\b`, "i").exec(matchText);
  if (namedPluginAbsent && isUsablePluginId(namedPluginAbsent[1])) return isDshId(namedPluginAbsent[1]);

  // Anchored dsh-orchestrator absence/disabled statements. A plain colon ends the no-colon anchor so
  // wrapper context such as "dsh-orchestrator probe error: <other failure>" can never borrow the
  // name; the dedicated colon form only accepts an absence predicate directly after the colon.
  const dshAbsenceNoColon = /\bdsh-orchestrator\b[^:\n]{0,100}?\b(?:not\s+(?:available|installed|enabled|found|present|ready)|unavailable|disabled|missing)\b/i.test(matchText);
  const dshAbsenceColon = /\bdsh-orchestrator\s*:\s*(?:(?:the\s+)?plugin\s+)?(?:(?:is|was|has\s+been)\s+)?(?:not\s+(?:available|installed|enabled|found|present|ready)|unavailable|disabled|missing)\b/i.test(matchText);
  const dshAbsenceChinese = /\bdsh-orchestrator\b[^:\n]{0,60}(?:未安装|未启用|不可用|未找到|被停用)/.test(matchText);
  const anchoredDshAbsence = hasDshIdentity && (dshAbsenceNoColon || dshAbsenceColon || dshAbsenceChinese);
  if (anchoredDshAbsence) return true;

  // Older dsh-orchestrator builds without the known facts RPC: deterministic capability absence.
  const factsMethod = /(?:^|[^A-Za-z0-9_-])(?:dsh-orchestrator\.)?get-supplier-failure-facts\b/i;
  if (factsMethod.test(matchText)) {
    if (/\bunknown\s+(?:(?:rpc\s+)?method|rpc)\b[^\n]{0,120}?(?:dsh-orchestrator\.)?get-supplier-failure-facts\b/i.test(matchText)) return true;
    if (/\bmethod\s+(?:not\s+found|does\s+not\s+exist|missing|unknown)\b[^\n]{0,120}?(?:dsh-orchestrator\.)?get-supplier-failure-facts\b/i.test(matchText)) return true;
    if (/(?:dsh-orchestrator\.)?get-supplier-failure-facts\b[^\n]{0,120}?\b(?:unknown|not\s+found|not\s+supported|unsupported|does\s+not\s+exist|missing|not\s+implemented)\b/i.test(matchText)) return true;
  }

  // Rework #2 M1: generic PLUGIN_* codes never establish absence by themselves; they are accepted
  // only alongside an anchored dsh-orchestrator explicit absence predicate in the original text.
  const codeBlob = layers.flatMap((layer) => layer.codes).join(" ").toUpperCase();
  if (DSH_ABSENT_CODE_RE.test(codeBlob) && anchoredDshAbsence) return true;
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
  /** Rework #1 M1: monotonic reset generation invalidates any stale in-flight probe commit. */
  let resetEpoch = 0;
  /** Rework #2 S1: monotonic pass order so a delayed older background pass cannot overwrite a newer manual commit. */
  let passSeq = 0;
  let latestCommittedPassSeq = 0;

  const resetFactsProbeBackoff = (): void => {
    resetEpoch += 1;
    absentProbeBackoff.clear();
    // Settings changed: let the very next background tick run its normal refresh immediately.
    rt.lastFactsAttemptAt = 0;
    // Detach a probe started under the old generation so the very next pass starts immediately;
    // the old run's finally/commit guards use identity + captured epoch and cannot clear/overwrite it.
    rt.factsInFlight = null;
    factsInFlightManual = false;
  };

  /**
   * A1: push + ack + reconcile. Each worker has an in-memory ackedTuple. Only accepted:true with
   * revision >= sent counts as delivered; failures retry with exponential backoff capped at 60s.
   * R202: never-successful hosts that explicitly lack dsh-orchestrator enter a long cooldown;
   * manual policy-page refreshes bypass it for one pass, and settings changes clear it.
   */
  const refreshFacts = async (apiArg?: PaseoApi | null, refreshOptions: { manual?: boolean } = {}): Promise<void> => {
    const api = apiArg ?? rt.servicePaseo();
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
    const myResetEpoch = resetEpoch;
    const myPassSeq = ++passSeq;
    run = (async () => {
      try {
        const resolved = await resolvePollTargets(api);
        if (!resolved || rt.disposed || resetEpoch !== myResetEpoch) return;
        const nowAtStart = nowFn();
        const online = resolved.targets.filter((target) => target.online);
        // Rework #2 S1: collect every absentProbeBackoff mutation locally; shared state is touched
        // only by the winning committed pass below (epoch + passSeq guard).
        const pendingBackoff = new Map<string, number | null>();
        // Drop cooldowns for hosts that are no longer online targets: if they come back online
        // later, probe them once immediately instead of hiding behind an old cooldown.
        for (const serverId of [...absentProbeBackoff.keys()]) {
          if (!online.some((target) => target.serverId === serverId)) pendingBackoff.set(serverId, null);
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
        if (rt.disposed || resetEpoch !== myResetEpoch || myPassSeq < latestCommittedPassSeq) return;
        // From here until hostStatuses/lastRefreshedAt are assigned there is no await: this pass is
        // the newest committed pass and owns all hostStatuses + absentProbeBackoff mutations.
        latestCommittedPassSeq = myPassSeq;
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
              pendingBackoff.set(target.serverId, now + absentBackoffMs);
            } else {
              // Network/timeout/transient failures and previously healthy hosts stay on the normal cadence.
              pendingBackoff.set(target.serverId, null);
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
          pendingBackoff.set(target.serverId, null);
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
        for (const [serverId, until] of pendingBackoff) {
          if (until === null) absentProbeBackoff.delete(serverId);
          else absentProbeBackoff.set(serverId, { until });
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
    const api = apiArg ?? rt.servicePaseo();
    if (!api || rt.disposed || !isAuthority()) return;
    await Promise.allSettled([rt.refreshFacts(api), rt.refreshAgInventory(api)]);
  };

rt.resolvePollTargets = resolvePollTargets;
rt.refreshFacts = refreshFacts;
rt.resetFactsProbeBackoff = resetFactsProbeBackoff;
rt.refreshHotPath = refreshHotPath;
}
