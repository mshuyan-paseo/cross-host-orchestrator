import { hostname } from "node:os";
import { join } from "node:path";
import type { AgentToolContext, PluginLifecycleRegistration } from "@getpaseo/plugin/server";
import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";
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
  type DshPolicyDocument,
  type DshPolicyRecoverySummary,
  type DshPolicyState,
  type DshPolicySupplierRecord,
  type DshPolicySupplierView,
  type DshPolicySyncOutput,
  type DshPolicyView,
  type DshSupplierFailureFact,
  type DshSupplierHealthProbeResult,
} from "../shared/dsh-policy.ts";
import type { HostFactsReader } from "./host-facts-client.ts";
import {
  DSH_POLICY_AUTHORITY_FILE,
  DSH_POLICY_MIRROR_FILE,
  atomicWriteJson,
  readJsonFile,
  resolveDshPolicyDataDir,
} from "./dsh-policy-store.ts";
export { DSH_POLICY_AUTHORITY_FILE, DSH_POLICY_MIRROR_FILE, resolveDshPolicyDataDir } from "./dsh-policy-store.ts";

/**
 * R200 stage 2 — cross-host DSH supplier policy control plane (controller) and read-only mirror
 * (workers). Data-plane facts/health come exclusively from dsh-orchestrator v0.9.18 RPCs over
 * the existing host-facts-client transport; this module never reads credentials and never
 * classifies raw upstream errors.
 */

type PaseoApi = AgentToolContext["paseo"];

const POLL_DIRECTORY_TIMEOUT_MS = 2_000;
const AG_CLIENT_TIMEOUT_MS = 1_600;
const AG_LIST_TIMEOUT_MS = 2_000;
const AG_MAX_PAGES = 10;
const AG_PAGE_LIMIT = 200;
const REMINDER_BATCH_MAX_AGE_MS = 10 * 60_000;
const RECOVERY_MAX_FACTS_AGE_LOG_MS = 60_000;
/** A2: probing hold lease = one probe timeout + 60s grace. Workers never block past this lease. */
const HOLD_LEASE_MS = DSH_POLICY_PROBE_TIMEOUT_MS + 60_000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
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

async function runBounded<T>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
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

function sanitizeLabel(value: unknown, fallback: string): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return (text || fallback).slice(0, 120);
}

export interface DegradedAgSession {
  agentId: string;
  serverId: string;
  ownerAgentId: string | null;
  requirement: string | null;
}

export interface DegradedAgInventory {
  ok: boolean;
  scannedAt: number;
  sessions: DegradedAgSession[];
  failedHosts: string[];
  truncatedHosts: string[];
}

export interface DshPolicyWakeSink {
  sendQueuedNotice(agentId: string, text: string, paseo?: PaseoApi): Promise<boolean>;
}

export interface DshPolicyServiceOptions {
  /** Ready saved settings only; null while loading/invalid. */
  getSettings: () => CrossHostOrchestratorSettingsValues | null;
  /** This installation's orchestration role. Defaults to controller (tests). */
  getRole?: () => string | null | undefined;
  hostFactsReader: Pick<HostFactsReader, "invoke">;
  /** Notification-delivery queue bridge (activeTurnBehavior:"queue"). */
  delivery?: DshPolicyWakeSink;
  addHook?: PluginLifecycleRegistration["addHook"];
  now?: () => number;
  dataDir?: string;
  authorityServerId?: string;
  autoStart?: boolean;
  log?: (line: string) => void;
  /** Deterministic test seams; production uses the real Paseo facts. */
  scanAgents?: (paseo: PaseoApi) => Promise<DegradedAgInventory>;
  clearBreakers?: (paseo: PaseoApi) => Promise<void>;
  backgroundRefreshMs?: number;
  probeIntervalMs?: number;
  reminderDelayMs?: number;
  manualProbeThrottleMs?: number;
}

export interface DshPolicyService {
  attachPaseo(paseo: PaseoApi | null | undefined): void;
  /** 15s fallback + list_host_load hot path: pull DSH facts from every online host now. */
  refreshFacts(paseo?: PaseoApi | null): Promise<void>;
  refreshAgInventory(paseo?: PaseoApi | null): Promise<DegradedAgInventory | null>;
  refreshHotPath(paseo?: PaseoApi | null): Promise<void>;
  tick(paseo?: PaseoApi | null): Promise<void>;
  getView(): DshPolicyView;
  applySyncedPolicy(input: unknown): DshPolicySyncOutput;
  handleAction(input: DshPolicyActionInput, paseo?: PaseoApi | null): Promise<DshPolicyView>;
  /** Gate for dispatched dsh-managed creations (shared by create.before and the open hook). */
  getCreateBlockedMessage(provider: unknown, labels: Readonly<Record<string, unknown>> | null | undefined, now?: number): string | null;
  dispose(): void;
}

interface SupplierFactsCacheEntry {
  supplierId: string;
  lastSuccessAt: number | null;
  activeFailure: DshSupplierFailureFact | null;
  hostKeys: Set<string>;
}

interface HostFactsStatus {
  serverId: string;
  label: string;
  status: "ok" | "unavailable";
  lastOkAt: number | null;
  everReported: boolean;
}

interface ReminderBatch {
  id: number;
  recoveredAt: number;
  supplierId: string;
  sessions: DegradedAgSession[];
  reminded: boolean;
}

interface PollTarget {
  serverId: string;
  label: string;
  online: boolean;
}

