import { hostResourcesSnapshotSchema, type HostResourcesSnapshot } from "../shared/host-resources.ts";
import type { OrchestratorView, SetSchedulerControlInput } from "../shared/scheduler.ts";
import type { DshPolicyActionInput, DshPolicyView } from "../shared/dsh-policy.ts";

/**
 * R144: shared pool of read-only `getHostResources` RPC executors across host plugin instances.
 *
 * Paseo 0.22.4 evaluates the plugin client bundle once per connected host installation and calls
 * `contribute(client)` for each; every `client.rpc` is bound to that installation's daemon.
 * The pool hangs off `Symbol.for(...)` on globalThis so every copy of this module in the shared
 * client runtime sees the same registry. Pure TypeScript — no DOM, React Native or Paseo imports.
 */
export const HOST_RESOURCES_POOL_KEY: symbol = Symbol.for(
  "paseo.plugin.cross-host-orchestrator.host-resources-pool.v1",
);
const HOST_RESOURCES_POOL_BINDING_LISTENERS_KEY: symbol = Symbol.for(
  "paseo.plugin.cross-host-orchestrator.host-resources-pool.binding-listeners.v1",
);

/** R250: generous per-host direct snapshot budget (was 4s). */
export const DEFAULT_HOST_RESOURCES_TIMEOUT_MS = 6_000;
/**
 * R250: the orchestrator view has its own longer budget, above the server's 9s overall scan budget.
 * Keeping it independent from the direct per-host read eliminates the old 4s client / 8s server inversion.
 */
export const DEFAULT_ORCHESTRATOR_VIEW_TIMEOUT_MS = 10_000;
/** R250: controller state freshness window (retained view + retained ready snapshots). */
export const HOST_RESOURCES_STALE_GRACE_MS = 60_000;
/** R250: consecutive transient host failures tolerated while a fresh ready snapshot still exists. */
export const HOST_RESOURCES_MAX_CONSECUTIVE_TRANSIENT_FAILURES = 2;

export type HostResourcesInvoke = () => Promise<HostResourcesSnapshot>;
/** R151: each connected host installation also exposes its read-only orchestrator view RPC. */
export type OrchestratorViewInvoke = () => Promise<OrchestratorView>;
/** R151: control RPC (only the discovered controller host is ever called). */
export type SchedulerControlInvoke = (input: SetSchedulerControlInput) => Promise<OrchestratorView>;
/** R200 S5: DSH policy view/action executors registered by the same connected host client. */
export type DshPolicyViewInvoke = (options?: { forceRefresh?: boolean }) => Promise<DshPolicyView>;
export type DshPolicyActionInvoke = (input: DshPolicyActionInput) => Promise<DshPolicyView>;

function dshPolicyErrorSignals(error: unknown): { text: string; codes: string[] } {
  const texts: string[] = [];
  const codes: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === "string") {
      texts.push(current);
      break;
    }
    if (typeof current !== "object") break;
    if (seen.has(current)) break;
    seen.add(current);
    const record = current as Record<string, unknown>;
    for (const key of ["message", "userMessage", "detail", "reason", "error"]) {
      if (typeof record[key] === "string") texts.push(record[key] as string);
    }
    for (const key of ["code", "errorCode", "name"]) {
      if (typeof record[key] === "string") codes.push(record[key] as string);
    }
    if (Array.isArray(record.issues)) {
      for (const issue of record.issues) {
        if (!issue || typeof issue !== "object") continue;
        const item = issue as Record<string, unknown>;
        if (typeof item.message === "string") texts.push(item.message);
        if (typeof item.code === "string") codes.push(item.code);
        if (Array.isArray(item.keys)) texts.push(item.keys.filter((key): key is string => typeof key === "string").join(" "));
        if (Array.isArray(item.path)) texts.push(item.path.filter((part): part is string => typeof part === "string").join(" "));
      }
    }
    current = record.cause;
  }
  return { text: texts.join(" "), codes };
}

