import {
  DEFAULT_ORCHESTRATOR_VIEW_TIMEOUT_MS,
  HOST_RESOURCES_MAX_CONSECUTIVE_TRANSIENT_FAILURES,
  HOST_RESOURCES_STALE_GRACE_MS,
  getHostResourcesPoolEntries,
  pollHostResources,
  subscribeHostResourcesExecutorBinding,
  wakeUnboundHostResourcesExecutors,
  withHostResourcesTimeout,
  type HostResourcesHostResult,
  type HostResourcesHostStatus,
  type HostResourcesHostSummary,
} from "./host-resources-pool.ts";
import type { HostResourcesSnapshot } from "../shared/host-resources.ts";
import { orchestratorViewSchema, type OrchestratorView, type SetSchedulerControlInput } from "../shared/scheduler.ts";
export type { HostResourcesHostStatus } from "./host-resources-pool.ts";
export {
  DEFAULT_HOST_RESOURCES_TIMEOUT_MS,
  DEFAULT_ORCHESTRATOR_VIEW_TIMEOUT_MS,
  HOST_RESOURCES_MAX_CONSECUTIVE_TRANSIENT_FAILURES,
  HOST_RESOURCES_STALE_GRACE_MS,
} from "./host-resources-pool.ts";
export {
  DEFAULT_MOBILE_RESOURCE_BAR_STYLE,
  LEGACY_RWS_MOBILE_RESOURCE_BAR_STORAGE_KEYS,
  MOBILE_RESOURCE_BAR_STORAGE_KEY,
  MOBILE_RESOURCE_BAR_STYLE_OPTIONS,
  MOBILE_RESOURCE_BAR_STYLE_RUNTIME_KEY,
  getMobileResourceBarStyle,
  isMobileResourceBarStyle,
  readMobileResourceBarStyle,
  resetMobileResourceBarStyleRuntime,
  sanitizeMobileResourceBarStyle,
  setMobileResourceBarStyle,
  subscribeMobileResourceBarStyle,
  useMobileResourceBarStyle,
  writeMobileResourceBarStyle,
  type MobileResourceBarStyle,
  type MobileResourceBarStyleOption,
} from "./mobile-resource-bar-style.ts";

/**
 * R144: shared client-side preference + polling controller.
 *
 * One singleton per client JS runtime (keyed by `Symbol.for`) so every host installation's
 * contributed sidebar component observes the same collapse state, refresh interval, host list
 * and latest snapshots. Pure TypeScript: the React hook wires AppState/visibility and storage.
 */
export const HOST_RESOURCES_INTERVALS = [5, 10, 15, 30] as const;
/**
 * R253: the device preference schema additionally allows 3s. It is accepted by the runtime for
 * device hydration while the displayed legacy option list above stays unchanged for R164/R168/R188.
 */
export const HOST_RESOURCES_RUNTIME_INTERVALS = [3, 5, 10, 15, 30] as const;
export type HostResourcesIntervalSec = (typeof HOST_RESOURCES_RUNTIME_INTERVALS)[number];
export const DEFAULT_HOST_RESOURCES_INTERVAL_SEC: HostResourcesIntervalSec = 10;
export const DEFAULT_HOST_RESOURCES_DIRECTORY_DEBOUNCE_MS = 120;
export const DEFAULT_HOST_RESOURCES_MAX_DIRECTORY_DEBOUNCE_MS = 500;

export const HOST_RESOURCES_RUNTIME_KEY: symbol = Symbol.for(
  "paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1",
);
/**
 * R168: capabilities required from a singleton shared across Paseo plugin hot reloads.
 * R202 rework #1 (M3): v3 adds generation-scoped orchestrator single-flight + control write-back
 * protection; a complete v0.13.0 apiVersion=2 singleton must be migrated/replaced immediately.
 */
export const HOST_RESOURCES_RUNTIME_API_VERSION = 3 as const;
/** R168 r3: single authoritative list of every method the current hook/components may invoke. */
export const REQUIRED_RUNTIME_METHODS = [
  "refreshOrchestratorView",
  "controlScheduler",
  "refresh",
  "getSnapshot",
  "subscribe",
  "setStorage",
  "getState",
  "setHosts",
  "attachConsumer",
  "detachConsumer",
  "setConsumerForeground",
  "setIntervalSec",
  "setCollapsed",
  "refreshNow",
  "setSchedulerPaused",
  "cancelDoorbell",
  "dispose",
] as const;

export interface HostResourcesPreferences {
  collapsed: boolean;
  intervalSec: HostResourcesIntervalSec;
}

export interface HostResourcesPreferenceStorage {
  read(): unknown;
  write(value: HostResourcesPreferences): void;
}

export function sanitizeHostResourcesPreferences(raw: unknown): HostResourcesPreferences {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  // R148: first run (or an invalid preference) defaults to the clean one-line collapsed Style A
  // bar; an explicit boolean is always remembered as-is across reloads and host bundle instances.
  const collapsed = typeof source.collapsed === "boolean" ? source.collapsed : true;
  const candidate = Number(source.intervalSec);
  const intervalSec = (HOST_RESOURCES_RUNTIME_INTERVALS as readonly number[]).includes(candidate)
    ? (candidate as HostResourcesIntervalSec)
    : DEFAULT_HOST_RESOURCES_INTERVAL_SEC;
  return { collapsed, intervalSec };
}

export interface HostResourcesView {
  readonly serverId: string;
  readonly label: string;
  readonly status: HostResourcesHostStatus;
  readonly snapshot?: HostResourcesSnapshot;
  /** R250: controller receipt time of the last real ready snapshot (retained views keep the original). */
  readonly snapshotReceivedAt?: number;
}

export interface HostResourcesState {
  readonly collapsed: boolean;
  readonly intervalSec: HostResourcesIntervalSec;
  readonly hosts: readonly HostResourcesView[];
  readonly onlineCount: number;
  readonly peakCpuPercent: number | null;
  readonly peakMemPercent: number | null;
  readonly refreshing: boolean;
  readonly lastUpdatedAt: number | null;
  /** R202 rework #1 S1: increments exactly once when a whole resource refresh round settles. */
  readonly refreshCompletedSeq: number;
  readonly foreground: boolean;
  /** R151: authoritative controller view (null => old endpoint or unavailable, render fallback). */
  readonly orchestratorView: OrchestratorView | null;
  /** R250: receipt time of the last authoritative controller view (null before first success/after clear). */
  readonly orchestratorViewUpdatedAt: number | null;
  readonly orchestratorLoading: boolean;
  readonly orchestratorControlPending: boolean;
}

