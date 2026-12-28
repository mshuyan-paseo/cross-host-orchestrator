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

export function sessionKey(session: Pick<DegradedAgSession, "serverId" | "agentId">): string {
  return `${session.serverId}\u0000${session.agentId}`;
}

export function normalizeInventory(raw: DegradedAgInventory, now: number): DegradedAgInventory {
  const seen = new Set<string>();
  const sessions: DegradedAgSession[] = [];
  for (const item of Array.isArray(raw?.sessions) ? raw.sessions : []) {
    const agentId = typeof item?.agentId === "string" ? item.agentId.trim() : "";
    const serverId = typeof item?.serverId === "string" ? item.serverId.trim() : "";
    if (!agentId || !serverId) continue;
    const key = `${serverId}\u0000${agentId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const owner = typeof item.ownerAgentId === "string" && item.ownerAgentId.trim().length > 0 ? item.ownerAgentId.trim() : null;
    const requirement = typeof item.requirement === "string" && item.requirement.trim().length > 0 ? item.requirement.trim().slice(0, 200) : null;
    sessions.push({ agentId, serverId, ownerAgentId: owner, requirement });
  }
  sessions.sort((a, b) => (a.serverId === b.serverId ? a.agentId.localeCompare(b.agentId) : a.serverId.localeCompare(b.serverId)));
  return {
    ok: raw?.ok === true,
    scannedAt: typeof raw?.scannedAt === "number" ? raw.scannedAt : now,
    sessions,
    failedHosts: Array.isArray(raw?.failedHosts) ? [...new Set(raw.failedHosts.filter((x: unknown): x is string => typeof x === "string" && x.length > 0))] : [],
    truncatedHosts: Array.isArray(raw?.truncatedHosts) ? [...new Set(raw.truncatedHosts.filter((x: unknown): x is string => typeof x === "string" && x.length > 0))] : [],
  };
}


export const POLL_DIRECTORY_TIMEOUT_MS = 2_000;
const AG_CLIENT_TIMEOUT_MS = 1_600;
const AG_LIST_TIMEOUT_MS = 2_000;
const AG_MAX_PAGES = 10;
const AG_PAGE_LIMIT = 200;
export const REMINDER_BATCH_MAX_AGE_MS = 10 * 60_000;
const RECOVERY_MAX_FACTS_AGE_LOG_MS = 60_000;
/** A2: probing hold lease = one probe timeout + 60s grace. Workers never block past this lease. */
export const HOLD_LEASE_MS = DSH_POLICY_PROBE_TIMEOUT_MS + 60_000;

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolvePromise, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, Math.max(1, ms));
    (timer as { unref?: () => void }).unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function runBounded<T>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}

export function sanitizeLabel(value: unknown, fallback: string): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return (text || fallback).slice(0, 120);
}





import type { DshPolicyRuntime } from "./dsh-policy-runtime.ts";
import type { DegradedAgInventory, DegradedAgSession, PaseoApi, PollTarget } from "./dsh-policy-service.ts";
export function installAgScan(rt: DshPolicyRuntime): void {
  const { options, nowFn, logThrottled, isAuthority, log } = rt;




  const defaultScanAgents = async (api: PaseoApi, onlyHosts?: ReadonlySet<string>): Promise<DegradedAgInventory> => {
    const scannedAt = nowFn();
    let directory: Awaited<ReturnType<PaseoApi["hosts"]["list"]>>;
    try {
      directory = await withTimeout(Promise.resolve().then(() => api.hosts.list()), POLL_DIRECTORY_TIMEOUT_MS, "host directory timeout");
    } catch {
      return { ok: false, scannedAt, sessions: [], failedHosts: onlyHosts ? [...onlyHosts] : ["<directory>"], truncatedHosts: [] };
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
    if (selfId) {
      targets.push({ serverId: selfId, label: "self", online: true });
      seen.add(selfId);
    }
    for (const item of configured) {
      const id = typeof item?.serverId === "string" ? item.serverId.trim() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      targets.push({ serverId: id, label: id, online: onlineById.get(id) === true });
    }
    const sessions: DegradedAgSession[] = [];
    const failedHosts: string[] = [];
    const truncatedHosts: string[] = [];
    await runBounded(targets.filter((target) => target.online && (!onlyHosts || onlyHosts.has(target.serverId))), 4, async (target) => {
      const isSelf = target.serverId === selfId;
      let client: PaseoApi | null = null;
      let remote = false;
      try {
        if (isSelf) {
          client = api;
        } else {
          const pending = Promise.resolve().then(() => api.hosts.client(target.serverId));
          try {
            client = await withTimeout(pending, AG_CLIENT_TIMEOUT_MS, "agent client timeout");
          } catch (error) {
            pending.then((late) => { try { void late?.dispose?.(); } catch { /* late release */ } }, () => undefined);
            throw error;
          }
          remote = true;
        }
        if (!client || typeof client.agents?.list !== "function") { failedHosts.push(target.serverId); return; }
        let cursor: string | undefined;
        const seenCursors = new Set<string>();
        let completed = false;
        for (let page = 0; page < AG_MAX_PAGES; page += 1) {
          const requestCursor = cursor;
          const result = await withTimeout(
            Promise.resolve().then(() =>
              client!.agents.list({
                includeBackground: true,
                page: { limit: AG_PAGE_LIMIT, ...(requestCursor ? { cursor: requestCursor } : {}) },
              } as never),
            ),
            AG_LIST_TIMEOUT_MS,
            "agent list timeout",
          );
          const entries: unknown[] = Array.isArray((result as { entries?: unknown[] } | null)?.entries) ? ((result as { entries: unknown[] }).entries) : [];
          for (const rawEntry of entries) {
            const agent = (rawEntry as { agent?: Record<string, unknown> } | null)?.agent;
            if (!agent || typeof agent.id !== "string" || !agent.id) continue;
            const labels = (agent.labels && typeof agent.labels === "object" ? agent.labels : {}) as Readonly<Record<string, unknown>>;
            if (!isDegradedAntigravitySession({ provider: agent.provider, status: agent.status, labels })) continue;
            const rawParent = labels[PARENT_AGENT_LABEL];
            const owner = typeof rawParent === "string" && rawParent.trim().length > 0 ? rawParent.trim() : null;
            const rawRequirement = labels[REQUIREMENT_LABEL];
            const requirement = typeof rawRequirement === "string" && rawRequirement.trim().length > 0 ? rawRequirement.trim().slice(0, 200) : null;
            sessions.push({ agentId: agent.id.trim(), serverId: target.serverId, ownerAgentId: owner, requirement });
          }
          const pageInfo = (result as { pageInfo?: { hasMore?: boolean; nextCursor?: string | null } } | null)?.pageInfo;
          if (pageInfo?.hasMore !== true) { completed = true; break; }
          const next = typeof pageInfo.nextCursor === "string" && pageInfo.nextCursor.length > 0 ? pageInfo.nextCursor : null;
          if (!next || seenCursors.has(next) || next === cursor) break;
          seenCursors.add(next);
          cursor = next;
        }
        if (!completed) truncatedHosts.push(target.serverId);
      } catch {
        // M9: one unreachable host must not prevent scanning others, but it is reported honestly.
        if (!failedHosts.includes(target.serverId)) failedHosts.push(target.serverId);
      } finally {
        if (remote && client) {
          try { await client.dispose(); } catch { /* exactly-once best effort */ }
        }
      }
    });
    return normalizeInventory({ ok: failedHosts.length === 0 && truncatedHosts.length === 0, scannedAt, sessions, failedHosts, truncatedHosts }, scannedAt);
  };

  /** M9 follow-up: rescan only the unfinished hosts of one recovery batch (never a full-network scan). */
  const scanAgentsForHosts = async (api: PaseoApi, hostIds: readonly string[]): Promise<DegradedAgInventory> => {
    const wanted = new Set(hostIds);
    try {
      if (options.scanAgHosts) {
        const raw = await options.scanAgHosts(api, [...wanted]);
        const normalized = normalizeInventory(raw, nowFn());
        return { ...normalized, sessions: normalized.sessions.filter((session) => wanted.has(session.serverId)), failedHosts: normalized.failedHosts.filter((id) => wanted.has(id)), truncatedHosts: normalized.truncatedHosts.filter((id) => wanted.has(id)) };
      }
      if (options.scanAgents) {
        // Test seam returns a whole inventory; keep only targeted hosts and their honest status.
        const normalized = normalizeInventory(await options.scanAgents(api), nowFn());
        const failedHosts = normalized.failedHosts.filter((id) => wanted.has(id));
        const truncatedHosts = normalized.truncatedHosts.filter((id) => wanted.has(id));
        return { ok: failedHosts.length === 0 && truncatedHosts.length === 0, scannedAt: normalized.scannedAt, sessions: normalized.sessions.filter((session) => wanted.has(session.serverId)), failedHosts, truncatedHosts };
      }
      return await defaultScanAgents(api, wanted);
    } catch {
      return { ok: false, scannedAt: nowFn(), sessions: [], failedHosts: [...wanted], truncatedHosts: [] };
    }
  };


  const refreshAgInventory = async (apiArg?: PaseoApi | null): Promise<DegradedAgInventory | null> => {
    const api = apiArg ?? rt.paseo;
    if (!api || rt.disposed || !isAuthority()) return null;
    const scanner = options.scanAgents ?? defaultScanAgents;
    try {
      const result = normalizeInventory(await scanner(api), nowFn());
      rt.lastAgInventory = result;
      return result;
    } catch {
      const failed: DegradedAgInventory = { ok: false, scannedAt: nowFn(), sessions: [], failedHosts: ["<scan>"], truncatedHosts: [] };
      rt.lastAgInventory = failed;
      return failed;
    }
  };


  const deliverNotice = async (
    api: PaseoApi,
    sessions: readonly DegradedAgSession[],
    input: { kind: "recovered" | "reminder"; supplierId: string; source?: "probe" | "manual" | "natural" },
  ): Promise<number> => {
    const delivery = options.delivery;
    if (!delivery || sessions.length === 0) return 0;
    const byOwner = new Map<string, DegradedAgSession[]>();
    for (const session of sessions) {
      if (!session.ownerAgentId) continue;
      const list = byOwner.get(session.ownerAgentId) ?? [];
      list.push(session);
      byOwner.set(session.ownerAgentId, list);
    }
    if (byOwner.size === 0) return 0;
    const sourceCopy =
      input.source === "probe"
        ? "5 分钟健康探测通过"
        : input.source === "manual"
          ? "用户手动恢复可用"
          : input.source === "natural"
            ? "冷却到期且已无运行中降级 AG"
            : "";
    const header =
      input.kind === "recovered"
        ? `[DSH 恢复可用] 供应商 ${input.supplierId} 已恢复可用（${sourceCopy}）。请所属主控将下列仍在运行的降级 Antigravity 派发子会话尽快安全切回 DSH（保留上下文续做；带 explicit/escalation 豁免标签的会话不在清单内）。全量运行中清单（${sessions.length} 个）：`
        : `[DSH 恢复提醒] 90 秒前已通知供应商 ${input.supplierId} 恢复可用。以下同批降级 Antigravity 派发子会话仍在运行，请所属主控尽快将它们切回 DSH：`;
    const lines = sessions.map((session, index) => {
      const owner = session.ownerAgentId ?? "未知";
      return `${index + 1}. agentId=${session.agentId} host=${session.serverId} owner=${owner}`;
    });
    const text = `${header}\n${lines.join("\n")}`;
    let woken = 0;
    for (const [owner, owned] of byOwner) {
      let ok = false;
      try {
        ok = (await delivery.sendQueuedNotice(owner, text, api)) === true;
      } catch {
        ok = false;
      }
      if (ok) woken += owned.length;
    }
    return woken;
  };


  rt.refreshAgInventory = refreshAgInventory;
  rt.scanAgentsForHosts = scanAgentsForHosts;
  rt.deliverNotice = deliverNotice;
}