/**
 * Rework #1 S4: detect only the rolling-upgrade rejection from an old v0.13.0 server whose strict
 * `{}` input does not know the additive `forceRefresh` field. Network/timeouts/unrelated
 * validation errors are never retried.
 */
export function isLegacyDshPolicyForceRefreshRejection(error: unknown): boolean {
  const { text, codes } = dshPolicyErrorSignals(error);
  const blob = `${text} ${codes.join(" ")}`;
  // Rework #2 S2: any transient transport/overload wording vetoes the legacy retry first, even when
  // the same error text also contains validation vocabulary.
  const transient = /\b(?:timeout|timed\s*out|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|socket|websocket|closed|unreachable|disconnected|abort(?:ed)?|cancel(?:led|ed)?|temporarily|overload(?:ed|ing)?|rate[\s_-]*limit(?:ed)?|starting(?:[\s-]+up)?|not\s+ready|retry[\s-]+later|(?:429|502|503|504))\b/i;
  if (transient.test(blob)) return false;
  if (!/force[_-\s]?refresh/i.test(blob)) return false;
  // Rework #2 S2: only an explicit unknown/unrecognized-key validation rejection qualifies; plain
  // type validation ("forceRefresh must be boolean") or generic "invalid input" does not.
  const unknownKey = /(?:(?:unrecognized|unknown|unexpected)\s+(?:key|field|property|member)|unrecognized_keys|(?:未知|未识别|多余)\s*(?:字段|键|参数))/i.test(blob);
  return unknownKey;
}

/**
 * Rework #1 S4: mixed-version DSH policy view caller. Manual/on-demand calls keep the legacy `{}`
 * payload; the 15s background poll sends `{forceRefresh:false}` and falls back to `{}` exactly once
 * only when an old server rejects the unknown additive field at input validation.
 */
export async function callDshPolicyViewCompat(
  rpc: (input: { forceRefresh?: boolean }) => Promise<DshPolicyView>,
  options?: { forceRefresh?: boolean },
): Promise<DshPolicyView> {
  if (options?.forceRefresh === false) {
    try {
      return await rpc({ forceRefresh: false });
    } catch (error) {
      if (!isLegacyDshPolicyForceRefreshRejection(error)) throw error;
      return await rpc({});
    }
  }
  return await rpc({});
}

export interface DshPolicyRpcBinding {
  readonly invokeView: DshPolicyViewInvoke;
  readonly invokeAction: DshPolicyActionInvoke;
}

export interface HostResourcesPoolSnapshot {
  readonly id: symbol;
  readonly serverId: string | null;
  readonly invoke: HostResourcesInvoke;
  readonly invokeView?: OrchestratorViewInvoke;
  readonly invokeControl?: SchedulerControlInvoke;
  readonly invokeDshPolicyView?: DshPolicyViewInvoke;
  readonly invokeDshPolicyAction?: DshPolicyActionInvoke;
}

export interface DshPolicyPoolSnapshot {
  readonly id: symbol;
  readonly serverId: string | null;
  readonly invokeView: DshPolicyViewInvoke;
  readonly invokeAction: DshPolicyActionInvoke;
}

export interface HostResourcesPoolRegistration {
  setServerId(serverId: string): void;
  unregister(): void;
}

interface MutablePoolEntry {
  serverId: string | null;
  /** Present for host-resource executors; policy-only registrations leave it undefined. */
  invoke?: HostResourcesInvoke;
  invokeView?: OrchestratorViewInvoke;
  invokeControl?: SchedulerControlInvoke;
  invokeDshPolicyView?: DshPolicyViewInvoke;
  invokeDshPolicyAction?: DshPolicyActionInvoke;
  /** R250: woken immediately when the directory knows an online host has no bound executor. */
  onWake?: () => void;
}

type PoolMap = Map<symbol, MutablePoolEntry>;
type RootObject = Record<PropertyKey, unknown>;
type ExecutorBindingListener = (serverId: string) => void;

