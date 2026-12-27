import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { PluginHookAgent, PluginHookContext, PluginServerContext, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { sanitizeErrorText } from "./sanitize.ts";
import {
  DSH_SUPPLIER_FAILURE_RETENTION_MS,
  DSH_SUPPLIER_LOCAL_OPTIMISTIC_LIMIT,
  DSH_SUPPLIER_METADATA_KEY,
  DSH_SUPPLIER_POLICY_FILE,
  DSH_SUPPLIER_POLICY_VERSION,
  DSH_SUPPLIER_RECENT_AG_LIMIT,
  DSH_SUPPLIER_RECENT_FAILURE_LIMIT,
  DSH_SUPPLIER_RESTORED_AT_RETENTION_MS,
  DSH_SUPPLIER_SEEN_CACHE_LIMIT,
  DSH_SUPPLIER_SYNC_INTERVAL_MS,
  applyDshSupplierPolicyEvent,
  classifyDshSupplierFailure,
  createEmptyDshSupplierPolicyDocument,
  dshRecentAgChildSchema,
  dshSupplierFactsSchema,
  dshSupplierFailureEventSchema,
  dshSupplierPolicyDocumentSchema,
  dshSupplierPolicyPersistedFileSchema,
  dshSupplierViewSchema,
  dshSupplierBlockMessage,
  isExplicitDshNonQuotaFailure,
  listDshSupplierViews,
  parseDshSupplier,
  pruneDshSupplierRestoredAtBySupplier,
  syncDshSupplierPolicyOutputSchema,
  type DshRecentAgChild,
  type DshSupplierEffectiveState,
  type DshSupplierEventInput,
  type DshSupplierFailureClassification,
  type DshSupplierFailureEvent,
  type DshSupplierFailureKind,
  type DshSupplierFacts,
  type DshSupplierPolicyAction,
  type DshSupplierPolicyDocument,
  type DshSupplierPolicyEntry,
  type DshSupplierView,
  type SyncDshSupplierPolicyOutput,
} from "../shared/dsh-supplier-policy.ts";

/**
 * R200 — server-side DSH supplier policy store, automatic observation, cross-host sync and hard
 * dispatch interception.
 *
 * The controller owns the authoritative monotonically increasing revision. Every host persists
 * its local document atomically under `${PASEO_HOME || ~/.paseo}/plugin-data/cross-host-orchestrator/`
 * (`dsh-supplier-policy.json`). Workers may optimistically block locally on their own observations
 * without inventing a controller revision; their optimistic overlay (plus bounded sanitized pending
 * failure/AG observation queues) is stored in separate local fields of that same file so it survives
 * restart until authoritative sync converges it. The controller actively pulls bounded facts from
 * online targets through the dedicated get-dsh-supplier-facts RPC, applies authoritative transitions
 * (cooldowns anchored at the real child.createdAt takeover time), targeted-backfills stale revisions,
 * and broadcasts the whole document over the existing DaemonClient.invokePluginRpc channel.
 */

export interface DshSupplierPolicyTarget {
  serverId: string;
  label?: string;
}

export interface DshSupplierPolicySyncResult {
  serverId: string;
  ok: boolean;
  revision?: number;
  timedOut?: boolean;
  error?: string;
}

export interface DshSupplierPolicyBroadcastReport {
  revision: number;
  attempted: number;
  delivered: number;
  failed: number;
  results: DshSupplierPolicySyncResult[];
}

export interface DshSupplierEventOutcome {
  ok: true;
  action: DshSupplierPolicyAction;
  supplier: string;
  key: string;
  classification: DshSupplierFailureClassification;
  changed: boolean;
  revision: number;
  state: DshSupplierEffectiveState;
  view: DshSupplierView | null;
  views: DshSupplierView[];
  broadcast: DshSupplierPolicyBroadcastReport;
}

export interface DshSupplierObservationOutcome {
  ignored?: "no_supplier" | "task_level" | "non_dsh" | "canceled_or_completed" | "no_error" | "no_parent";
  duplicate?: boolean;
  classification?: DshSupplierFailureClassification;
  kind?: DshSupplierFailureKind;
  supplier?: string;
  key?: string;
  changed: boolean;
  revision: number;
  state?: DshSupplierEffectiveState;
  views: DshSupplierView[];
  broadcast?: DshSupplierPolicyBroadcastReport;
}

export interface DshSupplierHostFactsInput {
  dshPolicyRevision?: number;
  dshRecentFailures?: readonly unknown[];
  dshRecentAgChildren?: readonly unknown[];
}

export interface DshSupplierTurnFailureObservation {
  eventId?: string;
  providerOrModel?: string | readonly unknown[] | null;
  supplier?: string | null;
  error: { code?: string | number | null; message?: string | null } | string | null | undefined;
  /** Optional classification override used when controller/timeline evidence outranks the flattened outcome text. */
  classification?: DshSupplierFailureClassification;
  parentAgentId?: string | null;
  failedAt?: number;
}

export interface DshSupplierAgentCreatedObservation {
  agentId: string;
  provider: string;
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, unknown>> | null;
  createdAt?: number;
  eventId?: string;
}

export interface DshSupplierPolicyServiceOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  /** Explicit directory; null disables disk persistence (tests only). Omit to resolve PASEO_HOME. */
  dataDir?: string | null;
  now?: () => number;
  /** Defaults to true; index passes a dynamic role resolver so controller-only logic follows settings. */
  isController?: () => boolean;
  getTargetHosts?: () => readonly (string | DshSupplierPolicyTarget)[];
  /** Bounded remote sync transport; production injects HostFactsReader.invoke. */
  invokeRemote?: (
    serverId: string,
    document: DshSupplierPolicyDocument,
    options: { timeoutMs: number },
  ) => Promise<unknown>;
  /** Bounded pull transport for the dedicated get-dsh-supplier-facts RPC. */
  fetchRemoteFacts?: (serverId: string, options: { timeoutMs: number }) => Promise<unknown>;
  pushTimeoutMs?: number;
  pushOverallTimeoutMs?: number;
  factsTimeoutMs?: number;
  factsOverallTimeoutMs?: number;
  pushConcurrency?: number;
  syncIntervalMs?: number;
  setIntervalFn?: (handler: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
  logError?: (line: string) => void;
}

export interface DshSupplierSyncPullResult {
  changed: boolean;
  revision: number;
  fetched: number;
  failed: number;
  broadcast?: DshSupplierPolicyBroadcastReport;
  views: DshSupplierView[];
}

export interface DshSupplierPolicyService {
  attachPaseo(paseo: unknown): void;
  getDocument(): DshSupplierPolicyDocument;
  getRevision(): number;
  getSupplierViews(now?: number): DshSupplierView[];
  getSnapshotFields(now?: number): {
    dshPolicyRevision: number;
    dshRecentFailures: DshSupplierFailureEvent[];
    dshRecentAgChildren: DshRecentAgChild[];
  };
  getCreateBlockMessage(input: unknown, now?: number): string | null;
  prepareCreateRequest(input: unknown): Record<string, unknown> | undefined;
  getOpenBlockMessage(request: unknown, now?: number): string | null;
  getBlockMessageForModel(providerOrModel: string | readonly unknown[] | null | undefined, now?: number): string | null;
  applySupplierEvent(input: DshSupplierEventInput): Promise<DshSupplierEventOutcome>;
  restoreSupplier(supplier: string): Promise<DshSupplierEventOutcome>;
  observeTurnFailure(input: DshSupplierTurnFailureObservation): Promise<DshSupplierObservationOutcome>;
  observeAgentCreated(input: DshSupplierAgentCreatedObservation): Promise<DshSupplierObservationOutcome>;
  applySyncedPolicy(input: unknown): SyncDshSupplierPolicyOutput;
  broadcastPolicy(): Promise<DshSupplierPolicyBroadcastReport>;
  syncDshFactsFromTargets(): Promise<DshSupplierSyncPullResult>;
  noteControllerRootSession(agentId: string | null | undefined, active: boolean): void;
  getSeenCacheSizes(): { seenFailureIds: number; seenAgIds: number; correlatedPairs: number };
  flushPendingSync(): Promise<void>;
  handleTurnAfter(
    payload: { agent: PluginHookAgent; turnId: string | null; outcome: PluginTurnOutcome },
    paseo?: unknown,
  ): Promise<DshSupplierObservationOutcome>;
  handleAgentCreated(agent: PluginHookAgent, paseo?: unknown): Promise<DshSupplierObservationOutcome>;
  reportHookError(label: string, error: unknown): void;
  dispose(): void;
}

export function resolveDshSupplierPolicyDataDir(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
): string {
  const explicit = typeof env.PASEO_PLUGIN_DATA_DIR === "string" ? env.PASEO_PLUGIN_DATA_DIR.trim() : "";
  if (explicit) return explicit;
  const paseoHome = typeof env.PASEO_HOME === "string" && env.PASEO_HOME.trim().length > 0
    ? env.PASEO_HOME.trim()
    : join(homeDir, ".paseo");
  return join(paseoHome, "plugin-data", "cross-host-orchestrator");
}

export function resolveDshSupplierPolicyFilePath(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
): string {
  return join(resolveDshSupplierPolicyDataDir(env, homeDir), DSH_SUPPLIER_POLICY_FILE);
}

function cloneDocument(document: DshSupplierPolicyDocument): DshSupplierPolicyDocument {
  const restoredAt = document.restoredAtBySupplier ? { ...document.restoredAtBySupplier } : undefined;
  return {
    version: DSH_SUPPLIER_POLICY_VERSION,
    revision: document.revision,
    entries: document.entries.map((entry) => ({ ...entry })),
    updatedAt: document.updatedAt,
    ...(restoredAt && Object.keys(restoredAt).length > 0 ? { restoredAtBySupplier: restoredAt } : {}),
  };
}

function sanitizeBounded(value: unknown, maxChars = 200): string {
  if (typeof value !== "string") return "";
  let safe = "";
  try {
    safe = sanitizeErrorText(value).replace(/[\r\n\t]+/g, " ").trim();
  } catch {
    safe = "";
  }
  return Array.from(safe).slice(0, maxChars).join("");
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function zeroReport(revision: number): DshSupplierPolicyBroadcastReport {
  return { revision, attempted: 0, delivered: 0, failed: 0, results: [] };
}

function raceTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const error = new Error(`${label}超时（${Math.max(1, Math.round(ms))} 毫秒）`);
      error.name = "DshPolicyTimeoutError";
      reject(error);
    }, Math.max(1, ms));
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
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

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function parentFromAgentLike(agent: Record<string, unknown> | null | undefined): string | null {
  if (!agent || typeof agent !== "object") return null;
  const direct = agent.parentAgentId;
  if (typeof direct === "string" && direct.trim().length > 0) return direct.trim();
  const labels = agent.labels;
  if (labels && typeof labels === "object") {
    const labeled = (labels as Record<string, unknown>)["paseo.parent-agent-id"];
    if (typeof labeled === "string" && labeled.trim().length > 0) return labeled.trim();
  }
  return null;
}

