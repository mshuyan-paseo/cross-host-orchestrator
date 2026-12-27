import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { PluginHookAgent, PluginHookContext, PluginServerContext, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { sanitizeErrorText } from "./sanitize.ts";
import {
  DSH_SUPPLIER_FAILURE_RETENTION_MS,
  DSH_SUPPLIER_POLICY_FILE,
  DSH_SUPPLIER_POLICY_VERSION,
  DSH_SUPPLIER_RECENT_AG_LIMIT,
  DSH_SUPPLIER_RECENT_FAILURE_LIMIT,
  applyDshSupplierPolicyEvent,
  classifyDshSupplierFailure,
  createEmptyDshSupplierPolicyDocument,
  dshRecentAgChildSchema,
  dshSupplierFailureEventSchema,
  dshSupplierPolicyDocumentSchema,
  dshSupplierViewSchema,
  dshSupplierBlockMessage,
  listDshSupplierViews,
  parseDshSupplier,
  syncDshSupplierPolicyOutputSchema,
  type DshRecentAgChild,
  type DshSupplierEffectiveState,
  type DshSupplierEventInput,
  type DshSupplierFailureClassification,
  type DshSupplierFailureEvent,
  type DshSupplierFailureKind,
  type DshSupplierPolicyAction,
  type DshSupplierPolicyDocument,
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
 * without inventing a controller revision; their bounded sanitized observation queues travel to the
 * controller through the existing get-host-resources snapshot (additive optional fields), and the
 * controller applies the authoritative transition then broadcasts the whole document to all
 * online registered target hosts through the existing DaemonClient.invokePluginRpc channel.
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

export interface DshSupplierHostFactsObserveResult {
  changed: boolean;
  revision: number;
  pushed: string[];
  broadcast?: DshSupplierPolicyBroadcastReport;
  views: DshSupplierView[];
}

export interface DshSupplierTurnFailureObservation {
  eventId?: string;
  providerOrModel?: string | readonly unknown[] | null;
  supplier?: string | null;
  error: { code?: string | number | null; message?: string | null } | string | null | undefined;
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
  pushTimeoutMs?: number;
  pushOverallTimeoutMs?: number;
  pushConcurrency?: number;
  logError?: (line: string) => void;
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
  getBlockMessageForModel(providerOrModel: string | readonly unknown[] | null | undefined, now?: number): string | null;
  applySupplierEvent(input: DshSupplierEventInput): Promise<DshSupplierEventOutcome>;
  restoreSupplier(supplier: string): Promise<DshSupplierEventOutcome>;
  observeTurnFailure(input: DshSupplierTurnFailureObservation): Promise<DshSupplierObservationOutcome>;
  observeAgentCreated(input: DshSupplierAgentCreatedObservation): Promise<DshSupplierObservationOutcome>;
  observeHostFacts(
    serverId: string,
    facts: DshSupplierHostFactsInput | null | undefined,
    options?: { isLocal?: boolean },
  ): Promise<DshSupplierHostFactsObserveResult>;
  applySyncedPolicy(input: unknown): SyncDshSupplierPolicyOutput;
  broadcastPolicy(): Promise<DshSupplierPolicyBroadcastReport>;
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
  return {
    version: DSH_SUPPLIER_POLICY_VERSION,
    revision: document.revision,
    entries: document.entries.map((entry) => ({ ...entry })),
    updatedAt: document.updatedAt,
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

function collectErrorStrings(node: unknown, out: string[], depth: number, seen: WeakSet<object>): void {
  if (depth > 6 || out.length >= 12) return;
  if (typeof node === "string") {
    const trimmed = node.trim();
    if (trimmed && trimmed.length <= 2_000) out.push(trimmed);
    return;
  }
  if (!node || typeof node !== "object") return;
  if (seen.has(node as object)) return;
  seen.add(node as object);
  if (Array.isArray(node)) {
    for (const item of node) collectErrorStrings(item, out, depth + 1, seen);
    return;
  }
  const record = node as Record<string, unknown>;
  for (const key of ["error", "errorMessage", "errorText", "lastError", "code", "message", "detail", "reason", "text", "content"]) {
    if (key in record) collectErrorStrings(record[key], out, depth + 1, seen);
  }
}

function extractTimelineErrorText(payload: unknown, turnId: string): string {
  if (!payload || typeof payload !== "object") return "";
  const root = payload as Record<string, unknown>;
  const nested = root.payload && typeof root.payload === "object" ? root.payload as Record<string, unknown> : null;
  const candidates: unknown[] = [];
  for (const container of [root, nested]) {
    if (!container) continue;
    for (const key of ["items", "entries", "events", "timeline"]) {
      if (Array.isArray(container[key])) candidates.push(...(container[key] as unknown[]));
    }
  }
  const texts: string[] = [];
  for (const entry of candidates) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const entryTurn = typeof record.turnId === "string" ? record.turnId : typeof record.turn_id === "string" ? record.turn_id : null;
    if (entryTurn !== turnId) continue;
    const typeText = [record.type, record.kind, record.status, record.level].filter((value) => typeof value === "string").join(" ");
    const looksLikeError = /error|fail/i.test(typeText) || record.error != null || record.errorMessage != null || record.lastError != null || record.isError === true;
    if (!looksLikeError) continue;
    collectErrorStrings(record, texts, 0, new WeakSet<object>());
  }
  return texts.join(" ");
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
    const message = service.getCreateBlockMessage(payload);
    if (message) throw new Error(message);
    return undefined;
  });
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
  const pushConcurrency = Math.max(1, Math.floor(Number.isFinite(options.pushConcurrency) ? Number(options.pushConcurrency) : 4));
  const isController = (): boolean => (options.isController ? options.isController() !== false : true);
  const currentTime = (): number => {
    try {
      const value = now();
      return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : Date.now();
    } catch {
      return Date.now();
    }
  };

  let disposed = false;
  let writeSequence = 0;
  let attachedPaseo: any = null;
  let selfServerId: string | undefined;
  const knownHostIds = new Set<string>();
  let document: DshSupplierPolicyDocument = createEmptyDshSupplierPolicyDocument(currentTime());
  let recentFailures: DshSupplierFailureEvent[] = [];
  let recentAgChildren: DshRecentAgChild[] = [];
  const seenFailureIds = new Set<string>();
  const seenAgIds = new Set<string>();
  const correlatedPairs = new Set<string>();
  const pendingOperations = new Set<Promise<unknown>>();

  // Load persisted policy synchronously; corrupt/unknown files fail safe to an empty policy.
  if (filePath) {
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = dshSupplierPolicyDocumentSchema.safeParse(JSON.parse(raw));
      if (parsed.success) document = cloneDocument(parsed.data);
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
      writeFileSync(tempPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
      renameSync(tempPath, filePath);
    } catch (error) {
      try { unlinkSync(tempPath); } catch { /* temp may not exist */ }
      logError(`[dsh-policy] 写入持久化策略文件失败：${sanitizeErrorText(error)}`);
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
  };

  const ingestFailureEvent = (raw: unknown, at: number): DshSupplierFailureEvent | null => {
    const parsed = dshSupplierFailureEventSchema.safeParse(raw);
    if (!parsed.success) return null;
    const originalId = parsed.data.eventId;
    if (seenFailureIds.has(originalId)) return null;
    seenFailureIds.add(originalId);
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
    const parsed = dshRecentAgChildSchema.safeParse(raw);
    if (!parsed.success) return null;
    const originalId = parsed.data.eventId;
    if (seenAgIds.has(originalId)) return null;
    seenAgIds.add(originalId);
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

  const markPair = (failure: DshSupplierFailureEvent, child: DshRecentAgChild): boolean => {
    const key = `${child.eventId}\u0000${failure.eventId}`;
    if (correlatedPairs.has(key)) return false;
    correlatedPairs.add(key);
    return true;
  };

  const applyPolicyActions = async (
    actions: ReadonlyArray<{ action: "record_fallback" | "retire"; supplier: string; reason?: string }>,
    at: number,
  ): Promise<{ changed: boolean; broadcast: DshSupplierPolicyBroadcastReport }> => {
    let changed = false;
    for (const action of actions) {
      const result = applyDshSupplierPolicyEvent(document, {
        action: action.action,
        supplier: action.supplier,
        ...(action.reason ? { reason: action.reason } : {}),
        now: at,
      });
      if (result.changed) {
        if (isController()) {
          document = result.document;
        } else {
          // Worker optimistic local block: keep the controller-synced revision untouched so the
          // controller never mistakes a target-local observation for a newer authoritative policy.
          const keptRevision = document.revision;
          document = { ...result.document, revision: keptRevision };
        }
        changed = true;
      }
    }
    if (!changed) return { changed: false, broadcast: zeroReport(document.revision) };
    persist();
    if (!isController()) return { changed: true, broadcast: zeroReport(document.revision) };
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
    const snapshot = cloneDocument(document);
    const targets = await resolveOnlineTargets();
    return await pushToTargets(targets, snapshot);
  };

  const getSupplierViews = (at: number = currentTime()): DshSupplierView[] => {
    const time = finiteNonNegative(at) ?? currentTime();
    return listDshSupplierViews(document, time).map((view) => dshSupplierViewSchema.parse(view));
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
      if (isController()) {
        document = result.document;
      } else {
        const keptRevision = document.revision;
        document = { ...result.document, revision: keptRevision };
      }
      persist();
    }
    let broadcast = zeroReport(document.revision);
    if (changed && isController()) broadcast = await broadcastPolicy();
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
    const classification = classifyDshSupplierFailure({ code: errorObj.code ?? null, message: errorObj.message ?? null });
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
    const actions: Array<{ action: "record_fallback" | "retire"; supplier: string; reason?: string }> = [];
    if (failure.kind === "quota_exhausted") {
      actions.push({ action: "retire", supplier: failure.supplier, reason: "额度耗尽" });
    } else {
      for (const child of recentAgChildren) {
        if (isAssociated(failure, child) && markPair(failure, child)) {
          actions.push({ action: "record_fallback", supplier: failure.supplier });
        }
      }
    }
    const applied = await applyPolicyActions(actions, at);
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
    const actions: Array<{ action: "record_fallback" | "retire"; supplier: string; reason?: string }> = [];
    for (const failure of recentFailures) {
      if (isAssociated(failure, child) && markPair(failure, child)) {
        actions.push({ action: "record_fallback", supplier: failure.supplier });
      }
    }
    const applied = await applyPolicyActions(actions, at);
    return {
      changed: applied.changed,
      revision: document.revision,
      views: getSupplierViews(at),
      broadcast: applied.broadcast,
    };
  };

  const observeHostFacts = async (
    serverId: string,
    facts: DshSupplierHostFactsInput | null | undefined,
    observeOptions: { isLocal?: boolean } = {},
  ): Promise<DshSupplierHostFactsObserveResult> => {
    const at = currentTime();
    if (!isController()) return { changed: false, revision: document.revision, pushed: [], views: getSupplierViews(at) };
    const targetServerId = typeof serverId === "string" ? serverId.trim() : "";
    if (targetServerId) knownHostIds.add(targetServerId);
    const raw = facts && typeof facts === "object" ? facts : {};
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
    const actions: Array<{ action: "record_fallback" | "retire"; supplier: string; reason?: string }> = [];
    for (const failure of newFailures) {
      if (failure.kind !== "quota_exhausted") continue;
      actions.push({ action: "retire", supplier: failure.supplier, reason: "额度耗尽" });
    }
    for (const failure of newFailures) {
      if (failure.kind !== "non_quota") continue;
      for (const child of recentAgChildren) {
        if (isAssociated(failure, child) && markPair(failure, child)) {
          actions.push({ action: "record_fallback", supplier: failure.supplier });
        }
      }
    }
    for (const child of newChildren) {
      for (const failure of recentFailures) {
        if (isAssociated(failure, child) && markPair(failure, child)) {
          actions.push({ action: "record_fallback", supplier: failure.supplier });
        }
      }
    }
    const applied = await applyPolicyActions(actions, at);
    const pushed: string[] = [];
    let broadcast: DshSupplierPolicyBroadcastReport | undefined = applied.broadcast;
    if (applied.changed) {
      for (const result of applied.broadcast.results) {
        if (result.ok) pushed.push(result.serverId);
      }
    }
    const reportedRevision = finiteNonNegative(raw.dshPolicyRevision);
    const isLocal = observeOptions.isLocal === true;
    if (!isLocal && targetServerId && targetServerId !== selfServerId && reportedRevision !== null && reportedRevision < document.revision) {
      const alreadyDelivered = applied.changed && applied.broadcast.results.some((result) => result.serverId === targetServerId && result.ok);
      if (!alreadyDelivered) {
        const targeted = await pushToTargets([targetServerId], cloneDocument(document));
        if (targeted.results.some((result) => result.serverId === targetServerId && result.ok)) pushed.push(targetServerId);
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
    }
    return {
      changed: applied.changed,
      revision: document.revision,
      pushed,
      ...(broadcast ? { broadcast } : {}),
      views: getSupplierViews(at),
    };
  };

  const applySyncedPolicy = (input: unknown): SyncDshSupplierPolicyOutput => {
    const parsed = dshSupplierPolicyDocumentSchema.safeParse(input);
    if (!parsed.success) return { accepted: false, revision: document.revision };
    if (parsed.data.revision < document.revision) return { accepted: false, revision: document.revision };
    document = cloneDocument(parsed.data);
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
    const view = listDshSupplierViews(document, at).find((entry) => entry.key === parsed!.key);
    return view ? dshSupplierBlockMessage(view, at) : null;
  };

  const getBlockMessageForModel = (providerOrModel: string | readonly unknown[] | null | undefined, at: number = currentTime()): string | null => {
    const parsed = parseDshSupplier(providerOrModel);
    if (!parsed) return null;
    const view = listDshSupplierViews(document, at).find((entry) => entry.key === parsed.key);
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

  const handleTurnAfter = async (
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
    let classification = classifyDshSupplierFailure({ code, message });
    if (classification === "none") {
      return { ignored: "task_level", classification, supplier: parsed.supplier, key: parsed.key, changed: false, revision: document.revision, views: getSupplierViews(at) };
    }
    const turnId = typeof payload.turnId === "string" && payload.turnId.trim().length > 0 ? payload.turnId.trim() : null;
    if (classification === "non_quota" && turnId) {
      try {
        const timeline = (paseo as any)?.agents?.ref?.(agent.id)?.timeline;
        if (timeline && typeof timeline.refetch === "function") {
          const timelinePayload = await raceTimeout(
            Promise.resolve().then(() => timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })),
            1_500,
            "读取回合时间线",
          );
          const extraText = extractTimelineErrorText(timelinePayload, turnId);
          if (extraText) {
            const combinedMessage = [message, extraText].filter(Boolean).join(" ");
            const combined = classifyDshSupplierFailure({ code, message: combinedMessage });
            if (combined === "quota_exhausted") {
              classification = "quota_exhausted";
              message = combinedMessage;
            } else if (combined === "none") {
              return { ignored: "task_level", classification: "none", supplier: parsed.supplier, key: parsed.key, changed: false, revision: document.revision, views: getSupplierViews(at) };
            }
          }
        }
      } catch {
        // Timeline evidence is optional; primary outcome error remains authoritative.
      }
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

  const service: DshSupplierPolicyService = {
    attachPaseo(paseo) {
      if (paseo && typeof paseo === "object") attachedPaseo = paseo;
    },
    getDocument() {
      return cloneDocument(document);
    },
    getRevision() {
      return document.revision;
    },
    getSupplierViews,
    getSnapshotFields,
    getCreateBlockMessage,
    getBlockMessageForModel,
    applySupplierEvent: (input) => withPending(applySupplierEvent(input)),
    restoreSupplier: (supplier) => withPending(applySupplierEvent({ action: "restore", supplier })),
    observeTurnFailure: (input) => withPending(observeTurnFailure(input)),
    observeAgentCreated: (input) => withPending(observeAgentCreated(input)),
    observeHostFacts: (serverId, facts, observeOptions) => withPending(observeHostFacts(serverId, facts, observeOptions)),
    applySyncedPolicy,
    broadcastPolicy: () => withPending(broadcastPolicy()),
    async flushPendingSync() {
      while (pendingOperations.size > 0) {
        await Promise.allSettled([...pendingOperations]);
      }
    },
    handleTurnAfter,
    handleAgentCreated,
    reportHookError(label, error) {
      logError(`[dsh-policy] ${label} 自动观测失败：${sanitizeErrorText(error)}`);
    },
    dispose() {
      disposed = true;
      attachedPaseo = null;
      pendingOperations.clear();
    },
  };
  void disposed;
  return service;
}