function ensurePool(root: RootObject = globalThis as unknown as RootObject): PoolMap {
  const existing = root[HOST_RESOURCES_POOL_KEY] as PoolMap | undefined;
  if (existing) return existing;
  const pool: PoolMap = new Map();
  root[HOST_RESOURCES_POOL_KEY] = pool;
  return pool;
}

function poolBindingListeners(pool: PoolMap): Set<ExecutorBindingListener> {
  const existing = (pool as unknown as Record<symbol, unknown>)[HOST_RESOURCES_POOL_BINDING_LISTENERS_KEY];
  if (existing instanceof Set) return existing as Set<ExecutorBindingListener>;
  const listeners = new Set<ExecutorBindingListener>();
  Object.defineProperty(pool, HOST_RESOURCES_POOL_BINDING_LISTENERS_KEY, { value: listeners, enumerable: false, configurable: true });
  return listeners;
}

function notifyExecutorBinding(root: RootObject, serverId: string): void {
  const pool = root[HOST_RESOURCES_POOL_KEY] as PoolMap | undefined;
  if (!pool) return;
  const listeners = (pool as unknown as Record<symbol, unknown>)[HOST_RESOURCES_POOL_BINDING_LISTENERS_KEY];
  if (!(listeners instanceof Set)) return;
  for (const listener of [...listeners]) {
    try { (listener as ExecutorBindingListener)(serverId); } catch { /* observers must not break binding */ }
  }
}

/**
 * R144 r2 M-06: notify the shared controller when an executor acquires its serverId (directory
 * recovery), so an online host that was previously "未就绪" is sampled immediately instead of
 * waiting for the next 5–30s interval. Returns an unsubscribe function.
 */