type RootObject = Record<PropertyKey, unknown>;

export interface HostResourcesControllerOptions {
  root?: RootObject;
  storage?: HostResourcesPreferenceStorage | null;
  now?: () => number;
  timeoutMs?: number;
  setIntervalFn?: (handler: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
  setTimeoutFn?: (handler: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  /** Debounce / max-wait for incremental sampling when a host newly comes online. */
  directoryDebounceMs?: number;
  maxDirectoryDebounceMs?: number;
  initialPreferences?: Partial<HostResourcesPreferences>;
}

/** R250-R2 M-2: a view's own controller identity, never borrowed from a previous controller. */
function controllerServerIdFromView(entryServerId: string | null, view: OrchestratorView): string | null {
  if (typeof entryServerId === "string" && entryServerId.trim().length > 0) return entryServerId;
  const host = view.hosts.find((candidate) => candidate.isController || candidate.isLocal);
  return host?.serverId ?? null;
}

export class HostResourcesController {
  /** Immutable capability contract version checked by getSharedHostResourcesRuntime. */
  readonly apiVersion = HOST_RESOURCES_RUNTIME_API_VERSION;
  root: RootObject;
  storage: HostResourcesPreferenceStorage | null;
  now: () => number;
  timeoutMs: number | undefined;
  setIntervalFn: (handler: () => void, ms: number) => unknown;
  clearIntervalFn: (handle: unknown) => void;
  setTimeoutFn: (handler: () => void, ms: number) => unknown;
  clearTimeoutFn: (handle: unknown) => void;
  directoryDebounceMs: number;
  maxDirectoryDebounceMs: number;

  collapsed: boolean;
  intervalSec: HostResourcesIntervalSec;
  /** R253: once a user/device explicit interval is applied, legacy localStorage must not override it. */
  intervalAuthoritative: boolean;
  hostsSummary: HostResourcesHostSummary[];
  hostOrder: string[];
  hostViews: Map<string, HostResourcesView>;
  /** Per-host online epoch: bumps on online<->offline transitions so pre-offline responses are stale. */
  hostEpochs: Map<string, number>;
  refreshing: boolean;
  lastUpdatedAt: number | null;
  refreshCompletedSeq: number;
  foreground: boolean;
  consumers: Map<symbol, boolean>;
  timer: unknown;
  followupTimer: unknown;
  pendingIncremental: Set<string>;
  pendingDebounceStartedAt: number | null;
  followupAfterInFlight: boolean;
  inFlight: Promise<void> | null;
  generation: number;
  disposed: boolean;
  listeners: Set<() => void>;
  unsubscribeExecutorBinding: () => void;
  orchestratorView: OrchestratorView | null;
  /** R250: freshness timestamp of the last valid controller view; retained across transient failures. */
  orchestratorViewUpdatedAt: number | null;
  orchestratorLoading: boolean;
  orchestratorControlPending: boolean;
  orchestratorControllerServerId: string | null;
  /** R250-R2: pool entry id that produced the current controller view (used while its serverId is still unbound). */
  orchestratorControllerEntryId: symbol | null;
  orchestratorRequestSeq: number;
  /** R250-R2: directory epoch bumped on controller online <-> non-online transitions; guards stale control/view writes. */
  orchestratorControllerEpoch: number;
  /** R202: single-flight record for read-only orchestrator view fan-out (generation-scoped). */
  orchestratorInFlight: { generation: number; promise: Promise<void> } | null;
  /** R250: per-host receipt time of the last real ready snapshot. */
  snapshotReceivedAt: Map<string, number>;
  /** R250: consecutive transient failures since the last real ready snapshot. */
  consecutiveHostFailures: Map<string, number>;
  state: HostResourcesState;

  constructor(options: HostResourcesControllerOptions = {}) {
    this.root = options.root ?? (globalThis as unknown as RootObject);
    this.storage = options.storage ?? null;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs;
    this.setIntervalFn = options.setIntervalFn ?? ((handler, ms) => setInterval(handler, ms));
    this.clearIntervalFn = options.clearIntervalFn ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
    this.setTimeoutFn = options.setTimeoutFn ?? ((handler, ms) => setTimeout(handler, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    const debounceRaw = Number(options.directoryDebounceMs ?? DEFAULT_HOST_RESOURCES_DIRECTORY_DEBOUNCE_MS);
    const maxDebounceRaw = Number(options.maxDirectoryDebounceMs ?? DEFAULT_HOST_RESOURCES_MAX_DIRECTORY_DEBOUNCE_MS);
    this.directoryDebounceMs = Number.isFinite(debounceRaw) && debounceRaw >= 0 ? debounceRaw : DEFAULT_HOST_RESOURCES_DIRECTORY_DEBOUNCE_MS;
    this.maxDirectoryDebounceMs = Number.isFinite(maxDebounceRaw) && maxDebounceRaw >= 0
      ? maxDebounceRaw
      : Math.max(DEFAULT_HOST_RESOURCES_MAX_DIRECTORY_DEBOUNCE_MS, this.directoryDebounceMs);
    let stored: unknown = null;
    try { stored = this.storage?.read() ?? null; } catch { stored = null; }
    let preferences = sanitizeHostResourcesPreferences(stored ?? {});
    if (options.initialPreferences) {
      preferences = sanitizeHostResourcesPreferences({ ...preferences, ...options.initialPreferences });
    }
    this.collapsed = preferences.collapsed;
    this.intervalSec = preferences.intervalSec;
    this.intervalAuthoritative = false;
    this.hostsSummary = [];
    this.hostOrder = [];
    this.hostViews = new Map();
    this.hostEpochs = new Map();
    this.refreshing = false;
    this.lastUpdatedAt = null;
    this.refreshCompletedSeq = 0;
    this.foreground = false;
    this.consumers = new Map();
    this.timer = null;
    this.followupTimer = null;
    this.pendingIncremental = new Set();
    this.pendingDebounceStartedAt = null;
    this.followupAfterInFlight = false;
    this.inFlight = null;
    this.generation = 0;
    this.disposed = false;
    this.listeners = new Set();
    this.orchestratorView = null;
    this.orchestratorViewUpdatedAt = null;
    this.orchestratorLoading = false;
    this.orchestratorControlPending = false;
    this.orchestratorControllerServerId = null;
    this.orchestratorControllerEntryId = null;
    this.orchestratorRequestSeq = 0;
    this.orchestratorControllerEpoch = 0;
    this.orchestratorInFlight = null;
    this.snapshotReceivedAt = new Map();
    this.consecutiveHostFailures = new Map();
    this.unsubscribeExecutorBinding = subscribeHostResourcesExecutorBinding((serverId) => {
      this.handleExecutorBound(serverId);
    }, this.root);
    this.state = this.computeState();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getState = (): HostResourcesState => this.state;

  /** useSyncExternalStore-compatible alias used by the runtime capability contract. */
  getSnapshot = (): HostResourcesState => this.state;

  computeState(): HostResourcesState {
    const hosts: HostResourcesView[] = [];
    for (const id of this.hostOrder) {
      const view = this.hostViews.get(id);
      if (view) hosts.push(view);
    }
    let onlineCount = 0;
    let peakCpuPercent: number | null = null;
    let peakMemPercent: number | null = null;
    for (const host of hosts) {
      if (host.status !== "ready" || !host.snapshot) continue;
      onlineCount += 1;
      // Peaks are independent: a host still sampling CPU can contribute a valid memory peak,
      // and unready/null CPU values never fabricate or suppress the CPU peak.
      if (host.snapshot.cpuReady && typeof host.snapshot.cpuPercent === "number") {
        peakCpuPercent = Math.max(peakCpuPercent ?? 0, host.snapshot.cpuPercent);
      }
      if (typeof host.snapshot.memPercent === "number") {
        peakMemPercent = Math.max(peakMemPercent ?? 0, host.snapshot.memPercent);
      }
    }
    return {
      collapsed: this.collapsed,
      intervalSec: this.intervalSec,
      hosts,
      onlineCount,
      peakCpuPercent,
      peakMemPercent,
      refreshing: this.refreshing,
      lastUpdatedAt: this.lastUpdatedAt,
      refreshCompletedSeq: this.refreshCompletedSeq,
      foreground: this.foreground,
      orchestratorView: this.orchestratorView,
      orchestratorViewUpdatedAt: this.orchestratorViewUpdatedAt,
      orchestratorLoading: this.orchestratorLoading,
      orchestratorControlPending: this.orchestratorControlPending,
    };
  }

  /**
   * R250-R2 M-1/M-2: the single online criterion for the controller view.
   * A controller is online iff its host exists in the current directory with status === "online".
   * While its serverId is still unresolved, the source pool entry (by entry id) is checked live:
   * a vanished entry, a bound serverId that is not online, or a directory with no online hosts all
   * mean the controller is not online.
   */
  controllerDirectoryStatus(
    summary: readonly HostResourcesHostSummary[] = this.hostsSummary,
  ): { online: boolean; serverId: string | null; entryExists: boolean } {
    const summaryHasOnline = summary.some((host) => host.status === "online");
    const entryId = this.orchestratorControllerEntryId;
    // R250-R3 R2-M1: whenever a source entry is tracked, verify pool survival and the real bound
    // serverId FIRST — even when a controller view host already yielded a non-null derived id.
    if (entryId !== null) {
      const entry = getHostResourcesPoolEntries(this.root).find((candidate) => candidate.id === entryId);
      if (!entry) return { online: false, serverId: null, entryExists: false };
      if (entry.serverId !== null) {
        const boundOnline = summary.some((host) => host.serverId === entry.serverId && host.status === "online");
        // The real bound id overrides any derived id once the entry resolves.
        if (boundOnline) this.orchestratorControllerServerId = entry.serverId;
        return {
          online: boundOnline,
          serverId: entry.serverId,
          entryExists: true,
        };
      }
      // Entry is alive but still unbound: only now may a derived id (from the view's
      // isController/isLocal host) be used for the directory online check.
      if (this.orchestratorControllerServerId !== null) {
        const derivedServerId = this.orchestratorControllerServerId;
        return {
          online: summary.some((host) => host.serverId === derivedServerId && host.status === "online"),
          serverId: derivedServerId,
          entryExists: true,
        };
      }
      // No id derivable at all: a non-empty directory with at least one online host is provisional.
      return { online: summary.length > 0 && summaryHasOnline, serverId: null, entryExists: true };
    }
    if (this.orchestratorControllerServerId !== null) {
      const serverId = this.orchestratorControllerServerId;
      return {
        online: summary.some((host) => host.serverId === serverId && host.status === "online"),
        serverId,
        entryExists: true,
      };
    }
    return { online: false, serverId: null, entryExists: false };
  }

  hasOrchestratorIdentity(): boolean {
    return this.orchestratorView !== null
      || this.orchestratorControllerServerId !== null
      || this.orchestratorControllerEntryId !== null
      || this.orchestratorViewUpdatedAt !== null;
  }

  /** Clear every remembered controller-view field. Returns whether anything changed. */
  clearOrchestratorViewState(): boolean {
    const changed = this.hasOrchestratorIdentity();
    this.orchestratorView = null;
    this.orchestratorViewUpdatedAt = null;
    this.orchestratorControllerServerId = null;
    this.orchestratorControllerEntryId = null;
    return changed;
  }

  /** R250-R2 M-3: invalidate in-flight view/control work after an offline transition. */
  invalidateOrchestratorRequests(): void {
    this.orchestratorRequestSeq += 1;
    this.orchestratorControllerEpoch += 1;
    this.orchestratorInFlight = null;
    this.orchestratorLoading = false;
    this.orchestratorControlPending = false;
  }

  /** Reconcile an existing controller identity with the live directory/pool; returns true when it was cleared. */
  reconcileOrchestratorControllerState(): boolean {
    if (!this.hasOrchestratorIdentity()) return false;
    if (this.controllerDirectoryStatus().online) return false;
    this.clearOrchestratorViewState();
    this.invalidateOrchestratorRequests();
    return true;
  }

  /**
   * R250-R2 M-3: at response write-back time verify the responding controller still exists in the
   * live directory with status === "online" (and its source entry is still registered when the
   * response itself carries no serverId). Empty hostsSummary means no directory signal is known yet,
   * preserving legacy callers/tests that never call setHosts.
   */
  canAcceptControllerResponse(serverId: string | null, entryId: symbol | null): boolean {
    const summary = this.hostsSummary;
    if (summary.length === 0) {
      if (serverId !== null) return true;
      return entryId !== null && getHostResourcesPoolEntries(this.root).some((entry) => entry.id === entryId);
    }
    if (!summary.some((host) => host.status === "online")) return false;
    if (serverId !== null) {
      return summary.some((host) => host.serverId === serverId && host.status === "online");
    }
    if (entryId === null) return false;
    const entry = getHostResourcesPoolEntries(this.root).find((candidate) => candidate.id === entryId);
    if (!entry) return false;
    if (entry.serverId !== null) {
      return summary.some((host) => host.serverId === entry.serverId && host.status === "online");
    }
    return true;
  }

  /**
   * R250: on a failed/timed-out view refresh keep the last valid controller view while it is still
   * inside the freshness window and the controller is online under the single M-1 criterion.
   * Beyond the window, or when the controller is not online (offline/error/connecting/idle/removed),
   * clear every controller-view field.
   * Returns whether state was cleared.
   */
  retainOrClearOrchestratorView(): boolean {
    const nowMs = this.now();
    if (
      this.orchestratorView !== null
      && this.orchestratorViewUpdatedAt !== null
      && this.controllerDirectoryStatus().online
    ) {
      const ageMs = nowMs - this.orchestratorViewUpdatedAt;
      if (ageMs >= 0 && ageMs <= HOST_RESOURCES_STALE_GRACE_MS) {
        return false;
      }
    }
    return this.clearOrchestratorViewState();
  }

  /**
   * R151: called when the PC detail popover opens / refreshes. Asks every connected host bundle for
   * its read-only get-orchestrator-view; the one returning role:"controller" is the deterministic
   * controller source. Old endpoints (no view executor / RPC error / invalid payload) leave
   * orchestratorView null so the popover falls back gracefully to get-host-resources snapshots.
   */
  refreshOrchestratorView(options?: boolean | { force?: boolean }): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const force = options === true || (typeof options === "object" && options !== null && options.force === true);
    const generation = this.generation;
    if (!force && this.orchestratorInFlight && this.orchestratorInFlight.generation === generation) {
      return this.orchestratorInFlight.promise;
    }
    const entries = getHostResourcesPoolEntries(this.root).filter((entry) => typeof entry.invokeView === "function");
    if (entries.length === 0) {
      this.orchestratorRequestSeq += 1;
      this.orchestratorInFlight = null;
      const wasLoading = this.orchestratorLoading;
      this.orchestratorLoading = false;
      const cleared = this.retainOrClearOrchestratorView();
      if (wasLoading || cleared) this.emit();
      return Promise.resolve();
    }
    const seq = ++this.orchestratorRequestSeq;
    const timeoutMs = this.timeoutMs ?? DEFAULT_ORCHESTRATOR_VIEW_TIMEOUT_MS;
    if (!this.orchestratorLoading) {
      this.orchestratorLoading = true;
      this.emit();
    }
    const record: { generation: number; promise: Promise<void> } = { generation, promise: Promise.resolve() };
    const run = (async () => {
      const results = await Promise.all(entries.map(async (entry) => {
        try {
          const raw = await withHostResourcesTimeout(Promise.resolve().then(() => entry.invokeView!()), timeoutMs);
          const parsed = orchestratorViewSchema.safeParse(raw);
          return parsed.success ? { entry, view: parsed.data } : { entry, view: null };
        } catch {
          return { entry, view: null };
        }
      }));
      if (this.disposed || generation !== this.generation || seq !== this.orchestratorRequestSeq) return;
      // Rework #1 S2: while a control mutation is pending, a read-only result (even one started
      // after the control began) must never overwrite the current state; the authoritative control
      // response wins. Clear only this gated read's loading flag.
      if (this.orchestratorControlPending) {
        this.orchestratorLoading = false;
        this.emit();
        return;
      }
      const controller = results.find((item) => item.view?.role === "controller" && item.entry.serverId) ?? results.find((item) => item.view?.role === "controller");
      this.orchestratorLoading = false;
      if (controller?.view) {
        const controllerServerId = controllerServerIdFromView(controller.entry.serverId, controller.view);
        if (this.canAcceptControllerResponse(controllerServerId, controller.entry.id)) {
          this.orchestratorView = controller.view;
          this.orchestratorControllerServerId = controllerServerId;
          this.orchestratorControllerEntryId = controller.entry.id;
          this.orchestratorViewUpdatedAt = this.now();
        } else {
          // R250-R2 M-3: never write back a response whose controller is not online now.
          this.retainOrClearOrchestratorView();
        }
      } else {
        this.retainOrClearOrchestratorView();
      }
      this.emit();
    })().finally(() => {
      if (this.orchestratorInFlight === record) this.orchestratorInFlight = null;
    });
    record.promise = run;
    this.orchestratorInFlight = record;
    return run;
  }

  /** R151: pause/resume or owner-scoped doorbell cancel through set-scheduler-control. */
  async controlScheduler(input: SetSchedulerControlInput): Promise<boolean> {
    if (this.disposed || this.orchestratorControlPending) return false;
    const entries = getHostResourcesPoolEntries(this.root).filter((entry) => typeof entry.invokeControl === "function");
    const entry = entries.find((candidate) => candidate.serverId !== null && candidate.serverId === this.orchestratorControllerServerId)
      ?? (this.orchestratorControllerEntryId !== null ? entries.find((candidate) => candidate.id === this.orchestratorControllerEntryId) : undefined)
      ?? (entries.length === 1 ? entries[0] : undefined);
    if (!entry) return false;
    const timeoutMs = this.timeoutMs ?? DEFAULT_ORCHESTRATOR_VIEW_TIMEOUT_MS;
    const controlEpoch = this.orchestratorControllerEpoch;
    const controlGeneration = this.generation;
    this.orchestratorControlPending = true;
    // R202: a control mutation supersedes older read-only view generations, so a slow pre-control
    // response can never overwrite the authoritative post-control state.
    this.orchestratorRequestSeq += 1;
    this.orchestratorInFlight = null;
    this.orchestratorLoading = false;
    this.emit();
    try {
      const raw = await withHostResourcesTimeout(Promise.resolve().then(() => entry.invokeControl!(input)), timeoutMs);
      const parsed = orchestratorViewSchema.safeParse(raw);
      if (this.disposed) return false;
      // R250-R3 R2-M2: a control response is valid only if neither the controller epoch nor the
      // foreground/background generation changed while it was in flight.
      if (controlEpoch !== this.orchestratorControllerEpoch || controlGeneration !== this.generation) return false;
      if (parsed.success) {
        const controllerServerId = controllerServerIdFromView(entry.serverId, parsed.data);
        if (!this.canAcceptControllerResponse(controllerServerId, entry.id)) return false;
        this.orchestratorRequestSeq += 1;
        this.orchestratorInFlight = null;
        this.orchestratorLoading = false;
        this.orchestratorView = parsed.data;
        this.orchestratorControllerServerId = controllerServerId;
        this.orchestratorControllerEntryId = entry.id;
        this.orchestratorViewUpdatedAt = this.now();
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      if (!this.disposed && controlEpoch === this.orchestratorControllerEpoch && this.orchestratorControlPending) {
        this.orchestratorControlPending = false;
        this.emit();
      }
    }
  }

  /** Convenience capabilities part of the hot-reload runtime contract. */
  refreshNow(): Promise<void> {
    return this.refresh();
  }

  setSchedulerPaused(paused: boolean): Promise<boolean> {
    return this.controlScheduler({ action: "set_paused", paused });
  }

  cancelDoorbell(controllerAgentId: string, waitKey: string): Promise<boolean> {
    return this.controlScheduler({ action: "cancel_doorbell", controllerAgentId, waitKey });
  }

  emit(): void {
    this.state = this.computeState();
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* a broken subscriber must not break polling */ }
    }
  }

  persist(): void {
    try { this.storage?.write({ collapsed: this.collapsed, intervalSec: this.intervalSec }); } catch { /* best effort */ }
  }

  setStorage(storage: HostResourcesPreferenceStorage | null): void {
    this.storage = storage;
    let stored: unknown = null;
    try { stored = storage?.read() ?? null; } catch { stored = null; }
    // No persisted document (first run / native fallback): keep in-memory preferences instead
    // of resetting an already-interacted shared runtime back to defaults.
    if (stored === null || stored === undefined) return;
    const preferences = sanitizeHostResourcesPreferences(stored ?? {});
    // R253: an explicit device/user interval is authoritative over the old web mirror.
    const nextInterval = this.intervalAuthoritative ? this.intervalSec : preferences.intervalSec;
    const changed = preferences.collapsed !== this.collapsed || nextInterval !== this.intervalSec;
    this.collapsed = preferences.collapsed;
    this.intervalSec = nextInterval;
    if (changed) {
      this.emit();
      if (this.foreground) {
        this.clearTimer();
        this.startTimer();
      }
    }
  }

  setCollapsed(collapsed: boolean): void {
    const next = Boolean(collapsed);
    if (next === this.collapsed || this.disposed) return;
    this.collapsed = next;
    this.emit();
    this.persist();
  }

  setIntervalSec(intervalSec: number): void {
    if (this.disposed) return;
    const candidate = Number(intervalSec);
    if (!(HOST_RESOURCES_RUNTIME_INTERVALS as readonly number[]).includes(candidate)) return;
    this.intervalAuthoritative = true;
    const next = candidate as HostResourcesIntervalSec;
    if (next === this.intervalSec) return;
    this.intervalSec = next;
    this.emit();
    this.persist();
    if (this.foreground) {
      this.clearTimer();
      this.startTimer();
    }
  }

  attachConsumer(id: symbol): void {
    if (this.disposed) return;
    if (!this.consumers.has(id)) this.consumers.set(id, false);
  }

  detachConsumer(id: symbol): void {
    this.consumers.delete(id);
    this.updateForeground();
  }

  setConsumerForeground(id: symbol, active: boolean): void {
    if (this.disposed) return;
    if (!this.consumers.has(id) && !active) return;
    this.consumers.set(id, Boolean(active));
    this.updateForeground();
  }

  /**
   * R250-R2 S-1: before a foreground refresh starts, drop stale orchestrator views and ready host
   * snapshots older than the freshness grace window. Online stale hosts go back to pending so old
   * numbers are never flashed on return from background while the fresh sample is in flight.
   */
  pruneStaleForegroundState(nowMs: number = this.now()): boolean {
    let pruned = this.retainOrClearOrchestratorView();
    for (const [id, view] of [...this.hostViews.entries()]) {
      if (view.status !== "ready" || !view.snapshot) continue;
      const receivedAt = this.snapshotReceivedAt.get(id) ?? view.snapshotReceivedAt;
      const ageMs = typeof receivedAt === "number" && Number.isFinite(receivedAt) ? nowMs - receivedAt : Number.NaN;
      if (Number.isFinite(ageMs) && ageMs <= HOST_RESOURCES_STALE_GRACE_MS) continue;
      const label = this.hostsSummary.find((host) => host.serverId === id)?.label ?? view.label;
      this.hostViews.set(id, { serverId: id, label, status: "pending" });
      this.snapshotReceivedAt.delete(id);
      this.consecutiveHostFailures.delete(id);
      pruned = true;
    }
    return pruned;
  }

  updateForeground(): void {
    if (this.disposed) return;
    const next = this.consumers.size > 0 && [...this.consumers.values()].some(Boolean);
    if (next === this.foreground) return;
    this.foreground = next;
    if (next) {
      // R250-R2 S-1: prune before emitting/refreshing so foreground never shows stale readings.
      // R250-R3 R2-M2: if anything was pruned, invalidate in-flight view/control work so a
      // response started before background can never revive the overage view or advance timestamps.
      if (this.pruneStaleForegroundState(this.now())) this.invalidateOrchestratorRequests();
      this.emit();
      this.startTimer();
      void this.refresh();
    } else {
      this.clearTimer();
      this.resetIncrementalTracking();
      this.generation += 1;
      this.inFlight = null;
      this.refreshing = false;
      this.emit();
    }
  }

  clearTimer(): void {
    if (this.timer === null) return;
    const handle = this.timer;
    this.timer = null;
    try { this.clearIntervalFn(handle); } catch { /* ignore */ }
  }

  clearFollowupTimer(): void {
    if (this.followupTimer === null) return;
    const handle = this.followupTimer;
    this.followupTimer = null;
    try { this.clearTimeoutFn(handle); } catch { /* ignore */ }
  }

  resetIncrementalTracking(): void {
    this.clearFollowupTimer();
    this.pendingIncremental.clear();
    this.pendingDebounceStartedAt = null;
    this.followupAfterInFlight = false;
  }

  startTimer(): void {
    if (!this.foreground || this.disposed || this.timer !== null) return;
    this.timer = this.setIntervalFn(() => {
      try { void this.refresh(); } catch { /* refresh never throws */ }
    }, this.intervalSec * 1000);
  }

  /**
   * Bounded debounce for directory changes that add newly online hosts. Each burst coalesces
   * into one incremental sample; a max-wait bound prevents perpetual starvation under a
   * continuous stream of directory updates (anti-storm), without waiting for the 5–30s interval.
   */
  scheduleIncrementalFollowup(): void {
    if (!this.foreground || this.disposed) return;
    const nowMs = this.now();
    if (this.pendingDebounceStartedAt === null) this.pendingDebounceStartedAt = nowMs;
    this.clearFollowupTimer();
    const elapsed = Math.max(0, nowMs - this.pendingDebounceStartedAt);
    const remainingMaxWait = Math.max(0, this.maxDirectoryDebounceMs - elapsed);
    const delayMs = Math.max(0, Math.min(this.directoryDebounceMs, remainingMaxWait));
    this.followupTimer = this.setTimeoutFn(() => {
      this.followupTimer = null;
      this.pendingDebounceStartedAt = null;
      this.fireIncrementalFollowup();
    }, delayMs);
  }

  fireIncrementalFollowup(): void {
    if (this.disposed || !this.foreground) return;
    if (this.pendingIncremental.size === 0) return;
    if (this.inFlight) {
      // Single-flight: never overlap; run the incremental sample as soon as the current poll settles.
      this.followupAfterInFlight = true;
      return;
    }
    void this.refreshIncremental([...this.pendingIncremental]);
  }

  /**
   * M-06 recovery: an executor acquired its serverId after the bounded resolver retried (or the
   * directory observer woke it). If its host is online but was not ready yet, include it in the
   * next bounded incremental sample immediately — no waiting for the 5–30s polling interval.
   */
  handleExecutorBound(serverId: string): void {
    if (this.disposed) return;
    // R250-R2 M-2: an unresolved controller entry may have just bound a serverId; re-check its
    // online status immediately even while backgrounded.
    if (this.reconcileOrchestratorControllerState()) this.emit();
    if (!this.foreground) return;
    const summary = this.hostsSummary.find((host) => host.serverId === serverId && host.status === "online");
    if (!summary) return;
    const existing = this.hostViews.get(serverId);
    if (existing && existing.status === "ready") return;
    this.pendingIncremental.add(serverId);
    this.scheduleIncrementalFollowup();
  }

  continueFollowup(generation: number): void {
    if (this.disposed || generation !== this.generation) return;
    if (!this.foreground || !this.followupAfterInFlight) return;
    this.followupAfterInFlight = false;
    if (this.pendingIncremental.size === 0) return;
    void this.refreshIncremental([...this.pendingIncremental]);
  }

  setHosts(nextHosts: readonly HostResourcesHostSummary[]): void {
    if (this.disposed) return;
    const normalized: HostResourcesHostSummary[] = (Array.isArray(nextHosts) ? nextHosts : [])
      .filter((host) => host && typeof host.serverId === "string" && host.serverId.length > 0)
      .map((host) => ({ serverId: host.serverId, label: host.label || host.serverId, status: host.status || "offline" }));
    const signature = (list: readonly HostResourcesHostSummary[]) => list.map((host) => `${host.serverId}\u0000${host.label}\u0000${host.status}`).join("\u0001");
    if (signature(normalized) === signature(this.hostsSummary)) {
      // R250-R2 M-2: even with an unchanged directory signature, a vanished source entry or a
      // newly bound non-online serverId must clear an unresolved controller view immediately.
      if (this.reconcileOrchestratorControllerState()) this.emit();
      return;
    }
    const hadControllerIdentity = this.hasOrchestratorIdentity();
    const previousControllerOnline = this.controllerDirectoryStatus(this.hostsSummary).online;
    const previousById = new Map(this.hostsSummary.map((host) => [host.serverId, host]));
    const nextEpochs = new Map(this.hostEpochs);
    const newlyOnline: string[] = [];
    for (const host of normalized) {
      if (host.status !== "online") continue;
      const previousHost = previousById.get(host.serverId);
      if (!previousHost || previousHost.status !== "online") newlyOnline.push(host.serverId);
    }
    const previous = this.hostViews;
    const nextViews = new Map<string, HostResourcesView>();
    const nextOrder: string[] = [];
    for (const host of normalized) {
      if (nextOrder.includes(host.serverId)) continue;
      nextOrder.push(host.serverId);
      const existing = previous.get(host.serverId);
      if (host.status !== "online") {
        nextViews.set(host.serverId, { serverId: host.serverId, label: host.label, status: "offline" });
      } else if (existing && existing.status === "ready" && existing.snapshot) {
        const receivedAt = this.snapshotReceivedAt.get(host.serverId) ?? existing.snapshotReceivedAt;
        if (typeof receivedAt === "number" && Number.isFinite(receivedAt)) this.snapshotReceivedAt.set(host.serverId, receivedAt);
        nextViews.set(host.serverId, {
          serverId: host.serverId,
          label: host.label,
          status: "ready",
          snapshot: existing.snapshot,
          ...(typeof receivedAt === "number" && Number.isFinite(receivedAt) ? { snapshotReceivedAt: receivedAt } : {}),
        });
      } else {
        nextViews.set(host.serverId, { serverId: host.serverId, label: host.label, status: "pending" });
      }
    }
    const onlineIds = new Set(normalized.filter((host) => host.status === "online").map((host) => host.serverId));
    for (const id of [...this.snapshotReceivedAt.keys()]) {
      if (!onlineIds.has(id)) this.snapshotReceivedAt.delete(id);
    }
    for (const id of [...this.consecutiveHostFailures.keys()]) {
      if (!onlineIds.has(id)) this.consecutiveHostFailures.delete(id);
    }
    this.hostsSummary = normalized;
    this.hostOrder = nextOrder;
    this.hostViews = nextViews;
    for (const host of normalized) {
      const previousHost = previousById.get(host.serverId);
      const wasOnline = previousHost?.status === "online";
      const isOnline = host.status === "online";
      if (!previousHost || wasOnline !== isOnline) {
        nextEpochs.set(host.serverId, (nextEpochs.get(host.serverId) ?? 0) + 1);
      }
    }
    this.hostEpochs = nextEpochs;
    // R250-R2 M-1/M-3: one online criterion (exists in current directory with status === "online").
    // Any non-online status (offline/error/connecting/idle) or removal clears immediately and
    // invalidates in-flight view/control work; an online <-> non-online transition always bumps the
    // request seq/epoch so pre-transition responses can never write back or revive the old view.
    const nextControllerStatus = this.controllerDirectoryStatus(normalized);
    if (!nextControllerStatus.online) {
      if (hadControllerIdentity) {
        this.clearOrchestratorViewState();
        this.invalidateOrchestratorRequests();
      }
    } else if (hadControllerIdentity && !previousControllerOnline) {
      this.invalidateOrchestratorRequests();
    }
    this.emit();
    // R250: directory-driven self-heal. When an online host has no bound executor yet, wake every
    // still-unbound resolver immediately instead of waiting for its 5s capped retry cadence.
    const boundServerIds = new Set<string>();
    for (const entry of getHostResourcesPoolEntries(this.root)) {
      if (entry.serverId !== null) boundServerIds.add(entry.serverId);
    }
    if (normalized.some((host) => host.status === "online" && !boundServerIds.has(host.serverId))) {
      wakeUnboundHostResourcesExecutors(this.root);
    }
    if (this.foreground) {
      for (const id of [...this.pendingIncremental]) {
        const stillOnline = normalized.some((host) => host.serverId === id && host.status === "online");
        if (!stillOnline) this.pendingIncremental.delete(id);
      }
      if (newlyOnline.length > 0) {
        for (const id of newlyOnline) this.pendingIncremental.add(id);
        this.scheduleIncrementalFollowup();
      } else if (this.pendingIncremental.size === 0 && this.followupTimer !== null) {
        this.clearFollowupTimer();
        this.pendingDebounceStartedAt = null;
      }
    }
  }

  applyHostResult(result: HostResourcesHostResult, expectedEpoch?: number): void {
    const currentHost = this.hostsSummary.find((host) => host.serverId === result.serverId);
    if (!currentHost || !this.hostOrder.includes(result.serverId)) return;
    if (expectedEpoch !== undefined && (this.hostEpochs.get(result.serverId) ?? 0) !== expectedEpoch) {
      // A request started before the host went offline/removed/re-online: never let it overwrite
      // the newer directory generation (the incremental followup samples the new generation).
      return;
    }
    // Re-check the live directory at write-back time: a late response from a host that has
    // gone offline (or been removed) must never resurrect it as ready or count it online.
    if (currentHost.status !== "online") {
      this.snapshotReceivedAt.delete(result.serverId);
      this.consecutiveHostFailures.delete(result.serverId);
      const existing = this.hostViews.get(result.serverId);
      if (!existing || existing.status !== "offline" || existing.label !== currentHost.label) {
        this.hostViews.set(result.serverId, { serverId: result.serverId, label: currentHost.label, status: "offline" });
        this.emit();
      }
      return;
    }
    const label = currentHost.label || result.label;
    const nowMs = this.now();
    if (result.status === "ready" && result.snapshot) {
      this.consecutiveHostFailures.delete(result.serverId);
      this.snapshotReceivedAt.set(result.serverId, nowMs);
      this.hostViews.set(result.serverId, {
        serverId: result.serverId,
        label,
        status: "ready",
        snapshot: result.snapshot,
        snapshotReceivedAt: nowMs,
      });
      this.lastUpdatedAt = nowMs;
    } else if (result.status === "timeout" || result.status === "error" || result.status === "unavailable") {
      const failures = (this.consecutiveHostFailures.get(result.serverId) ?? 0) + 1;
      this.consecutiveHostFailures.set(result.serverId, failures);
      const existing = this.hostViews.get(result.serverId);
      const receivedAt = this.snapshotReceivedAt.get(result.serverId) ?? existing?.snapshotReceivedAt;
      const ageMs = typeof receivedAt === "number" && Number.isFinite(receivedAt) ? nowMs - receivedAt : Number.NaN;
      const hasFreshReadySnapshot =
        existing?.status === "ready"
        && existing.snapshot !== undefined
        && typeof receivedAt === "number"
        && Number.isFinite(receivedAt)
        && ageMs >= 0
        && ageMs <= HOST_RESOURCES_STALE_GRACE_MS;
      if (
        hasFreshReadySnapshot
        && existing
        && existing.snapshot
        && failures <= HOST_RESOURCES_MAX_CONSECUTIVE_TRANSIENT_FAILURES
      ) {
        // R250: retain the last real ready snapshot for up to two consecutive transient failures
        // inside the freshness window. Its original receipt time is never faked forward.
        this.snapshotReceivedAt.set(result.serverId, receivedAt as number);
        this.hostViews.set(result.serverId, {
          serverId: result.serverId,
          label,
          status: "ready",
          snapshot: existing.snapshot,
          snapshotReceivedAt: receivedAt as number,
        });
      } else {
        this.snapshotReceivedAt.delete(result.serverId);
        this.hostViews.set(result.serverId, {
          serverId: result.serverId,
          label,
          status: result.status,
        });
      }
    } else {
      this.snapshotReceivedAt.delete(result.serverId);
      this.consecutiveHostFailures.delete(result.serverId);
      this.hostViews.set(result.serverId, {
        serverId: result.serverId,
        label,
        status: result.status,
      });
    }
    this.emit();
  }

  /** Rework #1 S1: one token advance per settled whole-round (or partial incremental) refresh. */
  finishRefreshRound(generation: number): void {
    if (this.disposed || generation !== this.generation) return;
    this.refreshing = false;
    this.refreshCompletedSeq += 1;
    this.emit();
  }

  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    if (this.hostsSummary.length === 0) return Promise.resolve();
    // A full poll covers every current online host, so it supersedes any queued incremental sample.
    this.resetIncrementalTracking();
    const generation = this.generation;
    const hostsSnapshot = this.hostsSummary.slice();
    const expectedEpochs = new Map(hostsSnapshot.map((host) => [host.serverId, this.hostEpochs.get(host.serverId) ?? 0]));
    this.refreshing = true;
    this.emit();
    let run: Promise<void>;
    run = pollHostResources({
      hosts: hostsSnapshot,
      root: this.root,
      timeoutMs: this.timeoutMs,
      onHostUpdate: (result) => {
        if (this.disposed || generation !== this.generation) return;
        this.applyHostResult(result, expectedEpochs.get(result.serverId));
      },
    }).then(
      () => this.finishRefreshRound(generation),
      () => this.finishRefreshRound(generation),
    ).finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
        this.continueFollowup(generation);
      }
    });
    this.inFlight = run;
    return run;
  }

  /** Poll only the newly online host ids (incremental directory-driven sample). */
  refreshIncremental(serverIds: readonly string[]): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.inFlight) {
      this.followupAfterInFlight = true;
      return this.inFlight;
    }
    const wanted = new Set(serverIds);
    const targets = this.hostsSummary.filter((host) => wanted.has(host.serverId) && host.status === "online");
    for (const id of wanted) this.pendingIncremental.delete(id);
    if (targets.length === 0) return Promise.resolve();
    const generation = this.generation;
    const expectedEpochs = new Map(targets.map((host) => [host.serverId, this.hostEpochs.get(host.serverId) ?? 0]));
    this.refreshing = true;
    this.emit();
    let run: Promise<void>;
    run = pollHostResources({
      hosts: targets,
      root: this.root,
      timeoutMs: this.timeoutMs,
      onHostUpdate: (result) => {
        if (this.disposed || generation !== this.generation) return;
        this.applyHostResult(result, expectedEpochs.get(result.serverId));
      },
    }).then(
      () => this.finishRefreshRound(generation),
      () => this.finishRefreshRound(generation),
    ).finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
        this.continueFollowup(generation);
      }
    });
    this.inFlight = run;
    return run;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.orchestratorRequestSeq += 1;
    this.orchestratorControllerEpoch += 1;
    this.orchestratorInFlight = null;
    this.orchestratorLoading = false;
    this.orchestratorControlPending = false;
    this.orchestratorView = null;
    this.orchestratorViewUpdatedAt = null;
    this.orchestratorControllerServerId = null;
    this.orchestratorControllerEntryId = null;
    this.clearTimer();
    this.resetIncrementalTracking();
    try { this.unsubscribeExecutorBinding(); } catch { /* best effort */ }
    this.inFlight = null;
    this.refreshing = false;
    this.consumers.clear();
    this.foreground = false;
    this.hostViews.clear();
    this.hostEpochs.clear();
    this.hostOrder = [];
    this.hostsSummary = [];
    this.lastUpdatedAt = null;
    this.snapshotReceivedAt.clear();
    this.consecutiveHostFailures.clear();
    this.listeners.clear();
    // R250-R2 S-1: publish the cleared state immediately so getState() never returns stale values.
    this.state = this.computeState();
  }
}