function isAntigravityProvider(provider: unknown): boolean {
  if (typeof provider !== "string") return false;
  const lower = provider.trim().toLowerCase();
  return lower === "antigravity" || lower.startsWith("antigravity/");
}

function isDshProvider(provider: unknown): boolean {
  if (typeof provider !== "string") return false;
  const lower = provider.trim().toLowerCase();
  return lower === "dsh-managed" || lower.startsWith("dsh-managed/");
}

/**
 * Real Paseo 0.22.4 FetchAgentTimelinePayload: `{ entries: [{ provider, turnId?, item }] }`.
 * Only `entry.item` carries the error payload; top-level entry has no type/error fields.
 */
function extractTimelineErrorMessages(payload: unknown, turnId: string): string[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const nested = root.payload && typeof root.payload === "object" ? root.payload as Record<string, unknown> : null;
  const entries: unknown[] = [];
  for (const container of [root, nested]) {
    if (container && Array.isArray(container.entries)) entries.push(...(container.entries as unknown[]));
  }
  const messages: string[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (record.turnId !== turnId) continue;
    const item = record.item && typeof record.item === "object" ? record.item as Record<string, unknown> : null;
    if (!item) continue;
    if (item.type === "error" && typeof item.message === "string" && item.message.trim()) {
      messages.push(item.message.trim());
      continue;
    }
    if (item.type === "notification" && item.level === "error" && typeof item.message === "string" && item.message.trim()) {
      messages.push(item.message.trim());
    }
  }
  return messages;
}

export function registerDshSupplierPolicyHooks(
  server: Pick<PluginServerContext, "addHook">,
  service: DshSupplierPolicyService,
): () => void {
  const removers: Array<() => void> = [];
  const add = (name: string, handler: (payload: any, context: PluginHookContext) => unknown) => {
    const register = server.addHook.bind(server) as unknown as (hook: string, fn: typeof handler) => (() => void) | void;
    const remove = register(name, handler);
    if (typeof remove === "function") removers.push(remove);
  };
  add("agent.turn.after", async (payload: { agent: PluginHookAgent; turnId: string | null; outcome: PluginTurnOutcome }, context: PluginHookContext) => {
    try {
      if (context?.paseo) service.attachPaseo(context.paseo);
      await service.handleTurnAfter(payload, context?.paseo);
    } catch (error) {
      service.reportHookError("agent.turn.after", error);
    }
  });
  add("agent.create.after", async (payload: { agent: PluginHookAgent }, context: PluginHookContext) => {
    try {
      if (context?.paseo) service.attachPaseo(context.paseo);
      await service.handleAgentCreated(payload.agent, context?.paseo);
    } catch (error) {
      service.reportHookError("agent.create.after", error);
    }
  });
  add("agent.create.before", async (payload: { request?: unknown }, _context: PluginHookContext) => {
    if (_context?.paseo) service.attachPaseo(_context.paseo);
    return service.prepareCreateRequest(payload);
  });
  add("agent.open.before", async (payload: { request?: unknown }, context: PluginHookContext) => {
    if (context?.paseo) service.attachPaseo(context.paseo);
    const request = (payload?.request && typeof payload.request === "object" ? payload.request : payload) as Record<string, unknown> | null | undefined;
    const message = service.getOpenBlockMessage(request);
    if (message) throw new Error(message);
    if (request && typeof request.agentId === "string" && request.background !== true) {
      const labels = request.labels && typeof request.labels === "object" && !Array.isArray(request.labels)
        ? request.labels as Record<string, unknown>
        : {};
      const parent = typeof labels["paseo.parent-agent-id"] === "string" ? labels["paseo.parent-agent-id"].trim() : "";
      const requirement = typeof labels["requirement"] === "string" ? labels["requirement"].trim() : "";
      if (!parent && !requirement) service.noteControllerRootSession(request.agentId, true);
    }
    return undefined;
  });
  const noteClosed = (agentId: unknown) => {
    if (typeof agentId === "string" && agentId.trim().length > 0) {
      service.noteControllerRootSession(agentId, false);
    }
  };
  add("agent.close.after", async (payload: { agent?: PluginHookAgent }) => { noteClosed(payload?.agent?.id); });
  add("agent.archive.after", async (payload: { agent?: PluginHookAgent }) => { noteClosed(payload?.agent?.id); });
  return () => {
    for (const remove of removers.splice(0)) {
      try { remove(); } catch { /* idempotent cleanup */ }
    }
  };
}