interface AuthorityTuple {
  authorityServerId: string;
  authorityEpoch: number;
  revision: number;
}

interface WorkerSyncState {
  acked: AuthorityTuple | null;
  attempts: number;
  nextAttemptAt: number;
  lastAttemptAt: number;
}

function sessionKey(session: Pick<DegradedAgSession, "serverId" | "agentId">): string {
  return `${session.serverId}\u0000${session.agentId}`;
}

function normalizeInventory(raw: DegradedAgInventory, now: number): DegradedAgInventory {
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

export function createDshPolicyService(options: DshPolicyServiceOptions): DshPolicyService {
  const nowFn = options.now ?? (() => Date.now());
  const autoStart = options.autoStart !== false;
  const backgroundRefreshMs = options.backgroundRefreshMs ?? DSH_POLICY_BACKGROUND_REFRESH_MS;
  const reminderDelayMs = options.reminderDelayMs ?? DSH_POLICY_REMINDER_DELAY_MS;
  const manualProbeThrottleMs = options.manualProbeThrottleMs ?? DSH_POLICY_MANUAL_PROBE_THROTTLE_MS;
  const log = options.log ?? (() => {});
  const dataDir = options.dataDir ?? resolveDshPolicyDataDir();
  const authorityFile = join(dataDir, DSH_POLICY_AUTHORITY_FILE);
  const mirrorFile = join(dataDir, DSH_POLICY_MIRROR_FILE);
  const defaultAuthorityId = sanitizeLabel(options.authorityServerId ?? hostname(), "cho-authority").slice(0, 200) || "cho-authority";

  let disposed = false;
  let paseo: PaseoApi | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let factsInFlight: Promise<void> | null = null;
  let tickInFlight: Promise<void> | null = null;
  let probeInFlight = false;
  let reminderSequence = 1;
  let lastFactsAttemptAt = 0;

  const loadAuthority = (): DshPolicyDocument => {
    const parsed = dshPolicyDocumentSchema.safeParse(readJsonFile(authorityFile));
    if (parsed.success) return parsed.data;
    const now = nowFn();
    return {
      version: DSH_POLICY_VERSION,
      authorityServerId: defaultAuthorityId,
      authorityEpoch: Math.max(1, Math.trunc(now)),
      revision: 0,
      updatedAt: now,
      suppliers: {},
    };
  };
  const loadMirror = (): DshPolicyDocument | null => {
    const parsed = dshPolicyDocumentSchema.safeParse(readJsonFile(mirrorFile));
    return parsed.success ? parsed.data : null;
  };

  let authority: DshPolicyDocument = loadAuthority();
  let mirror: DshPolicyDocument | null = loadMirror();
  const probing = new Set<string>();
  const lastManualProbeAt = new Map<string, number>();
  const probeHostCursor = new Map<string, number>();
  /** M2/M8: monotonically increasing per-supplier transition generation (in-memory, authority only). */
  const transitionGen = new Map<string, number>();
  const bumpTransition = (key: string): number => {
    const next = (transitionGen.get(key) ?? 0) + 1;
    transitionGen.set(key, next);
    return next;
  };
  const factsCache = new Map<string, SupplierFactsCacheEntry>();
  const lastLogAt = new Map<string, number>();
  let hostStatuses = new Map<string, HostFactsStatus>();
  let lastRefreshedAt: number | null = null;
  let lastAgInventory: DegradedAgInventory | null = null;
  let reminderBatches: ReminderBatch[] = [];
  let lastRecovery: DshPolicyRecoverySummary | null = null;
  const workerSyncStates = new Map<string, WorkerSyncState>();
  let lastWorkerDirectorySignature = "";

  const isAuthority = (): boolean => (options.getRole?.() ?? "controller") === "controller";

  const logThrottled = (key: string, line: string): void => {
    const now = nowFn();
    const previous = lastLogAt.get(key);
    if (previous !== undefined && now - previous < RECOVERY_MAX_FACTS_AGE_LOG_MS) return;
    lastLogAt.set(key, now);
    try { log(line); } catch { /* logging must never break policy */ }
  };

  /** S9: persistence is staged on a candidate document; state/revision/broadcast only advance on success. */
  const persistAuthorityDocument = (candidate: DshPolicyDocument): boolean => {
    try {
      atomicWriteJson(authorityFile, candidate);
      return true;
    } catch {
      logThrottled("persist-authority", "[dsh-policy] authority persistence failed; state and revision unchanged");
      return false;
    }
  };

  const commitAuthority = (candidate: DshPolicyDocument): boolean => {
    if (!persistAuthorityDocument(candidate)) return false;
    authority = candidate;
    return true;
  };

  const persistMirrorDocument = (candidate: DshPolicyDocument): boolean => {
    try {
      atomicWriteJson(mirrorFile, candidate);
      return true;
    } catch {
      logThrottled("persist-mirror", "[dsh-policy] mirror persistence failed; previous mirror remains active");
      return false;
    }
  };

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
    if (!isAuthority() || disposed) return;
    const resolved = preResolved === undefined ? await resolvePollTargets(api) : preResolved;
    if (!resolved) return;
    const workers = resolved.targets.filter((target) => target.online && target.serverId !== resolved.selfId);
    lastWorkerDirectorySignature = resolved.targets
      .filter((target) => target.online && target.serverId !== resolved.selfId)
      .map((target) => `${target.serverId}:${target.label}`)
      .sort()
      .join("|");
    await runBounded(workers, 4, async (target) => {
      let state = workerSyncStates.get(target.serverId) ?? { acked: null, attempts: 0, nextAttemptAt: 0, lastAttemptAt: 0 };
      workerSyncStates.set(target.serverId, state);
      let snapshot = clonePolicyDocument(authority);
      if (force) { state.nextAttemptAt = 0; }
      for (let round = 0; round < 3; round += 1) {
        const currentTuple = tupleOf(authority);
        if (sameTuple(state.acked, currentTuple)) return;
        if (!force && round === 0 && now < state.nextAttemptAt) return;
        snapshot = clonePolicyDocument(authority);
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
        const workerAhead = workerTuple !== null && (workerTuple.authorityEpoch > authority.authorityEpoch
          || (workerTuple.authorityEpoch === authority.authorityEpoch && (workerTuple.revision > authority.revision
            || (workerTuple.revision === authority.revision && workerTuple.authorityServerId > authority.authorityServerId))));
        if (workerAhead) {
          const elevated = clonePolicyDocument(authority);
          elevated.authorityEpoch = Math.max(authority.authorityEpoch, workerTuple!.authorityEpoch) + 1;
          elevated.revision = authority.revision + 1;
          elevated.updatedAt = now;
          if (!commitAuthority(elevated)) {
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

  const defaultScanAgents = async (api: PaseoApi): Promise<DegradedAgInventory> => {
    const scannedAt = nowFn();
    let directory: Awaited<ReturnType<PaseoApi["hosts"]["list"]>>;
    try {
      directory = await withTimeout(Promise.resolve().then(() => api.hosts.list()), POLL_DIRECTORY_TIMEOUT_MS, "host directory timeout");
    } catch {
      return { ok: false, scannedAt, sessions: [], failedHosts: ["<directory>"], truncatedHosts: [] };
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
    await runBounded(targets.filter((target) => target.online), 4, async (target) => {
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

  const refreshAgInventory = async (apiArg?: PaseoApi | null): Promise<DegradedAgInventory | null> => {
    const api = apiArg ?? paseo;
    if (!api || disposed || !isAuthority()) return null;
    const scanner = options.scanAgents ?? defaultScanAgents;
    try {
      const result = normalizeInventory(await scanner(api), nowFn());
      lastAgInventory = result;
      return result;
    } catch {
      const failed: DegradedAgInventory = { ok: false, scannedAt: nowFn(), sessions: [], failedHosts: ["<scan>"], truncatedHosts: [] };
      lastAgInventory = failed;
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

  const clearBreakers = async (api: PaseoApi): Promise<void> => {
    if (options.clearBreakers) {
      try { await options.clearBreakers(api); } catch { /* best effort */ }
      return;
    }
    const resolved = await resolvePollTargets(api);
    if (!resolved) return;
    await runBounded(resolved.targets.filter((target) => target.online), 4, async (target) => {
      try {
        await options.hostFactsReader.invoke(target.serverId, DSH_FACTS_PLUGIN_ID, DSH_CLEAR_BREAKER_RPC_NAME, {}, { timeoutMs: 3_000 });
      } catch {
        // A host without dsh-orchestrator (for example cage) or an older node is skipped silently.
      }
    });
  };

  const scheduleInconclusiveRetry = (canonical: string, now: number): boolean => {
    const current = authority.suppliers[canonical];
    if (!current || current.state !== "cooldown") return false;
    const record = JSON.parse(JSON.stringify(current)) as DshPolicySupplierRecord;
    record.holdUntil = null;
    if (now >= (record.until ?? 0)) {
      record.startedAt = now;
      record.until = now + (options.probeIntervalMs ?? 5 * 60_000);
    }
    record.nextProbeAt = now + (options.probeIntervalMs ?? 5 * 60_000);
    const candidate = clonePolicyDocument(authority);
    candidate.suppliers[canonical] = record;
    candidate.updatedAt = now;
    candidate.revision += 1;
    if (!commitAuthority(candidate)) return false;
    bumpTransition(canonical);
    return true;
  };

  const addReminderBatch = (canonical: string, recoveredAt: number, sessions: readonly DegradedAgSession[]): boolean => {
    const activeKeys = new Set<string>();
    for (const batch of reminderBatches) {
      if (batch.reminded) continue;
      for (const session of batch.sessions) activeKeys.add(sessionKey(session));
    }
    const fresh = sessions.filter((session) => session.ownerAgentId !== null && !activeKeys.has(sessionKey(session)));
    if (fresh.length === 0) return false;
    reminderBatches.push({ id: reminderSequence++, recoveredAt, supplierId: canonical, sessions: fresh, reminded: false });
    return true;
  };

  /** The ONE non-available → available exit. */
  const onDshAvailable = async (
    canonical: string,
    now: number,
    source: "probe" | "manual" | "natural",
    api: PaseoApi | null,
    hints: { probeResult?: DshSupplierHealthProbeResult; inventory?: DegradedAgInventory } = {},
  ): Promise<void> => {
    const existing = authority.suppliers[canonical];
    if (!existing) return;
    if (existing.state === "available") return;
    // Retired is left ONLY by an explicit human restore; a late probe result can never revive it.
    if (existing.state === "retired" && source !== "manual") return;
    const restricted = source === "manual" || existing.state === "retired" || existing.state === "cooldown" && (source === "natural" || isCooldownRestricted(existing, now) || probing.has(canonical));
    if (!restricted) return;
    const record = markSupplierAvailable(existing, canonical, now);
    if (hints.probeResult) {
      record.lastProbeAt = Number.isFinite(hints.probeResult.probedAt) ? hints.probeResult.probedAt : now;
      record.lastProbeClassification = "available";
    }
    const candidate = clonePolicyDocument(authority);
    candidate.suppliers[canonical] = record;
    candidate.updatedAt = now;
    candidate.revision += 1;
    if (!commitAuthority(candidate)) return;
    probing.delete(canonical);
    bumpTransition(canonical);
    if (api) {
      await broadcastAuthority(api);
      await clearBreakers(api);
    }
    let inventory = hints.inventory ?? null;
    if (!inventory && api) inventory = (await refreshAgInventory(api)) ?? null;
    let woken = 0;
    let reminderScheduled = false;
    // M9: a partial scan may still contain genuinely running sessions; notify only the known ones
    // once. Re-entering recovery is impossible (state is already available), so repeats are idempotent.
    if (inventory && inventory.sessions.length > 0 && api) {
      woken = await deliverNotice(api, inventory.sessions, { kind: "recovered", supplierId: record.supplierId, source });
      reminderScheduled = addReminderBatch(canonical, now, inventory.sessions);
    }
    lastRecovery = { supplierId: canonical, at: now, source, woken, reminderScheduled };
  };

  const pickProbeHost = async (canonical: string, api: PaseoApi): Promise<string | null> => {
    const resolved = await resolvePollTargets(api);
    if (!resolved) return null;
    const known = factsCache.get(canonical)?.hostKeys;
    const candidates = resolved.targets
      .filter((target) => target.online && (known ? known.has(target.serverId) : false))
      .map((target) => target.serverId)
      .sort();
    if (candidates.length === 0) return null;
    const cursor = probeHostCursor.get(canonical) ?? 0;
    const chosen = candidates[cursor % candidates.length];
    probeHostCursor.set(canonical, cursor + 1);
    return chosen;
  };

  const runProbe = async (canonical: string, api: PaseoApi | null, now: number, manual: boolean): Promise<void> => {
    if (disposed || !api) return;
    // M8: reserve both single-flight flags SYNCHRONOUSLY before the first await.
    if (probing.has(canonical) || probeInFlight) return;
    const initial = authority.suppliers[canonical];
    if (!initial || initial.state !== "cooldown") return;
    if (!manual && (initial.nextProbeAt ?? 0) > now) return;
    probeInFlight = true;
    probing.add(canonical);
    const startedGen = bumpTransition(canonical);
    let result: DshSupplierHealthProbeResult | null = null;
    try {
      const hostId = await pickProbeHost(canonical, api);
      if (disposed || !hostId) {
        if (disposed) return;
        if (manual) lastManualProbeAt.delete(canonical);
        // No online host that reported this supplier: bounded cooldown, retry next interval.
        const changed = scheduleInconclusiveRetry(canonical, now);
        if (changed) await broadcastAuthority(api);
        return;
      }
      // A2: probing hold is a bounded, persisted, broadcast lease starting at probe start.
      const probeRecord = authority.suppliers[canonical];
      if (!probeRecord || probeRecord.state !== "cooldown") return;
      const leased = JSON.parse(JSON.stringify(probeRecord)) as DshPolicySupplierRecord;
      leased.holdUntil = now + HOLD_LEASE_MS;
      const leasedCandidate = clonePolicyDocument(authority);
      leasedCandidate.suppliers[canonical] = leased;
      leasedCandidate.updatedAt = now;
      leasedCandidate.revision += 1;
      if (!commitAuthority(leasedCandidate)) return;
      await broadcastAuthority(api);
      const raw = await options.hostFactsReader.invoke(
        hostId,
        DSH_FACTS_PLUGIN_ID,
        DSH_PROBE_RPC_NAME,
        { supplierId: canonical, timeoutMs: DSH_POLICY_PROBE_TIMEOUT_MS },
        { timeoutMs: DSH_POLICY_PROBE_RPC_TIMEOUT_MS },
      );
      const parsed = dshSupplierHealthProbeResultSchema.safeParse(raw);
      if (parsed.success) result = parsed.data;
    } catch {
      result = null;
    }
    try {
      if (disposed) return;
      const finishedAt = nowFn();
      // M2/M8: any state transition since probe start invalidates this late result.
      if (transitionGen.get(canonical) !== startedGen) {
        log(`[dsh-policy] discarded stale probe result for supplier ${canonical}: transition generation changed`);
        return;
      }
      const current = authority.suppliers[canonical];
      if (!current) return;
      if (!result || result.throttled === true) {
        if (current.state === "cooldown") {
          // Transport/protocol failure keeps the block, never retires and never renews the natural window early.
          if (finishedAt >= (current.until ?? 0)) {
            if (scheduleInconclusiveRetry(canonical, finishedAt)) await broadcastAuthority(api);
          } else {
            // Manual probe inside the original window: release the probe lease, keep original until.
            const cleared = JSON.parse(JSON.stringify(current)) as DshPolicySupplierRecord;
            cleared.holdUntil = null;
            cleared.lastProbeAt = finishedAt;
            cleared.lastProbeClassification = null;
            const clearedCandidate = clonePolicyDocument(authority);
            clearedCandidate.suppliers[canonical] = cleared;
            clearedCandidate.updatedAt = finishedAt;
            clearedCandidate.revision += 1;
            if (!commitAuthority(clearedCandidate)) return;
            bumpTransition(canonical);
            await broadcastAuthority(api);
          }
        }
        return;
      }
      if (result.classification === "available") {
        await onDshAvailable(canonical, finishedAt, manual ? "manual" : "probe", api, { probeResult: result });
        return;
      }
      if (result.classification === "quota_exhausted") {
        const reduced = applyProbeQuotaRetired(current, result, finishedAt);
        probing.delete(canonical);
        if (reduced.changed) {
          const retiredCandidate = clonePolicyDocument(authority);
          retiredCandidate.suppliers[canonical] = reduced.record;
          retiredCandidate.updatedAt = finishedAt;
          retiredCandidate.revision += 1;
          if (!commitAuthority(retiredCandidate)) return;
          bumpTransition(canonical);
          await broadcastAuthority(api);
        }
        return;
      }
      // non_quota / config_error / probe_protocol_error (including HTTP 400) never retire.
      const reduced = applyProbeInconclusive(current, result, finishedAt, options.probeIntervalMs ?? 5 * 60_000);
      if (reduced.changed) {
        const retryCandidate = clonePolicyDocument(authority);
        retryCandidate.suppliers[canonical] = reduced.record;
        retryCandidate.updatedAt = finishedAt;
        retryCandidate.revision += 1;
        if (!commitAuthority(retryCandidate)) return;
        bumpTransition(canonical);
        await broadcastAuthority(api);
      }
    } finally {
      probing.delete(canonical);
      probeInFlight = false;
    }
  };

  const processDueCooldowns = async (api: PaseoApi, now: number): Promise<void> => {
    const cooldownKeys = Object.keys(authority.suppliers).filter((key) => authority.suppliers[key]?.state === "cooldown");
    if (cooldownKeys.length === 0) return;
    const dueKeys = cooldownKeys.filter((key) => {
      const record = authority.suppliers[key];
      if (probing.has(key) || now < (record.until ?? 0)) return false;
      // In-flight probes are skipped above; an uncertainty lease from a partial scan is retried every cycle.
      return true;
    });
    if (dueKeys.length === 0) return;
    let inventory = await refreshAgInventory(api);
    if (!inventory) return;
    for (const key of dueKeys.sort()) {
      if (disposed || probeInFlight || probing.has(key)) continue;
      const record = authority.suppliers[key];
      if (!record || record.state !== "cooldown") continue;
      if (now < (record.until ?? 0)) continue;
      if (!inventory.ok) {
        // M9: never naturally release on partial/incomplete evidence. Hold a bounded lease while retrying next cycle.
        const holdUntil = now + HOLD_LEASE_MS;
        if (record.holdUntil === null || record.holdUntil - now <= HOLD_LEASE_MS / 2) {
          const uncertain = clonePolicyDocument(authority);
          const held = JSON.parse(JSON.stringify(record)) as DshPolicySupplierRecord;
          held.holdUntil = holdUntil;
          uncertain.suppliers[key] = held;
          uncertain.updatedAt = now;
          uncertain.revision += 1;
          if (commitAuthority(uncertain)) await broadcastAuthority(api);
        }
        continue;
      }
      const hasDegradedAg = inventory.sessions.length > 0;
      if (!hasDegradedAg) {
        // M1: natural expiry is an explicit durable transition through the single recovery exit.
        await onDshAvailable(key, now, "natural", api, { inventory });
        continue;
      }
      await runProbe(key, api, now, false);
    }
  };

  /** A2: while a probe is genuinely in flight, each background cycle extends its lease. */
  const renewProbeLeases = async (api: PaseoApi, now: number): Promise<void> => {
    for (const key of [...probing].sort()) {
      const record = authority.suppliers[key];
      if (!record || record.state !== "cooldown") continue;
      const nextHoldUntil = now + HOLD_LEASE_MS;
      if (record.holdUntil !== null && nextHoldUntil <= record.holdUntil + 1_000) continue;
      const renewed = JSON.parse(JSON.stringify(record)) as DshPolicySupplierRecord;
      renewed.holdUntil = nextHoldUntil;
      const renewedCandidate = clonePolicyDocument(authority);
      renewedCandidate.suppliers[key] = renewed;
      renewedCandidate.updatedAt = now;
      renewedCandidate.revision += 1;
      if (!commitAuthority(renewedCandidate)) continue;
      await broadcastAuthority(api);
    }
  };

  const processDueReminders = async (api: PaseoApi, now: number): Promise<void> => {
    for (const batch of reminderBatches) {
      if (batch.reminded) continue;
      if (now < batch.recoveredAt + reminderDelayMs) continue;
      if (now > batch.recoveredAt + REMINDER_BATCH_MAX_AGE_MS) {
        batch.reminded = true;
        continue;
      }
      const inventory = await refreshAgInventory(api);
      if (!inventory?.ok) continue;
      batch.reminded = true;
      const keys = new Set(batch.sessions.map((session) => sessionKey(session)));
      const stillRunning = inventory.sessions.filter((session) => keys.has(sessionKey(session)));
      if (stillRunning.length === 0) continue;
      await deliverNotice(api, stillRunning, { kind: "reminder", supplierId: authority.suppliers[batch.supplierId]?.supplierId ?? batch.supplierId });
    }
    reminderBatches = reminderBatches.filter((batch) => !batch.reminded);
  };

  const tick = async (apiArg?: PaseoApi | null): Promise<void> => {
    if (disposed) return;
    const api = apiArg ?? paseo;
    if (!api || !isAuthority()) return;
    if (tickInFlight) return tickInFlight;
    const run = (async () => {
      try {
        const start = nowFn();
        if (start - lastFactsAttemptAt >= backgroundRefreshMs) {
          lastFactsAttemptAt = start;
          await Promise.allSettled([refreshFacts(api)]);
        }
        const resolved = await resolvePollTargets(api);
        if (resolved) {
          const signature = resolved.targets
            .filter((target) => target.online && target.serverId !== resolved.selfId)
            .map((target) => `${target.serverId}:${target.label}`)
            .sort()
            .join("|");
          const directoryChanged = signature !== lastWorkerDirectorySignature;
          lastWorkerDirectorySignature = signature;
          // A1: every background cycle reconciles unacked online workers; directory changes force an immediate attempt.
          await reconcileAuthority(api, nowFn(), directoryChanged, resolved);
        }
        await renewProbeLeases(api, nowFn());
        const afterFacts = nowFn();
        await processDueCooldowns(api, afterFacts);
        await processDueReminders(api, nowFn());
      } catch {
        logThrottled("tick", "[dsh-policy] background tick degraded; retrying next interval");
      } finally {
        tickInFlight = null;
      }
    })();
    tickInFlight = run;
    return run;
  };

  const refreshFacts = async (apiArg?: PaseoApi | null): Promise<void> => {
    const api = apiArg ?? paseo;
    if (!api || disposed || !isAuthority()) return;
    if (factsInFlight) return factsInFlight;
    const run = (async () => {
      try {
        const resolved = await resolvePollTargets(api);
        if (!resolved || disposed) return;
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
        if (disposed) return;
        const now = nowFn();
        const nextStatuses = new Map<string, HostFactsStatus>();
        let anyDirty = false;
        let anyPolicyChanged = false;
        const candidate = clonePolicyDocument(authority);
        const policyChangedKeys: string[] = [];
        for (const result of results) {
          if (!result) continue;
          const { target } = result;
          if (!result.ok || !result.facts) {
            const everReported = hostStatuses.get(target.serverId)?.everReported === true;
            nextStatuses.set(target.serverId, {
              serverId: target.serverId,
              label: target.label,
              status: "unavailable",
              lastOkAt: hostStatuses.get(target.serverId)?.lastOkAt ?? null,
              everReported,
            });
            // Never-installed / legacy hosts are normal (cage has no dsh-orchestrator); only a host
            // that previously reported facts and now fails is worth a throttled diagnostic line.
            if (everReported) {
              logThrottled(`facts-unavailable:${target.serverId}`, `[dsh-policy] previously healthy DSH facts host is unreachable: ${target.serverId}`);
            }
            continue;
          }
          if (hostStatuses.get(target.serverId)?.status === "unavailable" && hostStatuses.get(target.serverId)?.everReported === true) {
            logThrottled(`facts-recovered:${target.serverId}`, `[dsh-policy] previously unreachable DSH facts host recovered: ${target.serverId}`);
          }
          nextStatuses.set(target.serverId, { serverId: target.serverId, label: target.label, status: "ok", lastOkAt: now, everReported: true });
          // This host's fresh answer supersedes its previous supplier membership.
          for (const entry of factsCache.values()) entry.hostKeys.delete(target.serverId);
          for (const row of result.facts.suppliers) {
            const key = canonicalSupplierId(row.canonicalSupplierId || row.supplierId);
            if (!key) continue;
            const cached = factsCache.get(key);
            if (cached) {
              cached.supplierId = row.supplierId || cached.supplierId;
              if (row.lastSuccessAt !== null && Number.isFinite(row.lastSuccessAt)) {
                cached.lastSuccessAt = cached.lastSuccessAt === null ? row.lastSuccessAt : Math.max(cached.lastSuccessAt, row.lastSuccessAt);
              }
              cached.activeFailure = row.activeFailure;
              cached.hostKeys.add(target.serverId);
            } else {
              factsCache.set(key, {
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
        hostStatuses = nextStatuses;
        lastRefreshedAt = now;
        if (anyDirty) {
          candidate.updatedAt = now;
          if (anyPolicyChanged) candidate.revision += 1;
          if (commitAuthority(candidate)) {
            for (const key of policyChangedKeys) bumpTransition(key);
            if (anyPolicyChanged) await broadcastAuthority(api);
          }
        }
      } catch {
        logThrottled("refresh-failed", "[dsh-policy] DSH facts refresh failed; keeping the last authoritative policy");
      } finally {
        factsInFlight = null;
      }
    })();
    factsInFlight = run;
    return run;
  };

  const refreshHotPath = async (apiArg?: PaseoApi | null): Promise<void> => {
    const api = apiArg ?? paseo;
    if (!api || disposed || !isAuthority()) return;
    await Promise.allSettled([refreshFacts(api), refreshAgInventory(api)]);
  };

  const buildAuthorityView = (now: number): DshPolicyView => {
    const keys = new Set<string>([...Object.keys(authority.suppliers), ...factsCache.keys()]);
    const suppliers: DshPolicySupplierView[] = [];
    for (const key of keys) {
      const record = authority.suppliers[key];
      const facts = factsCache.get(key);
      const probingNow = probing.has(key);
      const state: DshPolicyState = effectiveSupplierState(record, now, probingNow);
      const active = state !== "available";
      const cooldown = state === "cooldown";
      const remainingMs = cooldown ? Math.max(0, Math.ceil((record?.until ?? 0) - now)) : 0;
      suppliers.push({
        canonicalSupplierId: key,
        supplierId: (facts?.supplierId || record?.supplierId || key).trim() || key,
        state,
        probing: probingNow,
        reason: active ? record?.reason ?? null : null,
        startedAt: cooldown ? record?.startedAt ?? null : null,
        until: cooldown ? record?.until ?? null : null,
        nextProbeAt: cooldown ? record?.nextProbeAt ?? null : null,
        retiredAt: state === "retired" ? record?.retiredAt ?? null : null,
        holding: cooldown && record?.holdUntil !== null && record?.holdUntil !== undefined && now < record.holdUntil,
        holdUntil: cooldown ? record?.holdUntil ?? null : null,
        remainingMs,
        remainingSeconds: Math.ceil(remainingMs / 1000),
        lastSuccessAt: facts?.lastSuccessAt ?? null,
        lastProbeAt: record?.lastProbeAt ?? null,
        lastProbeClassification: record?.lastProbeClassification ?? null,
      });
    }
    const rank: Record<DshPolicyState, number> = { available: 0, cooldown: 1, retired: 2 };
    suppliers.sort((a, b) => rank[a.state] - rank[b.state] || a.canonicalSupplierId.localeCompare(b.canonicalSupplierId));
    return {
      version: DSH_POLICY_VERSION,
      role: "controller",
      generatedAt: now,
      authorityServerId: authority.authorityServerId,
      authorityEpoch: authority.authorityEpoch,
      revision: authority.revision,
      suppliers,
      facts: {
        lastRefreshedAt,
        hosts: [...hostStatuses.values()]
          .sort((a, b) => a.serverId.localeCompare(b.serverId))
          .map((host) => ({
            serverId: host.serverId,
            label: sanitizeLabel(host.label, host.serverId),
            status: host.status,
            lastOkAt: host.lastOkAt,
            everReported: host.everReported,
          })),
      },
      degradedAgCount: lastAgInventory?.ok ? lastAgInventory.sessions.length : null,
      pendingReminders: reminderBatches.filter((batch) => !batch.reminded).length,
      lastRecovery: lastRecovery ? { ...lastRecovery } : null,
    };
  };

  const buildWorkerView = (now: number): DshPolicyView => {
    const doc = mirror;
    const suppliers: DshPolicySupplierView[] = [];
    for (const key of Object.keys(doc?.suppliers ?? {}).sort()) {
      const record = doc!.suppliers[key];
      const state = effectiveSupplierState(record, now, false);
      const active = state !== "available";
      const cooldown = state === "cooldown";
      const remainingMs = cooldown ? Math.max(0, Math.ceil((record.until ?? 0) - now)) : 0;
      suppliers.push({
        canonicalSupplierId: key,
        supplierId: record.supplierId || key,
        state,
        probing: false,
        reason: active ? record.reason : null,
        startedAt: cooldown ? record.startedAt : null,
        until: cooldown ? record.until : null,
        nextProbeAt: cooldown ? record.nextProbeAt : null,
        retiredAt: state === "retired" ? record.retiredAt : null,
        holding: cooldown && record.holdUntil !== null && now < record.holdUntil,
        holdUntil: cooldown ? record.holdUntil : null,
        remainingMs,
        remainingSeconds: Math.ceil(remainingMs / 1000),
        lastSuccessAt: null,
        lastProbeAt: record.lastProbeAt,
        lastProbeClassification: record.lastProbeClassification,
      });
    }
    const rank: Record<DshPolicyState, number> = { available: 0, cooldown: 1, retired: 2 };
    suppliers.sort((a, b) => rank[a.state] - rank[b.state] || a.canonicalSupplierId.localeCompare(b.canonicalSupplierId));
    return {
      version: DSH_POLICY_VERSION,
      role: "worker",
      generatedAt: now,
      authorityServerId: doc?.authorityServerId ?? "",
      authorityEpoch: doc?.authorityEpoch ?? 0,
      revision: doc?.revision ?? 0,
      suppliers,
      facts: { lastRefreshedAt: null, hosts: [] },
      degradedAgCount: null,
      pendingReminders: 0,
      lastRecovery: null,
    };
  };

  const getViewSafe = (): DshPolicyView => (isAuthority() ? buildAuthorityView(nowFn()) : buildWorkerView(nowFn()));

  const getCreateBlockedMessage = (
    provider: unknown,
    labels: Readonly<Record<string, unknown>> | null | undefined,
    at: number = nowFn(),
  ): string | null => {
    try {
      const parsed = parseDshManagedProvider(provider);
      if (!parsed) return null;
      if (!hasDispatchLabel(labels)) return null; // I1: manual sessions and top-level controllers are never intercepted.
      const doc = isAuthority() ? authority : mirror;
      if (!doc) return null;
      const record = doc.suppliers[parsed.supplierKey];
      if (!record) return null;
      const authoritativeProbing = isAuthority() && probing.has(parsed.supplierKey);
      const state = effectiveSupplierState(record, at, authoritativeProbing);
      if (state === "available") return null;
      const display = record.supplierId || parsed.supplier;
      if (state === "retired") {
        return `供应商 ${display} 已退役（${record.reason ?? "额度耗尽"}），主控已暂停向它派发新的 dsh-managed 会话；请在跨主机主控设置中充值或续期后点击「恢复可用」。`;
      }
      const remaining = Math.max(0, (record.until ?? 0) - at);
      const tail =
        remaining > 0
          ? `约 ${formatRemainingSeconds(remaining)} 后自动恢复`
          : record.holdUntil !== null && at < record.holdUntil
            ? "冷却窗口已到期，因仍有运行中的降级 Antigravity 子会话，正在等待健康探测确认可用"
            : "正在健康探测，确认可用后自动恢复";
      return `供应商 ${display} 处于冷却期（${record.reason ?? "供应商暂不可用"}），${tail}；冷却期间不向它派发新的 dsh-managed 子会话。`;
    } catch {
      return null;
    }
  };

  const collectVisibleLabels = (request: unknown): Record<string, unknown> | null => {
    if (!request || typeof request !== "object") return null;
    const req = request as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const pick = (source: unknown): void => {
      if (!source || typeof source !== "object" || Array.isArray(source)) return;
      const record = source as Record<string, unknown>;
      for (const key of [PARENT_AGENT_LABEL, REQUIREMENT_LABEL, AG_REASON_LABEL]) {
        if (typeof record[key] === "string" && typeof out[key] !== "string") out[key] = record[key];
      }
    };
    pick(req.labels);
    const config = req.config as Record<string, unknown> | undefined;
    pick(config?.labels);
    const metadata = req.metadata as Record<string, unknown> | undefined;
    pick(metadata?.labels);
    pick(metadata);
    return Object.keys(out).length > 0 ? out : null;
  };

  const removeHooks: Array<() => void> = [];
  if (options.addHook) {
    try {
      removeHooks.push(
        options.addHook("agent.create.before", async ({ request }) => {
          if (disposed) return;
          const labels = collectVisibleLabels(request);
          if (!labels) return;
          const provider = (request as { config?: { provider?: unknown } } | null)?.config?.provider;
          const block = getCreateBlockedMessage(provider, labels, nowFn());
          if (block) throw new Error(`[R200-DSH] ${block}`);
        }),
      );
    } catch {
      // Registration failures surface through the host; policy view still works.
    }
  }

  const attachPaseo = (next: PaseoApi | null | undefined): void => {
    if (!next || disposed) return;
    paseo = next;
    if (autoStart && isAuthority()) {
      // Populate facts once as soon as a real Paseo API is available; the 1s tick handles the rest.
      void tick().catch(() => undefined);
    }
  };

  if (autoStart) {
    timer = setInterval(() => { void tick().catch(() => undefined); }, 1_000);
    (timer as { unref?: () => void }).unref?.();
  }

  const service: DshPolicyService = {
    attachPaseo,
    refreshFacts,
    refreshAgInventory,
    refreshHotPath,
    tick,
    getView: getViewSafe,
    applySyncedPolicy(input: unknown): DshPolicySyncOutput {
      const rejected = (): DshPolicySyncOutput => ({
        accepted: false,
        authorityServerId: mirror?.authorityServerId ?? "",
        authorityEpoch: mirror?.authorityEpoch ?? 0,
        revision: mirror?.revision ?? 0,
      });
      if (disposed) return rejected();
      if (isAuthority()) return { accepted: false, authorityServerId: authority.authorityServerId, authorityEpoch: authority.authorityEpoch, revision: authority.revision };
      const parsed = dshPolicyDocumentSchema.safeParse(input);
      if (!parsed.success) return rejected();
      const incoming = parsed.data;
      if (!shouldAcceptMirror(mirror, incoming)) return rejected();
      const next = clonePolicyDocument(incoming);
      // S9: do not claim delivery/update memory unless the mirror is durably written.
      if (!persistMirrorDocument(next)) return rejected();
      mirror = next;
      return { accepted: true, authorityServerId: next.authorityServerId, authorityEpoch: next.authorityEpoch, revision: next.revision };
    },
    async handleAction(input: DshPolicyActionInput, paseoArg?: PaseoApi | null): Promise<DshPolicyView> {
      if (!isAuthority()) throw new Error("当前节点是只读镜像，只有主控节点可以执行供应商策略操作");
      let action: DshPolicyActionInput;
      try {
        action = dshPolicyActionInputSchema.parse(input);
      } catch {
        throw new Error("供应商策略操作参数无效");
      }
      const api = paseoArg ?? paseo;
      const key = canonicalSupplierId(action.supplier);
      const now = nowFn();
      if (action.action === "restore") {
        const existing = authority.suppliers[key];
        if (existing && existing.state !== "available") {
          await onDshAvailable(key, now, "manual", api);
        }
        return getViewSafe();
      }
      // Manual probe: strictly single-flight and throttled to one attempt per supplier per 10s.
      const existing = authority.suppliers[key];
      if (existing && existing.state === "cooldown" && api && !probing.has(key) && !probeInFlight) {
        const last = lastManualProbeAt.get(key);
        if (last === undefined || now - last >= manualProbeThrottleMs) {
          lastManualProbeAt.set(key, now);
          await runProbe(key, api, now, true);
        }
      }
      return getViewSafe();
    },
    getCreateBlockedMessage,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (timer) clearInterval(timer);
      timer = null;
      for (const remove of removeHooks.splice(0)) {
        try { remove(); } catch { /* host already torn down */ }
      }
      probing.clear();
      reminderBatches = [];
    },
  };
  return service;
}