export function getSharedHostResourcesRuntime(options: HostResourcesControllerOptions = {}): HostResourcesController {
  const root = options.root ?? (globalThis as unknown as RootObject);
  const existing = root[HOST_RESOURCES_RUNTIME_KEY] as Partial<HostResourcesController> | undefined;
  if (isCurrentHostResourcesRuntime(existing)) {
    if (options.storage && existing.storage !== options.storage) existing.setStorage(options.storage);
    return existing;
  }
  // R168: Paseo hot-updates plugin client bundles without restarting the desktop JS process. A
  // previous bundle may have left an instance without newer methods (refreshOrchestratorView,
  // controlScheduler, ...). Migrate what is safe to read, stop old timers/subscriptions, then
  // replace the singleton in place so every current component receives the complete API.
  const migrated: Partial<HostResourcesPreferences> = {};
  if (existing && typeof existing === "object") {
    const legacyInterval = Number(existing.intervalSec);
    if ((HOST_RESOURCES_RUNTIME_INTERVALS as readonly number[]).includes(legacyInterval)) {
      migrated.intervalSec = legacyInterval as HostResourcesIntervalSec;
    }
    if (typeof existing.collapsed === "boolean") migrated.collapsed = existing.collapsed;
    if (typeof existing.dispose === "function") {
      try { existing.dispose(); } catch { /* a broken legacy instance must never block self-heal */ }
    }
  }
  const controller = new HostResourcesController({
    ...options,
    initialPreferences: { ...migrated, ...(options.initialPreferences ?? {}) },
  });
  root[HOST_RESOURCES_RUNTIME_KEY] = controller;
  return controller;
}

function isCurrentHostResourcesRuntime(candidate: Partial<HostResourcesController> | undefined): candidate is HostResourcesController {
  if (!candidate || typeof candidate !== "object") return false;
  if (typeof candidate.apiVersion !== "number" || candidate.apiVersion < HOST_RESOURCES_RUNTIME_API_VERSION) return false;
  const record = candidate as unknown as Record<string, unknown>;
  return REQUIRED_RUNTIME_METHODS.every((method) => typeof record[method] === "function");
}

export function resetSharedHostResourcesRuntime(root: RootObject = globalThis as unknown as RootObject): void {
  const existing = root[HOST_RESOURCES_RUNTIME_KEY] as HostResourcesController | undefined;
  if (existing && typeof existing.dispose === "function") {
    try { existing.dispose(); } catch { /* best effort */ }
  }
  delete root[HOST_RESOURCES_RUNTIME_KEY];
}