export function subscribeHostResourcesExecutorBinding(
  listener: ExecutorBindingListener,
  root: RootObject = globalThis as unknown as RootObject,
): () => void {
  const pool = ensurePool(root);
  const listeners = poolBindingListeners(pool);
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Registers this host installation's read-only RPC executor. */
export function registerHostResourcesExecutor(
  invoke: HostResourcesInvoke,
  root: RootObject = globalThis as unknown as RootObject,
  options: {
    invokeView?: OrchestratorViewInvoke;
    invokeControl?: SchedulerControlInvoke;
    invokeDshPolicyView?: DshPolicyViewInvoke;
    invokeDshPolicyAction?: DshPolicyActionInvoke;
    /** Wakes a still-unbound serverId resolver as soon as an online host lacks a bound executor. */
    onWake?: () => void;
    /** Alias for onWake (same single callback slot, never called twice). */
    refreshResolver?: () => void;
  } = {},
): HostResourcesPoolRegistration {
  const pool = ensurePool(root);
  const id = Symbol("host-resources-rpc-executor");
  const onWake = typeof options.onWake === "function"
    ? options.onWake
    : typeof options.refreshResolver === "function"
      ? options.refreshResolver
      : undefined;
  const entry: MutablePoolEntry = {
    serverId: null,
    invoke,
    ...(onWake ? { onWake } : {}),
    ...(typeof options.invokeView === "function" ? { invokeView: options.invokeView } : {}),
    ...(typeof options.invokeControl === "function" ? { invokeControl: options.invokeControl } : {}),
    ...(typeof options.invokeDshPolicyView === "function" ? { invokeDshPolicyView: options.invokeDshPolicyView } : {}),
    ...(typeof options.invokeDshPolicyAction === "function" ? { invokeDshPolicyAction: options.invokeDshPolicyAction } : {}),
  };
  pool.set(id, entry);
  return {
    setServerId(serverId: string): void {
      const trimmed = typeof serverId === "string" ? serverId.trim() : "";
      if (!trimmed || pool.get(id) !== entry || entry.serverId === trimmed) return;
      entry.serverId = trimmed;
      notifyExecutorBinding(root, trimmed);
    },
    unregister(): void {
      pool.delete(id);
    },
  };
}

/**
 * R250: broadcast a directory-driven wake to every still-unbound resource executor that registered
 * an onWake/refreshResolver callback. Bound executors are skipped (their resolver already finished),
 * and a throwing observer can never break directory updates. Returns the number woken.
 */
export function wakeUnboundHostResourcesExecutors(
  root: RootObject = globalThis as unknown as RootObject,
): number {
  const pool = root[HOST_RESOURCES_POOL_KEY] as PoolMap | undefined;
  if (!pool) return 0;
  let woken = 0;
  for (const entry of [...pool.values()]) {
    if (entry.serverId !== null || typeof entry.onWake !== "function") continue;
    woken += 1;
    try {
      entry.onWake();
    } catch {
      /* wake observers must never break directory updates */
    }
  }
  return woken;
}

/** Binds an existing executor id to a serverId (used by the bounded identity resolver). */
export function bindHostResourcesExecutorServerId(
  id: symbol,
  serverId: string,
  root: RootObject = globalThis as unknown as RootObject,
): boolean {
  const pool = ensurePool(root);
  const entry = pool.get(id);
  const trimmed = typeof serverId === "string" ? serverId.trim() : "";
  if (!entry || !trimmed) return false;
  if (entry.serverId !== trimmed) {
    entry.serverId = trimmed;
    notifyExecutorBinding(root, trimmed);
  }
  return true;
}

/** R200 S5: registers DSH policy view/action executors in the same shared pool (no second registry). */
export function registerDshPolicyExecutor(
  invokeView: DshPolicyViewInvoke,
  invokeAction: DshPolicyActionInvoke,
  root: RootObject = globalThis as unknown as RootObject,
): HostResourcesPoolRegistration {
  const pool = ensurePool(root);
  const id = Symbol("dsh-policy-rpc-executor");
  const entry: MutablePoolEntry = { serverId: null, invokeDshPolicyView: invokeView, invokeDshPolicyAction: invokeAction };
  pool.set(id, entry);
  return {
    setServerId(serverId: string): void {
      const trimmed = typeof serverId === "string" ? serverId.trim() : "";
      if (!trimmed || pool.get(id) !== entry || entry.serverId === trimmed) return;
      entry.serverId = trimmed;
      notifyExecutorBinding(root, trimmed);
    },
    unregister(): void {
      pool.delete(id);
    },
  };
}

/** Policy registrations in registration order; resource-only entries are ignored. */
export function getDshPolicyPoolEntries(root: RootObject = globalThis as unknown as RootObject): readonly DshPolicyPoolSnapshot[] {
  const pool = root[HOST_RESOURCES_POOL_KEY] as PoolMap | undefined;
  if (!pool) return [];
  const snapshots: DshPolicyPoolSnapshot[] = [];
  for (const [id, entry] of pool.entries()) {
    if (typeof entry.invokeDshPolicyView !== "function" || typeof entry.invokeDshPolicyAction !== "function") continue;
    snapshots.push(Object.freeze({
      id,
      serverId: entry.serverId,
      invokeView: entry.invokeDshPolicyView,
      invokeAction: entry.invokeDshPolicyAction,
    }));
  }
  return snapshots;
}

/** Resolve this host's policy binding: exact connected serverId, then an unbound registration, then first. */
export function resolveDshPolicyBinding(hostId?: string | null, root: RootObject = globalThis as unknown as RootObject): DshPolicyRpcBinding | null {
  const entries = getDshPolicyPoolEntries(root);
  const wanted = typeof hostId === "string" ? hostId.trim() : "";
  if (wanted) {
    const exact = entries.find((entry) => entry.serverId === wanted);
    if (exact) return exact;
  }
  const unresolved = entries.find((entry) => entry.serverId === null);
  const chosen = unresolved ?? entries[0];
  return chosen ?? null;
}

/** Immutable snapshots in LIFO (newest registration first) order for duplicate-serverId priority. */
export function getHostResourcesPoolEntries(
  root: RootObject = globalThis as unknown as RootObject,
): readonly HostResourcesPoolSnapshot[] {
  const pool = root[HOST_RESOURCES_POOL_KEY] as PoolMap | undefined;
  if (!pool) return [];
  const snapshots: HostResourcesPoolSnapshot[] = [];
  for (const [id, entry] of [...pool.entries()].reverse()) {
    if (typeof entry.invoke !== "function") continue;
    snapshots.push(Object.freeze({
      id,
      serverId: entry.serverId,
      invoke: entry.invoke,
      ...(entry.invokeView ? { invokeView: entry.invokeView } : {}),
      ...(entry.invokeControl ? { invokeControl: entry.invokeControl } : {}),
      ...(entry.invokeDshPolicyView ? { invokeDshPolicyView: entry.invokeDshPolicyView } : {}),
      ...(entry.invokeDshPolicyAction ? { invokeDshPolicyAction: entry.invokeDshPolicyAction } : {}),
    }));
  }
  return snapshots;
}

export class HostResourcesTimeoutError extends Error {
  readonly code = "timeout";
  constructor(timeoutMs: number) {
    super(`host resource request timed out after ${timeoutMs}ms`);
    this.name = "HostResourcesTimeoutError";
  }
}

/** Bounded per-host wait. A late rejection/resolution after the deadline is safely ignored. */
export function withHostResourcesTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  const boundedMs = Math.max(1, Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_HOST_RESOURCES_TIMEOUT_MS);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new HostResourcesTimeoutError(boundedMs));
    }, boundedMs);
    try { (timer as unknown as { unref?: () => void }).unref?.(); } catch { /* browser timer */ }
    Promise.resolve(promise).then(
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

export interface HostResourcesHostSummary {
  readonly serverId: string;
  readonly label: string;
  readonly status: string;
}

export type HostResourcesHostStatus = "pending" | "ready" | "offline" | "unavailable" | "timeout" | "error";

export interface HostResourcesHostResult {
  serverId: string;
  label: string;
  status: HostResourcesHostStatus;
  snapshot?: HostResourcesSnapshot;
  errorKind?: "timeout" | "error" | "invalid";
}

export interface PollHostResourcesOptions {
  hosts: readonly HostResourcesHostSummary[];
  entries?: readonly HostResourcesPoolSnapshot[];
  root?: RootObject;
  timeoutMs?: number;
  onHostUpdate?: (result: HostResourcesHostResult) => void;
}

/**
 * Requests every online host that has a registered executor concurrently. Each host has its own
 * bounded timeout and failure classification; results update independently via `onHostUpdate`
 * (fast hosts are never blocked by slow/errored/offline/not-installed hosts).
 */
export async function pollHostResources(options: PollHostResourcesOptions): Promise<HostResourcesHostResult[]> {
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_HOST_RESOURCES_TIMEOUT_MS);
  const entries = options.entries ?? getHostResourcesPoolEntries(options.root);
  const byServer = new Map<string, HostResourcesPoolSnapshot>();
  for (const entry of entries) {
    if (entry.serverId && !byServer.has(entry.serverId)) byServer.set(entry.serverId, entry);
  }
  return await Promise.all(
    options.hosts.map(async (host): Promise<HostResourcesHostResult> => {
      const base = { serverId: host.serverId, label: host.label || host.serverId };
      let result: HostResourcesHostResult;
      if (host.status !== "online") {
        result = { ...base, status: "offline" };
      } else {
        const entry = byServer.get(host.serverId);
        if (!entry) {
          result = { ...base, status: "unavailable" };
        } else {
          try {
            const raw = await withHostResourcesTimeout(Promise.resolve().then(() => entry.invoke()), timeoutMs);
            const parsed = hostResourcesSnapshotSchema.safeParse(raw);
            result = parsed.success
              ? { ...base, status: "ready", snapshot: parsed.data }
              : { ...base, status: "error", errorKind: "invalid" };
          } catch (error) {
            result = error instanceof HostResourcesTimeoutError
              ? { ...base, status: "timeout", errorKind: "timeout" }
              : { ...base, status: "error", errorKind: "error" };
          }
        }
      }
      try { options.onHostUpdate?.(result); } catch { /* listeners must not break isolation */ }
      return result;
    }),
  );
}