export function createDshSupplierPolicyService(options: DshSupplierPolicyServiceOptions = {}): DshSupplierPolicyService {
  const now = options.now ?? (() => Date.now());
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const dataDir = options.dataDir === null
    ? null
    : options.dataDir === undefined
      ? resolveDshSupplierPolicyDataDir(env, homeDir)
      : options.dataDir;
  const filePath = dataDir ? join(dataDir, DSH_SUPPLIER_POLICY_FILE) : null;
  const logError = options.logError ?? (() => {});
  const pushTimeoutMs = Math.max(1, Number.isFinite(options.pushTimeoutMs) ? Number(options.pushTimeoutMs) : 1_800);
  const pushOverallTimeoutMs = Math.max(1, Number.isFinite(options.pushOverallTimeoutMs) ? Number(options.pushOverallTimeoutMs) : 3_500);
  const factsTimeoutMs = Math.max(1, Number.isFinite(options.factsTimeoutMs) ? Number(options.factsTimeoutMs) : 1_500);
  const factsOverallTimeoutMs = Math.max(1, Number.isFinite(options.factsOverallTimeoutMs) ? Number(options.factsOverallTimeoutMs) : 3_000);
  const pushConcurrency = Math.max(1, Math.floor(Number.isFinite(options.pushConcurrency) ? Number(options.pushConcurrency) : 4));
  const syncIntervalMs = Math.max(1, Number.isFinite(options.syncIntervalMs) ? Number(options.syncIntervalMs) : DSH_SUPPLIER_SYNC_INTERVAL_MS);
  const setIntervalFn = options.setIntervalFn ?? ((handler: () => void, ms: number) => {
    const timer = setInterval(handler, ms);
    timer.unref?.();
    return timer;
  });
  const clearIntervalFn = options.clearIntervalFn ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));
  const isController = (): boolean => (options.isController ? options.isController() !== false : true);
  const currentTime = (): number => {
    try {
      const value = now();
      return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : Date.now();
    } catch {
      return Date.now();
    }
  };
  const boundedDocumentClone = (source: DshSupplierPolicyDocument, at: number = currentTime()): DshSupplierPolicyDocument => {
    const copy = cloneDocument(source);
    if (source.restoredAtBySupplier !== undefined) {
      const pruned = pruneDshSupplierRestoredAtBySupplier(source.restoredAtBySupplier, at);
      if (Object.keys(pruned).length > 0) copy.restoredAtBySupplier = pruned;
      else delete copy.restoredAtBySupplier;
    }
    return copy;
  };

  let disposed = false;
  let writeSequence = 0;
  let attachedPaseo: any = null;
  let selfServerId: string | undefined;
  const knownHostIds = new Set<string>();
  let document: DshSupplierPolicyDocument = createEmptyDshSupplierPolicyDocument(currentTime());
  /** S-02: worker-local unsynced optimistic entries, kept separate from the controller-synced document. */
  let optimisticEntries: DshSupplierPolicyEntry[] = [];
  let recentFailures: DshSupplierFailureEvent[] = [];
  let recentAgChildren: DshRecentAgChild[] = [];
  const seenFailureIds = new Map<string, number>();
  const seenAgIds = new Map<string, number>();
  const correlatedPairs = new Map<string, number>();
  const pendingOperations = new Set<Promise<unknown>>();
  const activeControllerRoots = new Set<string>();
  let syncTimer: unknown = null;
  let inFlightSync: Promise<DshSupplierSyncPullResult> | null = null;

  // Load persisted policy synchronously; corrupt/unknown files fail safe to an empty policy.
  // S2-02: worker files may carry separate local optimistic/pending fields alongside the baseline doc.
  if (filePath) {
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = dshSupplierPolicyPersistedFileSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        const loadedAt = currentTime();
        const cutoff = loadedAt - DSH_SUPPLIER_FAILURE_RETENTION_MS;
        const loadedRestoredAt = parsed.data.restoredAtBySupplier
          ? pruneDshSupplierRestoredAtBySupplier(parsed.data.restoredAtBySupplier, loadedAt)
          : undefined;
        document = {
          version: parsed.data.version,
          revision: parsed.data.revision,
          entries: parsed.data.entries.map((entry) => ({ ...entry })),
          updatedAt: parsed.data.updatedAt,
          ...(loadedRestoredAt && Object.keys(loadedRestoredAt).length > 0 ? { restoredAtBySupplier: loadedRestoredAt } : {}),
        };
        if (!isController()) {
          optimisticEntries = (parsed.data.optimisticEntries ?? [])
            .filter((entry) => entry.status === "retired"
              || (entry.status === "cooldown" && typeof entry.cooldownUntil === "number" && entry.cooldownUntil > loadedAt))
            .slice(-DSH_SUPPLIER_LOCAL_OPTIMISTIC_LIMIT)
            .map((entry) => ({ ...entry }));
          recentFailures = (parsed.data.recentFailures ?? [])
            .filter((event) => event.failedAt >= cutoff)
            .slice(-DSH_SUPPLIER_RECENT_FAILURE_LIMIT)
            .map((event) => ({ ...event }));
          recentAgChildren = (parsed.data.recentAgChildren ?? [])
            .filter((child) => child.createdAt >= cutoff)
            .slice(-DSH_SUPPLIER_RECENT_AG_LIMIT)
            .map((child) => ({ ...child }));
          for (const event of recentFailures) seenFailureIds.set(event.eventId, event.failedAt + DSH_SUPPLIER_FAILURE_RETENTION_MS);
          for (const child of recentAgChildren) seenAgIds.set(child.eventId, child.createdAt + DSH_SUPPLIER_FAILURE_RETENTION_MS);
        }
      }
      else logError("[dsh-policy] 忽略格式无效的持久化策略文件");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") logError(`[dsh-policy] 读取持久化策略文件失败：${sanitizeErrorText(error)}`);
    }
  }

  const persist = (): void => {
    if (!dataDir || !filePath) return;
    const tempPath = join(dataDir, `.${DSH_SUPPLIER_POLICY_FILE}.${process.pid}.${++writeSequence}.tmp`);
    try {
      mkdirSync(dataDir, { recursive: true });
      const payload = isController()
        ? boundedDocumentClone(document)
        : {
            ...boundedDocumentClone(document),
            optimisticEntries: optimisticEntries.slice(-DSH_SUPPLIER_LOCAL_OPTIMISTIC_LIMIT).map((entry) => ({ ...entry })),
            recentFailures: recentFailures.slice(-DSH_SUPPLIER_RECENT_FAILURE_LIMIT).map((event) => ({ ...event })),
            recentAgChildren: recentAgChildren.slice(-DSH_SUPPLIER_RECENT_AG_LIMIT).map((child) => ({ ...child })),
          };
      writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      renameSync(tempPath, filePath);
    } catch (error) {
      try { unlinkSync(tempPath); } catch { /* temp may not exist */ }
      logError(`[dsh-policy] 写入持久化策略文件失败：${sanitizeErrorText(error)}`);
    }
  };

  const pruneSeenCache = (cache: Map<string, number>, at: number): void => {
    for (const [key, expiresAt] of cache) {
      if (expiresAt <= at) cache.delete(key);
    }
    while (cache.size > DSH_SUPPLIER_SEEN_CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const pruneRecent = (at: number): void => {
    const cutoff = at - DSH_SUPPLIER_FAILURE_RETENTION_MS;
    recentFailures = recentFailures
      .filter((event) => event.failedAt >= cutoff)
      .slice(-DSH_SUPPLIER_RECENT_FAILURE_LIMIT);
    recentAgChildren = recentAgChildren
      .filter((child) => child.createdAt >= cutoff)
      .slice(-DSH_SUPPLIER_RECENT_AG_LIMIT);
    pruneSeenCache(seenFailureIds, at);
    pruneSeenCache(seenAgIds, at);
    pruneSeenCache(correlatedPairs, at);
  };

  const ingestFailureEvent = (raw: unknown, at: number): DshSupplierFailureEvent | null => {
    pruneRecent(at);
    const parsed = dshSupplierFailureEventSchema.safeParse(raw);
    if (!parsed.success) return null;
    const originalId = parsed.data.eventId;
    if (seenFailureIds.has(originalId)) return null;
    seenFailureIds.set(originalId, at + DSH_SUPPLIER_FAILURE_RETENTION_MS);
    if (parsed.data.failedAt < at - DSH_SUPPLIER_FAILURE_RETENTION_MS) return null;
    const sanitized: DshSupplierFailureEvent = {
      eventId: sanitizeBounded(originalId, 200) || `event-${shortHash(originalId)}`,
      supplier: sanitizeBounded(parsed.data.supplier, 200) || parsed.data.supplier.trim().slice(0, 200),
      kind: parsed.data.kind,
      parentAgentId: parsed.data.parentAgentId === null
        ? null
        : sanitizeBounded(parsed.data.parentAgentId, 200) || parsed.data.parentAgentId.trim().slice(0, 200),
      failedAt: parsed.data.failedAt,
    };
    recentFailures.push(sanitized);
    pruneRecent(at);
    return sanitized;
  };

  const ingestAgChild = (raw: unknown, at: number): DshRecentAgChild | null => {
    pruneRecent(at);
    const parsed = dshRecentAgChildSchema.safeParse(raw);
    if (!parsed.success) return null;
    const originalId = parsed.data.eventId;
    if (seenAgIds.has(originalId)) return null;
    seenAgIds.set(originalId, at + DSH_SUPPLIER_FAILURE_RETENTION_MS);
    if (parsed.data.createdAt < at - DSH_SUPPLIER_FAILURE_RETENTION_MS) return null;
    const sanitized: DshRecentAgChild = {
      eventId: sanitizeBounded(originalId, 200) || `ag-${shortHash(originalId)}`,
      parentAgentId: sanitizeBounded(parsed.data.parentAgentId, 200) || parsed.data.parentAgentId.trim().slice(0, 200),
      createdAt: parsed.data.createdAt,
    };
    recentAgChildren.push(sanitized);
    pruneRecent(at);
    return sanitized;
  };

  const isAssociated = (failure: DshSupplierFailureEvent, child: DshRecentAgChild): boolean => {
    if (failure.kind !== "non_quota" || !failure.parentAgentId) return false;
    if (child.parentAgentId !== failure.parentAgentId) return false;
    const delta = child.createdAt - failure.failedAt;
    return delta >= -5_000 && delta <= DSH_SUPPLIER_FAILURE_RETENTION_MS;
  };

  const markPair = (failure: DshSupplierFailureEvent, child: DshRecentAgChild, at: number): boolean => {
    const key = `${child.eventId}\u0000${failure.eventId}`;
    if (correlatedPairs.has(key)) return false;
    correlatedPairs.set(key, at + DSH_SUPPLIER_FAILURE_RETENTION_MS);
    return true;
  };

  const entryEffectiveState = (entry: DshSupplierPolicyEntry | undefined, at: number): DshSupplierEffectiveState => {
    if (!entry) return "available";
    if (entry.status === "retired") return "retired";
    return entry.status === "cooldown" && typeof entry.cooldownUntil === "number" && Number.isFinite(entry.cooldownUntil) && at < entry.cooldownUntil
      ? "cooldown"
      : "available";
  };
  const statePriority: Record<DshSupplierEffectiveState, number> = { available: 0, cooldown: 1, retired: 2 };

  /** S-02: merge controller-authoritative entries with worker-local optimistic entries by supplier key. */
  const mergedEntriesAt = (at: number): DshSupplierPolicyEntry[] => {
    const merged = new Map<string, DshSupplierPolicyEntry>();
    for (const entry of document.entries) merged.set(entry.key, { ...entry });
    for (const optimistic of optimisticEntries) {
      const base = merged.get(optimistic.key);
      const optimisticState = entryEffectiveState(optimistic, at);
      if (optimisticState === "available") continue;
      const baseState = entryEffectiveState(base, at);
      if (!base || statePriority[optimisticState] > statePriority[baseState]) {
        merged.set(optimistic.key, { ...optimistic });
      } else if (optimisticState === "cooldown" && baseState === "cooldown") {
        const optimisticUntil = optimistic.cooldownUntil ?? Number.POSITIVE_INFINITY;
        const baseUntil = base.cooldownUntil ?? Number.POSITIVE_INFINITY;
        if (optimisticUntil < baseUntil) merged.set(optimistic.key, { ...optimistic });
      }
    }
    return [...merged.values()];
  };

  const applyPolicyActions = async (
    actions: ReadonlyArray<{ action: "record_fallback" | "retire"; supplier: string; reason?: string; classification?: DshSupplierFailureClassification; eventAt?: number }>,
    at: number,
  ): Promise<{ changed: boolean; broadcast: DshSupplierPolicyBroadcastReport }> => {
    if (!isController()) {
      let working: DshSupplierPolicyDocument = {
        version: DSH_SUPPLIER_POLICY_VERSION,
        revision: document.revision,
        entries: mergedEntriesAt(at),
        updatedAt: document.updatedAt,
      };
      const affected = new Set<string>();
      let changed = false;
      for (const action of actions) {
        const result = applyDshSupplierPolicyEvent(working, {
          action: action.action,
          supplier: action.supplier,
          ...(action.reason ? { reason: action.reason } : {}),
          ...(action.classification ? { classification: action.classification } : {}),
          ...(typeof action.eventAt === "number" ? { eventAt: action.eventAt } : {}),
          now: at,
        });
        if (result.changed) {
          working = result.document;
          changed = true;
          if (result.key) affected.add(result.key);
        }
      }
      if (changed) {
        for (const key of affected) {
          const nextEntry = working.entries.find((entry) => entry.key === key);
          const baseEntry = document.entries.find((entry) => entry.key === key);
          const nextState = entryEffectiveState(nextEntry, at);
          const baseState = entryEffectiveState(baseEntry, at);
          const keepOptimistic = Boolean(nextEntry)
            && nextState !== "available"
            && (statePriority[nextState] > statePriority[baseState]
              || (nextState === baseState && (nextEntry?.updatedAt ?? 0) > (baseEntry?.updatedAt ?? 0)));
          if (keepOptimistic && nextEntry) {
            const index = optimisticEntries.findIndex((entry) => entry.key === key);
            if (index >= 0) optimisticEntries[index] = { ...nextEntry };
            else optimisticEntries.push({ ...nextEntry });
          } else {
            optimisticEntries = optimisticEntries.filter((entry) => entry.key !== key);
          }
        }
        if (optimisticEntries.length > DSH_SUPPLIER_LOCAL_OPTIMISTIC_LIMIT) {
          optimisticEntries = optimisticEntries.slice(-DSH_SUPPLIER_LOCAL_OPTIMISTIC_LIMIT);
        }
        // Worker optimistic state is deliberately kept out of authoritative entries; persist it in the
        // separate local fields of the atomic file so a restart can restore it; still never broadcast.
        persist();
        return { changed: true, broadcast: zeroReport(document.revision) };
      }
      return { changed: false, broadcast: zeroReport(document.revision) };
    }
    let changed = false;
    for (const action of actions) {
      const result = applyDshSupplierPolicyEvent(document, {
        action: action.action,
        supplier: action.supplier,
        ...(action.reason ? { reason: action.reason } : {}),
        ...(action.classification ? { classification: action.classification } : {}),
        ...(typeof action.eventAt === "number" ? { eventAt: action.eventAt } : {}),
        now: at,
      });
      if (result.changed) {
        document = result.document;
        changed = true;
      }
    }
    if (!changed) return { changed: false, broadcast: zeroReport(document.revision) };
    persist();
    const broadcast = await broadcastPolicy();
    return { changed: true, broadcast };
  };

  const withPending = <T>(promise: Promise<T>): Promise<T> => {
    pendingOperations.add(promise);
    void promise.then(
      () => { pendingOperations.delete(promise); },
      () => { pendingOperations.delete(promise); },
    );
    return promise;
  };

  const configuredTargets = (): string[] => {
    const raw = options.getTargetHosts ? options.getTargetHosts() : [...knownHostIds];
    const out: string[] = [];
    for (const item of Array.isArray(raw) ? raw : []) {
      const serverId = typeof item === "string" ? item : item && typeof item === "object" ? item.serverId : "";
      const trimmed = typeof serverId === "string" ? serverId.trim() : "";
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
    return out;
  };

  const resolveOnlineTargets = async (): Promise<string[]> => {
    let targets = configuredTargets();
    const paseo = attachedPaseo;
    if (paseo?.hosts?.list && typeof paseo.hosts.list === "function") {
      try {
        const directory = await raceTimeout(Promise.resolve().then(() => paseo.hosts.list()), 800, "读取主机目录");
        const selfId = directory?.self?.serverId;
        if (typeof selfId === "string" && selfId.trim().length > 0) selfServerId = selfId.trim();
        const online = new Set<string>();
        for (const host of Array.isArray(directory?.hosts) ? directory.hosts : []) {
          if (!host || typeof host.serverId !== "string") continue;
          if (host.enabled === false || host.status !== "online") continue;
          online.add(host.serverId);
        }
        targets = targets.filter((serverId) => serverId !== selfServerId && online.has(serverId));
      } catch {
        targets = targets.filter((serverId) => serverId !== selfServerId);
      }
    } else if (selfServerId) {
      targets = targets.filter((serverId) => serverId !== selfServerId);
    }
    if (knownHostIds.size > 0 && attachedPaseo?.hosts?.list) {
      // Keep configured order; any additionally observed registered hosts are still bounded by settings normally.
    }
    return targets;
  };

  const pushToTargets = async (targets: readonly string[], snapshot: DshSupplierPolicyDocument): Promise<DshSupplierPolicyBroadcastReport> => {
    const revision = snapshot.revision;
    if (targets.length === 0) return zeroReport(revision);
    const results: DshSupplierPolicySyncResult[] = [];
    const startedAt = Date.now();
    const deadlineAt = startedAt + pushOverallTimeoutMs;
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next++;
        if (index >= targets.length) return;
        const serverId = targets[index];
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) {
          results.push({ serverId, ok: false, timedOut: true, error: "策略同步总预算已用完" });
          continue;
        }
        const timeoutMs = Math.max(1, Math.min(pushTimeoutMs, remaining));
        try {
          if (!options.invokeRemote) throw new Error("远端策略同步通道不可用");
          const raw = await raceTimeout(
            Promise.resolve().then(() => options.invokeRemote!(serverId, cloneDocument(snapshot), { timeoutMs })),
            timeoutMs,
            "策略同步",
          );
          const parsed = syncDshSupplierPolicyOutputSchema.safeParse(raw);
          if (parsed.success) {
            if (parsed.data.accepted === false) {
              results.push({ serverId, ok: false, revision: parsed.data.revision, error: "目标机拒绝了较旧策略" });
            } else {
              results.push({ serverId, ok: true, revision: parsed.data.revision });
            }
          } else {
            const rawRevision = raw && typeof raw === "object" && typeof (raw as { revision?: unknown }).revision === "number"
              ? (raw as { revision: number }).revision
              : revision;
            results.push({ serverId, ok: true, revision: rawRevision });
          }
        } catch (error) {
          const timedOut = Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "DshPolicyTimeoutError");
          results.push({ serverId, ok: false, timedOut, error: sanitizeErrorText(error) });
        }
      }
    };
    const workerCount = Math.max(1, Math.min(pushConcurrency, targets.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    results.sort((left, right) => targets.indexOf(left.serverId) - targets.indexOf(right.serverId));
    const delivered = results.filter((entry) => entry.ok).length;
    return { revision, attempted: targets.length, delivered, failed: results.length - delivered, results };
  };

  const broadcastPolicy = async (): Promise<DshSupplierPolicyBroadcastReport> => {
    if (!isController()) return zeroReport(document.revision);
    const snapshot = boundedDocumentClone(document);
    const targets = await resolveOnlineTargets();
    return await pushToTargets(targets, snapshot);
  };

  const getSupplierViews = (at: number = currentTime()): DshSupplierView[] => {
    const time = finiteNonNegative(at) ?? currentTime();
    const entries = isController() ? document.entries : mergedEntriesAt(time);
    return listDshSupplierViews({ entries }, time).map((view) => dshSupplierViewSchema.parse(view));
  };

  const getSnapshotFields = (at: number = currentTime()) => {
    const time = finiteNonNegative(at) ?? currentTime();
    pruneRecent(time);
    return {
      dshPolicyRevision: document.revision,
      dshRecentFailures: recentFailures.map((event) => ({ ...event })),
      dshRecentAgChildren: recentAgChildren.map((child) => ({ ...child })),
    };
  };

  const applySupplierEvent = async (input: DshSupplierEventInput): Promise<DshSupplierEventOutcome> => {
    const at = currentTime();
    const parsedSupplier = parseDshSupplier(input.supplier);
    if (!parsedSupplier) throw new Error("无效的 DSH 供应商名称");
    const rawErrorText = typeof input.errorText === "string" ? input.errorText : "";
    const safeErrorText = rawErrorText.length > 0 ? sanitizeBounded(rawErrorText, 200) : undefined;
    const safeReason = typeof input.reason === "string" ? sanitizeBounded(input.reason, 200) : undefined;
    const classification = input.action === "retire"
      ? "quota_exhausted"
      : input.action === "record_fallback"
        ? (rawErrorText.trim().length > 0 ? classifyDshSupplierFailure({ message: rawErrorText }) : "non_quota")
        : "none";
    if (!isController()) {
      let applied = { changed: false, broadcast: zeroReport(document.revision) };
      if (input.action === "restore") {
        // Worker restore clears only its local optimistic overlay; controller authority still converges later.
        const hadActiveOptimistic = optimisticEntries.some((entry) =>
          entry.key === parsedSupplier.key && entryEffectiveState(entry, at) !== "available");
        if (hadActiveOptimistic) {
          optimisticEntries = optimisticEntries.filter((entry) => entry.key !== parsedSupplier.key);
          applied.changed = true;
          persist();
        }
      } else {
        applied = await applyPolicyActions([{
          action: input.action,
          supplier: input.supplier,
          ...(safeReason !== undefined ? { reason: safeReason } : {}),
          classification: classification as DshSupplierFailureClassification,
        }], at);
      }
      const views = getSupplierViews(at);
      const workingState = entryEffectiveState(
        mergedEntriesAt(at).find((entry) => entry.key === parsedSupplier.key),
        at,
      );
      return {
        ok: true,
        action: input.action,
        supplier: parsedSupplier.supplier,
        key: parsedSupplier.key,
        classification: classification as DshSupplierFailureClassification,
        changed: applied.changed,
        revision: document.revision,
        state: workingState,
        view: views.find((view) => view.key === parsedSupplier.key) ?? null,
        views,
        broadcast: zeroReport(document.revision),
      };
    }
    const result = applyDshSupplierPolicyEvent(document, {
      action: input.action,
      supplier: input.supplier,
      ...(safeErrorText !== undefined ? { errorText: safeErrorText } : {}),
      ...(safeReason !== undefined ? { reason: safeReason } : {}),
      classification: classification as DshSupplierFailureClassification,
      now: at,
    });
    let changed = result.changed;
    if (changed) {
      document = result.document;
      persist();
    } else if (input.action === "restore" && result.document.entries.length !== document.entries.length) {
      // S-03: prune naturally expired residue in memory without revision/persist/broadcast.
      document = { ...result.document, revision: document.revision };
    }
    let broadcast = zeroReport(document.revision);
    if (changed) broadcast = await broadcastPolicy();
    const views = getSupplierViews(at);
    return {
      ok: true,
      action: input.action,
      supplier: result.supplier || parsedSupplier.supplier,
      key: result.key || parsedSupplier.key,
      classification: result.classification,
      changed,
      revision: document.revision,
      state: result.state,
      view: views.find((view) => view.key === result.key) ?? null,
      views,
      broadcast,
    };
  };

  const observeTurnFailure = async (input: DshSupplierTurnFailureObservation): Promise<DshSupplierObservationOutcome> => {
    const at = currentTime();
    let parsed = null as ReturnType<typeof parseDshSupplier>;
    if (Array.isArray(input.providerOrModel)) parsed = parseDshSupplier(input.providerOrModel);
    else if (typeof input.providerOrModel === "string") parsed = parseDshSupplier(input.providerOrModel);
    if (!parsed && typeof input.supplier === "string") parsed = parseDshSupplier(input.supplier);
    if (!parsed) return { ignored: "no_supplier", changed: false, revision: document.revision, views: getSupplierViews(at) };
    const errorObj = typeof input.error === "string"
      ? { message: input.error }
      : input.error && typeof input.error === "object"
        ? input.error
        : {};
    const classification = input.classification
      ?? classifyDshSupplierFailure({ code: errorObj.code ?? null, message: errorObj.message ?? null });
    if (classification === "none") {
      return { ignored: "task_level", classification, changed: false, revision: document.revision, views: getSupplierViews(at) };
    }
    const failedAt = finiteNonNegative(input.failedAt) ?? at;
    const parentAgentId = typeof input.parentAgentId === "string" && input.parentAgentId.trim().length > 0 ? input.parentAgentId.trim() : null;
    const eventId = typeof input.eventId === "string" && input.eventId.trim().length > 0
      ? input.eventId.trim()
      : `turn:${parsed.key}:${failedAt}:${shortHash(`${errorObj.code ?? ""}|${errorObj.message ?? ""}`)}`;
    const failure = ingestFailureEvent({
      eventId,
      supplier: parsed.supplier,
      kind: classification,
      parentAgentId,
      failedAt,
    }, at);
    if (!failure) {
      return {
        duplicate: true,
        classification,
        kind: classification,
        supplier: parsed.supplier,
        key: parsed.key,
        changed: false,
        revision: document.revision,
        views: getSupplierViews(at),
      };
    }
    const actions: Array<{ action: "record_fallback" | "retire"; supplier: string; reason?: string; eventAt?: number }> = [];
    if (failure.kind === "quota_exhausted") {
      actions.push({ action: "retire", supplier: failure.supplier, reason: "额度耗尽" });
    } else {
      for (const child of recentAgChildren) {
        if (isAssociated(failure, child) && markPair(failure, child, at)) {
          actions.push({ action: "record_fallback", supplier: failure.supplier, eventAt: Math.min(child.createdAt, at) });
        }
      }
    }
    const applied = await applyPolicyActions(actions, at);
    if (!isController() && !applied.changed) persist();
    const views = getSupplierViews(at);
    const mine = views.find((view) => view.key === parsed!.key);
    return {
      classification,
      kind: failure.kind,
      supplier: failure.supplier,
      key: parsed.key,
      changed: applied.changed,
      revision: document.revision,
      state: mine?.state ?? "available",
      views,
      broadcast: applied.broadcast,
    };
  };

  const observeAgentCreated = async (input: DshSupplierAgentCreatedObservation): Promise<DshSupplierObservationOutcome> => {
    const at = currentTime();
    if (!isAntigravityProvider(input.provider)) {
      return { ignored: "non_dsh", changed: false, revision: document.revision, views: getSupplierViews(at) };
    }
    const fromInput = typeof input.parentAgentId === "string" && input.parentAgentId.trim().length > 0 ? input.parentAgentId.trim() : null;
    const labels = input.labels && typeof input.labels === "object" ? input.labels as Record<string, unknown> : null;
    const fromLabels = typeof labels?.["paseo.parent-agent-id"] === "string" && String(labels["paseo.parent-agent-id"]).trim().length > 0
      ? String(labels["paseo.parent-agent-id"]).trim()
      : null;
    const parentAgentId = fromInput ?? fromLabels;
    if (!parentAgentId) {
      return { ignored: "no_parent", changed: false, revision: document.revision, views: getSupplierViews(at) };
    }
    const child = ingestAgChild({
      eventId: input.eventId ?? `agc:${input.agentId}`,
      parentAgentId,
      createdAt: finiteNonNegative(input.createdAt) ?? at,
    }, at);
    if (!child) {
      return { duplicate: true, changed: false, revision: document.revision, views: getSupplierViews(at) };
    }
    const actions: Array<{ action: "record_fallback" | "retire"; supplier: string; reason?: string; eventAt?: number }> = [];
    for (const failure of recentFailures) {
      if (isAssociated(failure, child) && markPair(failure, child, at)) {
        actions.push({ action: "record_fallback", supplier: failure.supplier, eventAt: Math.min(child.createdAt, at) });
      }
    }
    const applied = await applyPolicyActions(actions, at);
    if (!isController() && !applied.changed) persist();
    return {
      changed: applied.changed,
      revision: document.revision,
      views: getSupplierViews(at),
      broadcast: applied.broadcast,
    };
  };

  const collectFactsActions = (
    serverId: string,
    raw: DshSupplierHostFactsInput,
    at: number,
  ): Array<{ action: "record_fallback" | "retire"; supplier: string; reason?: string; eventAt?: number }> => {
    const targetServerId = typeof serverId === "string" ? serverId.trim() : "";
    if (targetServerId) knownHostIds.add(targetServerId);
    const newFailures: DshSupplierFailureEvent[] = [];
    for (const item of Array.isArray(raw.dshRecentFailures) ? raw.dshRecentFailures : []) {
      const ingested = ingestFailureEvent(item, at);
      if (ingested) newFailures.push(ingested);
    }
    const newChildren: DshRecentAgChild[] = [];
    for (const item of Array.isArray(raw.dshRecentAgChildren) ? raw.dshRecentAgChildren : []) {
      const ingested = ingestAgChild(item, at);
      if (ingested) newChildren.push(ingested);
    }
    const actions: Array<{ action: "record_fallback" | "retire"; supplier: string; reason?: string; eventAt?: number }> = [];
    for (const failure of newFailures) {
      if (failure.kind !== "quota_exhausted") continue;
      actions.push({ action: "retire", supplier: failure.supplier, reason: "额度耗尽" });
    }
    // B2-01: pair actions carry the real AG takeover time (child.createdAt clamped to controller now),
    // never the later controller pull/apply time. Multiple AG children for one supplier keep the earliest.
    const earliestFallback = new Map<string, { supplier: string; eventAt: number }>();
    const noteFallback = (failure: DshSupplierFailureEvent, child: DshRecentAgChild) => {
      const key = parseDshSupplier(failure.supplier)?.key ?? failure.supplier.trim().toLowerCase();
      const eventAt = Math.min(child.createdAt, at);
      const previous = earliestFallback.get(key);
      if (!previous || eventAt < previous.eventAt) earliestFallback.set(key, { supplier: failure.supplier, eventAt });
    };
    for (const failure of newFailures) {
      if (failure.kind !== "non_quota") continue;
      for (const child of recentAgChildren) {
        if (isAssociated(failure, child) && markPair(failure, child, at)) {
          noteFallback(failure, child);
        }
      }
    }
    for (const child of newChildren) {
      for (const failure of recentFailures) {
        if (isAssociated(failure, child) && markPair(failure, child, at)) {
          noteFallback(failure, child);
        }
      }
    }
    for (const fallback of earliestFallback.values()) {
      actions.push({ action: "record_fallback", supplier: fallback.supplier, eventAt: fallback.eventAt });
    }
    return actions;
  };

  const syncDshFactsFromTargets = (): Promise<DshSupplierSyncPullResult> => {
    if (inFlightSync) return inFlightSync;
    const run = async (): Promise<DshSupplierSyncPullResult> => {
      const at = currentTime();
      if (disposed || !isController()) {
        return { changed: false, revision: document.revision, fetched: 0, failed: 0, views: getSupplierViews(at) };
      }
      const targets = await resolveOnlineTargets();
      if (targets.length === 0) {
        return { changed: false, revision: document.revision, fetched: 0, failed: 0, views: getSupplierViews(at) };
      }
      if (!options.fetchRemoteFacts) {
        // Old/unsupported target channel: gracefully ignore without affecting scheduling.
        return { changed: false, revision: document.revision, fetched: 0, failed: targets.length, views: getSupplierViews(at) };
      }
      const results: Array<DshSupplierFacts | null> = new Array(targets.length).fill(null);
      let failed = 0;
      const deadlineAt = Date.now() + factsOverallTimeoutMs;
      let next = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const index = next++;
          if (index >= targets.length) return;
          const serverId = targets[index];
          const remaining = deadlineAt - Date.now();
          if (remaining <= 0) {
            failed += 1;
            continue;
          }
          const timeoutMs = Math.max(1, Math.min(factsTimeoutMs, remaining));
          try {
            const raw = await raceTimeout(
              Promise.resolve().then(() => options.fetchRemoteFacts!(serverId, { timeoutMs })),
              timeoutMs,
              "读取供应商事实",
            );
            const parsed = dshSupplierFactsSchema.safeParse(raw);
            if (parsed.success) results[index] = parsed.data;
            else failed += 1;
          } catch {
            // Missing RPC on an old v0.12.6 target / timeout / offline: silently degrade for this host.
            failed += 1;
          }
        }
      };
      const workerCount = Math.max(1, Math.min(pushConcurrency, targets.length));
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      const fetchedCount = results.filter(Boolean).length;
      if (fetchedCount === 0) {
        return { changed: false, revision: document.revision, fetched: 0, failed, views: getSupplierViews(at) };
      }
      const actions: Array<{ action: "record_fallback" | "retire"; supplier: string; reason?: string; eventAt?: number }> = [];
      for (let index = 0; index < targets.length; index += 1) {
        const facts = results[index];
        if (!facts) continue;
        actions.push(...collectFactsActions(targets[index], facts, at));
      }
      const applied = await applyPolicyActions(actions, at);
      // B2-R1: a target that missed an earlier authoritative broadcast reports an older revision in
      // facts. After collecting all facts (and applying any new actions), targeted-backfill every
      // stale target that has not already received the latest revision in this sync's broadcast.
      const deliveredLatest = new Set<string>();
      if (applied.changed) {
        for (const result of applied.broadcast.results) {
          if (result.ok && result.revision === document.revision) deliveredLatest.add(result.serverId);
        }
      }
      const staleTargets: string[] = [];
      for (let index = 0; index < targets.length; index += 1) {
        const facts = results[index];
        if (!facts) continue;
        const serverId = targets[index];
        if (facts.dshPolicyRevision < document.revision && !deliveredLatest.has(serverId)) staleTargets.push(serverId);
      }
      let broadcast: DshSupplierPolicyBroadcastReport | undefined = applied.changed ? applied.broadcast : undefined;
      if (staleTargets.length > 0) {
        const targeted = await pushToTargets(staleTargets, boundedDocumentClone(document));
        if (broadcast) {
          broadcast = {
            ...broadcast,
            attempted: broadcast.attempted + targeted.attempted,
            delivered: broadcast.delivered + targeted.delivered,
            failed: broadcast.failed + targeted.failed,
            results: [...broadcast.results, ...targeted.results],
          };
        } else {
          broadcast = targeted;
        }
      }
      return {
        changed: applied.changed,
        revision: document.revision,
        fetched: fetchedCount,
        failed,
        ...(broadcast ? { broadcast } : {}),
        views: getSupplierViews(at),
      };
    };
    const rawPromise = run();
    const tracked = withPending(rawPromise).finally(() => {
      if (inFlightSync === tracked) inFlightSync = null;
    });
    inFlightSync = tracked;
    return tracked;
  };

  const applySyncedPolicy = (input: unknown): SyncDshSupplierPolicyOutput => {
    const parsed = dshSupplierPolicyDocumentSchema.safeParse(input);
    if (!parsed.success) return { accepted: false, revision: document.revision };
    if (parsed.data.revision < document.revision) return { accepted: false, revision: document.revision };
    const next = boundedDocumentClone(parsed.data);
    if (!isController()) {
      // S-02: controller broadcast for supplier X only clears optimistic entries for suppliers whose
      // authoritative state actually changed; unrelated local optimistic suppliers survive.
      const oldByKey = new Map(document.entries.map((entry) => [entry.key, entry]));
      const newByKey = new Map(next.entries.map((entry) => [entry.key, entry]));
      const changedKeys = new Set<string>();
      for (const key of new Set([...oldByKey.keys(), ...newByKey.keys()])) {
        if (JSON.stringify(oldByKey.get(key) ?? null) !== JSON.stringify(newByKey.get(key) ?? null)) changedKeys.add(key);
      }
      // S2-01: controller restore timestamps in the higher authoritative document also invalidate
      // stale local optimistic entries not newer than the recorded restore event.
      const restoredAtMap = next.restoredAtBySupplier ?? {};
      optimisticEntries = optimisticEntries.filter((entry) => {
        if (changedKeys.has(entry.key)) return false;
        const restoredAt = restoredAtMap[entry.key];
        if (typeof restoredAt === "number" && Number.isFinite(restoredAt) && entry.updatedAt <= restoredAt) return false;
        return true;
      });
    }
    document = next;
    persist();
    return { accepted: true, revision: document.revision };
  };

  const getCreateBlockMessage = (input: unknown, at: number = currentTime()): string | null => {
    if (!input || typeof input !== "object") return null;
    const raw = input as Record<string, any>;
    const request = raw.request && typeof raw.request === "object" ? raw.request : raw;
    const config = request.config && typeof request.config === "object" ? request.config : request;
    const providerRaw = config?.provider ?? raw.provider ?? "";
    if (!isDshProvider(providerRaw)) return null;
    const labels: Record<string, unknown> = {};
    for (const candidate of [config?.labels, request?.labels, raw.labels, raw.metadata, config?.metadata]) {
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        for (const [key, value] of Object.entries(candidate as Record<string, unknown>)) labels[key] = value;
      }
    }
    const parentRaw = config?.parentAgentId ?? request?.parentAgentId ?? raw.parentAgentId ?? labels["paseo.parent-agent-id"];
    const parent = typeof parentRaw === "string" ? parentRaw.trim() : "";
    const requirementRaw = labels["requirement"];
    const requirement = typeof requirementRaw === "string" ? requirementRaw.trim() : "";
    if (!parent && !requirement) return null;
    let parsed = parseDshSupplier(config?.model ?? request?.model ?? raw.model);
    if (!parsed) parsed = parseDshSupplier(providerRaw);
    if (!parsed) return null;
    const view = getSupplierViews(at).find((entry) => entry.key === parsed!.key);
    return view ? dshSupplierBlockMessage(view, at) : null;
  };

  /**
   * B-01 stage 1 (real Paseo 0.22.4 agent.create.before request): config has no labels/parentAgentId.
   * Persist only the parsed supplier display name in internal metadata so the later agent.open.before
   * (which receives real labels + propagated metadata) can enforce cooldown/retirement before
   * client.createSession runs. No credentials or paths are written.
   */
  const prepareCreateRequest = (input: unknown): Record<string, unknown> | undefined => {
    if (!input || typeof input !== "object") return undefined;
    const raw = input as Record<string, any>;
    const wrapper = raw.request && typeof raw.request === "object" ? raw.request : raw;
    const config = wrapper.config && typeof wrapper.config === "object" ? wrapper.config : null;
    if (!config) return undefined;
    const providerRaw = config.provider;
    if (!isDshProvider(providerRaw)) return undefined;
    let parsed = parseDshSupplier(config.model);
    if (!parsed) parsed = parseDshSupplier(providerRaw);
    if (!parsed) return undefined;
    const existingMetadata = wrapper.metadata && typeof wrapper.metadata === "object" && !Array.isArray(wrapper.metadata)
      ? wrapper.metadata as Record<string, unknown>
      : {};
    const supplier = Array.from(parsed.supplier).slice(0, 200).join("");
    return {
      ...wrapper,
      metadata: {
        ...existingMetadata,
        [DSH_SUPPLIER_METADATA_KEY]: supplier,
      },
    };
  };

  /** B-01 stage 2: real agent.open.before with actual labels + propagated metadata. */
  const getOpenBlockMessage = (request: unknown, at: number = currentTime()): string | null => {
    if (!request || typeof request !== "object") return null;
    const req = request as Record<string, any>;
    if (req.reason !== "create") return null;
    if (!isDshProvider(req.provider)) return null;
    const labels = req.labels && typeof req.labels === "object" && !Array.isArray(req.labels)
      ? req.labels as Record<string, unknown>
      : {};
    const parent = typeof labels["paseo.parent-agent-id"] === "string" ? labels["paseo.parent-agent-id"].trim() : "";
    const requirement = typeof labels["requirement"] === "string" ? labels["requirement"].trim() : "";
    if (!parent && !requirement) return null;
    const metadata = req.metadata && typeof req.metadata === "object" && !Array.isArray(req.metadata)
      ? req.metadata as Record<string, unknown>
      : {};
    const metadataSupplier = metadata[DSH_SUPPLIER_METADATA_KEY];
    let parsed = typeof metadataSupplier === "string" ? parseDshSupplier(metadataSupplier) : null;
    if (!parsed) parsed = parseDshSupplier(req.provider);
    if (!parsed) return null;
    const view = getSupplierViews(at).find((entry) => entry.key === parsed!.key);
    return view ? dshSupplierBlockMessage(view, at) : null;
  };

  const getBlockMessageForModel = (providerOrModel: string | readonly unknown[] | null | undefined, at: number = currentTime()): string | null => {
    const parsed = parseDshSupplier(providerOrModel);
    if (!parsed) return null;
    const view = getSupplierViews(at).find((entry) => entry.key === parsed.key);
    return view ? dshSupplierBlockMessage(view, at) : null;
  };

  const readAgentSnapshot = async (paseo: any, agentId: string): Promise<Record<string, unknown> | null> => {
    try {
      const handle = paseo?.agents?.ref?.(agentId);
      if (!handle) return null;
      if (typeof handle.refresh === "function") {
        const refreshed = await raceTimeout(Promise.resolve().then(() => handle.refresh()), 1_500, "读取会话快照");
        const agent = refreshed && typeof refreshed === "object" ? (refreshed as any).agent : null;
        if (agent && typeof agent === "object") return agent as Record<string, unknown>;
      }
      if (typeof handle.current === "function") {
        const current = handle.current();
        if (current && typeof current === "object") return current as Record<string, unknown>;
      }
    } catch {
      // Snapshot refresh is best-effort; the hook payload still carries id/provider/parent.
    }
    return null;
  };

  const handleTurnAfterCore = async (
    payload: { agent: PluginHookAgent; turnId: string | null; outcome: PluginTurnOutcome },
    paseo?: unknown,
  ): Promise<DshSupplierObservationOutcome> => {
    const at = currentTime();
    const agent = payload?.agent;
    if (!agent || !isDshProvider(agent.provider)) {
      return { ignored: "non_dsh", changed: false, revision: document.revision, views: getSupplierViews(at) };
    }
    if (payload.outcome?.kind !== "failed") {
      return { ignored: "canceled_or_completed", changed: false, revision: document.revision, views: getSupplierViews(at) };
    }
    const snapshot = await readAgentSnapshot(paseo, agent.id);
    const payloadAgent = agent as unknown as Record<string, unknown>;
    const runtimeInfo = snapshot && typeof snapshot.runtimeInfo === "object" ? snapshot.runtimeInfo as Record<string, unknown> : null;
    const modelCandidates: unknown[] = [
      snapshot?.model,
      runtimeInfo?.model,
      payloadAgent.model,
      (payloadAgent.runtimeInfo && typeof payloadAgent.runtimeInfo === "object" ? (payloadAgent.runtimeInfo as Record<string, unknown>).model : null),
    ];
    let parsed: ReturnType<typeof parseDshSupplier> = null;
    for (const candidate of modelCandidates) {
      if (candidate === null || candidate === undefined) continue;
      parsed = parseDshSupplier(candidate);
      if (parsed) break;
    }
    if (!parsed) parsed = parseDshSupplier(agent.provider) ?? parseDshSupplier(snapshot?.provider);
    if (!parsed) {
      return { ignored: "no_supplier", changed: false, revision: document.revision, views: getSupplierViews(at) };
    }
    const outcomeError = payload.outcome.error ?? ({} as { message?: string; code?: string });
    let code: string | number | null = outcomeError.code ?? null;
    let message = typeof outcomeError.message === "string" ? outcomeError.message : "";
    if (!message && typeof snapshot?.lastError === "string") message = snapshot.lastError;
    if (!message && typeof payloadAgent.lastError === "string") message = payloadAgent.lastError;
    if (!code && !message) {
      return { ignored: "no_error", changed: false, revision: document.revision, views: getSupplierViews(at) };
    }
    const outcomeClassification = classifyDshSupplierFailure({ code, message });
    if (outcomeClassification === "quota_exhausted") {
      const turnId = typeof payload.turnId === "string" && payload.turnId.trim().length > 0 ? payload.turnId.trim() : null;
      const parentAgentId = parentFromAgentLike(agent as unknown as Record<string, unknown>)
        ?? parentFromAgentLike(snapshot)
        ?? null;
      const eventId = turnId
        ? `turn:${agent.id}:${turnId}`
        : `turn:${agent.id}:no-turn:${at}:${shortHash(`${code ?? ""}|${message}`)}`;
      return await observeTurnFailure({
        eventId,
        supplier: parsed.supplier,
        error: { code, message },
        parentAgentId,
        failedAt: at,
        classification: "quota_exhausted",
      });
    }
    // Canonical task-level / explicit negation / tag-none evidence is terminal and never overridden by timeline.
    if (isExplicitDshNonQuotaFailure({ code, message })) {
      return { ignored: "task_level", classification: "none", supplier: parsed.supplier, key: parsed.key, changed: false, revision: document.revision, views: getSupplierViews(at) };
    }
    const turnId = typeof payload.turnId === "string" && payload.turnId.trim().length > 0 ? payload.turnId.trim() : null;
    let timelineClassification: DshSupplierFailureClassification = "none";
    if (turnId) {
      try {
        const timeline = (paseo as any)?.agents?.ref?.(agent.id)?.timeline;
        if (timeline && typeof timeline.refetch === "function") {
          const timelinePayload = await raceTimeout(
            Promise.resolve().then(() => timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })),
            1_500,
            "读取回合时间线",
          );
          const timelineMessages = extractTimelineErrorMessages(timelinePayload, turnId);
          for (let index = timelineMessages.length - 1; index >= 0; index -= 1) {
            const text = timelineMessages[index];
            const kind = classifyDshSupplierFailure({ message: text });
            if (kind !== "none") {
              timelineClassification = kind;
              break;
            }
            if (isExplicitDshNonQuotaFailure({ message: text })) break;
          }
        }
      } catch {
        // Timeline evidence is optional; primary outcome error remains authoritative.
      }
    }
    const classification: DshSupplierFailureClassification = timelineClassification === "quota_exhausted"
      ? "quota_exhausted"
      : outcomeClassification !== "none"
        ? outcomeClassification
        : timelineClassification;
    if (classification === "none") {
      return { ignored: "task_level", classification: "none", supplier: parsed.supplier, key: parsed.key, changed: false, revision: document.revision, views: getSupplierViews(at) };
    }
    const parentAgentId = parentFromAgentLike(agent as unknown as Record<string, unknown>)
      ?? parentFromAgentLike(snapshot)
      ?? null;
    const eventId = turnId
      ? `turn:${agent.id}:${turnId}`
      : `turn:${agent.id}:no-turn:${at}:${shortHash(`${code ?? ""}|${message}`)}`;
    return await observeTurnFailure({
      eventId,
      supplier: parsed.supplier,
      error: { code, message },
      parentAgentId,
      failedAt: at,
      classification,
    });
  };

  const handleAgentCreated = async (agent: PluginHookAgent, paseo?: unknown): Promise<DshSupplierObservationOutcome> => {
    if (!agent || !isAntigravityProvider(agent.provider)) {
      return { ignored: "non_dsh", changed: false, revision: document.revision, views: getSupplierViews() };
    }
    let parent = parentFromAgentLike(agent as unknown as Record<string, unknown>);
    let snapshot: Record<string, unknown> | null = null;
    if (!parent && paseo) {
      snapshot = await readAgentSnapshot(paseo, agent.id);
      parent = parentFromAgentLike(snapshot);
    }
    return await observeAgentCreated({
      agentId: agent.id,
      provider: agent.provider,
      parentAgentId: parent,
      createdAt: currentTime(),
    });
  };

  const stopSyncTimer = (): void => {
    if (syncTimer === null) return;
    const handle = syncTimer;
    syncTimer = null;
    try { clearIntervalFn(handle); } catch { /* best-effort cleanup */ }
  };

  const ensureSyncTimer = (): void => {
    if (disposed || !isController() || activeControllerRoots.size === 0) {
      stopSyncTimer();
      return;
    }
    if (syncTimer !== null) return;
    syncTimer = setIntervalFn(() => {
      if (disposed || !isController()) return;
      void syncDshFactsFromTargets().catch((error) => {
        reportHookError("periodic/sync", error);
      });
    }, syncIntervalMs);
  };

  const noteControllerRootSession = (agentId: string | null | undefined, active: boolean): void => {
    const id = typeof agentId === "string" ? agentId.trim() : "";
    if (!id) return;
    if (active) activeControllerRoots.add(id);
    else activeControllerRoots.delete(id);
    if (active) ensureSyncTimer();
    else if (activeControllerRoots.size === 0 || !isController()) stopSyncTimer();
  };

  const reportHookError = (label: string, error: unknown): void => {
    logError(`[dsh-policy] ${label} 自动观测失败：${sanitizeErrorText(error)}`);
  };

  const getSeenCacheSizes = () => {
    pruneRecent(currentTime());
    return {
      seenFailureIds: seenFailureIds.size,
      seenAgIds: seenAgIds.size,
      correlatedPairs: correlatedPairs.size,
    };
  };

  const service: DshSupplierPolicyService = {
    attachPaseo(paseo) {
      if (paseo && typeof paseo === "object") attachedPaseo = paseo;
    },
    getDocument() {
      if (isController()) return boundedDocumentClone(document);
      const merged = mergedEntriesAt(currentTime());
      return { ...boundedDocumentClone(document), entries: merged.map((entry) => ({ ...entry })) };
    },
    getRevision() {
      return document.revision;
    },
    getSupplierViews,
    getSnapshotFields,
    getCreateBlockMessage,
    prepareCreateRequest,
    getOpenBlockMessage,
    getBlockMessageForModel,
    applySupplierEvent: (input) => withPending(applySupplierEvent(input)),
    restoreSupplier: (supplier) => withPending(applySupplierEvent({ action: "restore", supplier })),
    observeTurnFailure: (input) => withPending(observeTurnFailure(input)),
    observeAgentCreated: (input) => withPending(observeAgentCreated(input)),
    applySyncedPolicy,
    broadcastPolicy: () => withPending(broadcastPolicy()),
    syncDshFactsFromTargets,
    noteControllerRootSession,
    getSeenCacheSizes,
    async flushPendingSync() {
      while (pendingOperations.size > 0) {
        await Promise.allSettled([...pendingOperations]);
      }
    },
    async handleTurnAfter(payload, paseo) {
      try {
        return await handleTurnAfterCore(payload, paseo);
      } finally {
        const agent = payload?.agent;
        const isRoot = Boolean(agent && !agent.parentAgentId && agent.background !== true);
        if (isRoot && agent) {
          noteControllerRootSession(agent.id, true);
          try {
            await syncDshFactsFromTargets();
          } catch (error) {
            reportHookError("agent.turn.after/sync", error);
          }
        }
      }
    },
    handleAgentCreated,
    reportHookError,
    dispose() {
      disposed = true;
      stopSyncTimer();
      activeControllerRoots.clear();
      attachedPaseo = null;
      pendingOperations.clear();
    },
  };
  void disposed;
  return service;
}
