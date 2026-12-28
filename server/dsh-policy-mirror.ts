import type { DshPolicyDocument } from "../shared/dsh-policy.ts";
import type { AuthorityTuple, PaseoApi, PollTarget } from "./dsh-policy-service.ts";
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
import { POLL_DIRECTORY_TIMEOUT_MS, runBounded, sanitizeLabel, withTimeout } from "./dsh-policy-ag-scan.ts";

export function installMirror(rt: DshPolicyRuntime): void {
  const { options, nowFn, log, logThrottled, isAuthority } = rt;
  const tupleOf = (doc: DshPolicyDocument): AuthorityTuple => ({ authorityServerId: doc.authorityServerId, authorityEpoch: doc.authorityEpoch, revision: doc.revision });
  const sameTuple = (a: AuthorityTuple | null | undefined, b: AuthorityTuple): boolean => !!a && a.authorityServerId === b.authorityServerId && a.authorityEpoch === b.authorityEpoch && a.revision === b.revision;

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
  const reconcileAuthority = async (
    api: PaseoApi,
    now: number,
    force: boolean,
    preResolved?: { selfId: string; targets: PollTarget[] } | null,
  ): Promise<void> => {
    if (!isAuthority() || rt.disposed) return;
    const resolved = preResolved === undefined ? await rt.resolvePollTargets(api) : preResolved;
    if (!resolved) return;
    const workers = resolved.targets.filter((target) => target.online && target.serverId !== resolved.selfId);
    const nextSignature = resolved.targets
      .filter((target) => target.online && target.serverId !== resolved.selfId)
      .map((target) => `${target.serverId}:${target.label}`)
      .sort()
      .join("|");
    // A3: any observed directory membership/label change invalidates cached dsh capabilities.
    if (rt.lastWorkerDirectorySignature !== "" && rt.lastWorkerDirectorySignature !== nextSignature) rt.breakerCapabilities.clear();
    rt.lastWorkerDirectorySignature = nextSignature;
    await runBounded(workers, 4, async (target) => {
      let state = rt.workerSyncStates.get(target.serverId) ?? { acked: null, attempts: 0, nextAttemptAt: 0, lastAttemptAt: 0 };
      rt.workerSyncStates.set(target.serverId, state);
      let snapshot = clonePolicyDocument(rt.authority);
      if (force) { state.nextAttemptAt = 0; }
      for (let round = 0; round < 3; round += 1) {
        const currentTuple = tupleOf(rt.authority);
        if (sameTuple(state.acked, currentTuple)) return;
        if (!force && round === 0 && now < state.nextAttemptAt) return;
        snapshot = clonePolicyDocument(rt.authority);
        const sentTuple = tupleOf(snapshot);
        state.lastAttemptAt = now;
        let raw: unknown;
        try {
          raw = await options.hostFactsReader.invoke(
            target.serverId, "cross-host-orchestrator", DSH_POLICY_SYNC_RPC_NAME, snapshot, { timeoutMs: DSH_POLICY_SYNC_TIMEOUT_MS },
          );
        } catch {
          state.attempts += 1;
          state.nextAttemptAt = now + Math.min(60_000, 1_000 * 2 ** Math.min(6, state.attempts - 1));
          return;
        }
        const parsed = dshPolicySyncOutputSchema.safeParse(raw);
        if (parsed.success && (parsed.data.accepted && parsed.data.authorityEpoch === sentTuple.authorityEpoch && parsed.data.revision >= sentTuple.revision)) {
          state.acked = sentTuple;
          state.attempts = 0;
          state.nextAttemptAt = 0;
          return;
        }
        const workerTuple: AuthorityTuple | null = parsed.success && parsed.data.authorityEpoch > 0
          ? { authorityServerId: parsed.data.authorityServerId, authorityEpoch: parsed.data.authorityEpoch, revision: parsed.data.revision }
          : null;
        if (parsed.success && workerTuple && sameTuple(workerTuple, sentTuple)) {
          state.acked = sentTuple;
          state.attempts = 0;
          state.nextAttemptAt = 0;
          return;
        }
        // A1: worker ahead (e.g. controller was reinstalled with a lower epoch). Elevate epoch and
        // bump revision durably, then resend immediately so convergence never deadlocks.
        const workerAhead = workerTuple !== null && (workerTuple.authorityEpoch > rt.authority.authorityEpoch
          || (workerTuple.authorityEpoch === rt.authority.authorityEpoch && (workerTuple.revision > rt.authority.revision
            || (workerTuple.revision === rt.authority.revision && workerTuple.authorityServerId > rt.authority.authorityServerId))));
        if (workerAhead) {
          const elevated = clonePolicyDocument(rt.authority);
          elevated.authorityEpoch = Math.max(rt.authority.authorityEpoch, workerTuple!.authorityEpoch) + 1;
          elevated.revision = rt.authority.revision + 1;
          elevated.updatedAt = now;
          if (!rt.commitAuthority(elevated)) {
            state.attempts += 1;
            state.nextAttemptAt = now + Math.min(60_000, 1_000 * 2 ** Math.min(6, state.attempts - 1));
            return;
          }
          state.acked = null;
          state.attempts = 0;
          state.nextAttemptAt = 0;
          continue;
        }
        state.attempts += 1;
        state.nextAttemptAt = now + Math.min(60_000, 1_000 * 2 ** Math.min(6, state.attempts - 1));
        return;
      }
    });
  };
  const broadcastAuthority = async (api: PaseoApi): Promise<void> => {
    if (!isAuthority()) return;
    await reconcileAuthority(api, nowFn(), true);
  };

rt.reconcileAuthority = reconcileAuthority;
rt.broadcastAuthority = broadcastAuthority;
}
