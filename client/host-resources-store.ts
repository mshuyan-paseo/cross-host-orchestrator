import {
  pollHostResources,
  type HostResourcesHostResult,
  type HostResourcesHostStatus,
  type HostResourcesHostSummary,
} from "./host-resources-pool.ts";
import type { HostResourcesSnapshot } from "../shared/host-resources.ts";
export type { HostResourcesHostStatus } from "./host-resources-pool.ts";

/**
 * R144: shared client-side preference + polling controller.
 *
 * One singleton per client JS runtime (keyed by `Symbol.for`) so every host installation's
 * contributed sidebar component observes the same collapse state, refresh interval, host list
 * and latest snapshots. Pure TypeScript: the React hook wires AppState/visibility and storage.
 */
export const HOST_RESOURCES_INTERVALS = [5, 10, 15, 30] as const;
export type HostResourcesIntervalSec = (typeof HOST_RESOURCES_INTERVALS)[number];
export const DEFAULT_HOST_RESOURCES_INTERVAL_SEC: HostResourcesIntervalSec = 10;

export const HOST_RESOURCES_RUNTIME_KEY: symbol = Symbol.for(
  "paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1",
);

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
  const collapsed = source.collapsed === true;
  const candidate = Number(source.intervalSec);
  const intervalSec = (HOST_RESOURCES_INTERVALS as readonly number[]).includes(candidate)
    ? (candidate as HostResourcesIntervalSec)
    : DEFAULT_HOST_RESOURCES_INTERVAL_SEC;
  return { collapsed, intervalSec };
}

export interface HostResourcesView {
  readonly serverId: string;
  readonly label: string;
  readonly status: HostResourcesHostStatus;
  readonly snapshot?: HostResourcesSnapshot;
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
  readonly foreground: boolean;
}

type RootObject = Record<PropertyKey, unknown>;

export interface HostResourcesControllerOptions {
  root?: RootObject;
  storage?: HostResourcesPreferenceStorage | null;
  now?: () => number;
  timeoutMs?: number;
  setIntervalFn?: (handler: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
  initialPreferences?: Partial<HostResourcesPreferences>;
}

export class HostResourcesController {
  root: RootObject;
  storage: HostResourcesPreferenceStorage | null;
  now: () => number;
  timeoutMs: number | undefined;
  setIntervalFn: (handler: () => void, ms: number) => unknown;
  clearIntervalFn: (handle: unknown) => void;

  collapsed: boolean;
  intervalSec: HostResourcesIntervalSec;
  hostsSummary: HostResourcesHostSummary[];
  hostOrder: string[];
  hostViews: Map<string, HostResourcesView>;
  refreshing: boolean;
  lastUpdatedAt: number | null;
  foreground: boolean;
  consumers: Map<symbol, boolean>;
  timer: unknown;
  inFlight: Promise<void> | null;
  generation: number;
  disposed: boolean;
  listeners: Set<() => void>;
  state: HostResourcesState;

  constructor(options: HostResourcesControllerOptions = {}) {
    this.root = options.root ?? (globalThis as unknown as RootObject);
    this.storage = options.storage ?? null;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs;
    this.setIntervalFn = options.setIntervalFn ?? ((handler, ms) => setInterval(handler, ms));
    this.clearIntervalFn = options.clearIntervalFn ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
    let stored: unknown = null;
    try { stored = this.storage?.read() ?? null; } catch { stored = null; }
    let preferences = sanitizeHostResourcesPreferences(stored ?? {});
    if (options.initialPreferences) {
      preferences = sanitizeHostResourcesPreferences({ ...preferences, ...options.initialPreferences });
    }
    this.collapsed = preferences.collapsed;
    this.intervalSec = preferences.intervalSec;
    this.hostsSummary = [];
    this.hostOrder = [];
    this.hostViews = new Map();
    this.refreshing = false;
    this.lastUpdatedAt = null;
    this.foreground = false;
    this.consumers = new Map();
    this.timer = null;
    this.inFlight = null;
    this.generation = 0;
    this.disposed = false;
    this.listeners = new Set();
    this.state = this.computeState();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getState = (): HostResourcesState => this.state;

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
      if (host.snapshot.cpuReady) peakCpuPercent = Math.max(peakCpuPercent ?? 0, host.snapshot.cpuPercent);
      peakMemPercent = Math.max(peakMemPercent ?? 0, host.snapshot.memPercent);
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
      foreground: this.foreground,
    };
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
    const changed = preferences.collapsed !== this.collapsed || preferences.intervalSec !== this.intervalSec;
    this.collapsed = preferences.collapsed;
    this.intervalSec = preferences.intervalSec;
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
    if (!(HOST_RESOURCES_INTERVALS as readonly number[]).includes(candidate)) return;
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

  updateForeground(): void {
    if (this.disposed) return;
    const next = this.consumers.size > 0 && [...this.consumers.values()].some(Boolean);
    if (next === this.foreground) return;
    this.foreground = next;
    if (next) {
      this.emit();
      this.startTimer();
      void this.refresh();
    } else {
      this.clearTimer();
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

  startTimer(): void {
    if (!this.foreground || this.disposed || this.timer !== null) return;
    this.timer = this.setIntervalFn(() => {
      try { void this.refresh(); } catch { /* refresh never throws */ }
    }, this.intervalSec * 1000);
  }

  setHosts(nextHosts: readonly HostResourcesHostSummary[]): void {
    if (this.disposed) return;
    const normalized: HostResourcesHostSummary[] = (Array.isArray(nextHosts) ? nextHosts : [])
      .filter((host) => host && typeof host.serverId === "string" && host.serverId.length > 0)
      .map((host) => ({ serverId: host.serverId, label: host.label || host.serverId, status: host.status || "offline" }));
    const signature = (list: readonly HostResourcesHostSummary[]) => list.map((host) => `${host.serverId}\u0000${host.label}\u0000${host.status}`).join("\u0001");
    if (signature(normalized) === signature(this.hostsSummary)) return;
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
        nextViews.set(host.serverId, { serverId: host.serverId, label: host.label, status: "ready", snapshot: existing.snapshot });
      } else {
        nextViews.set(host.serverId, { serverId: host.serverId, label: host.label, status: "pending" });
      }
    }
    this.hostsSummary = normalized;
    this.hostOrder = nextOrder;
    this.hostViews = nextViews;
    this.emit();
    if (this.foreground) void this.refresh();
  }

  applyHostResult(result: HostResourcesHostResult): void {
    if (!this.hostOrder.includes(result.serverId)) return;
    if (result.status === "ready" && result.snapshot) {
      this.hostViews.set(result.serverId, {
        serverId: result.serverId,
        label: result.label,
        status: "ready",
        snapshot: result.snapshot,
      });
      this.lastUpdatedAt = this.now();
    } else {
      this.hostViews.set(result.serverId, {
        serverId: result.serverId,
        label: result.label,
        status: result.status,
      });
    }
    this.emit();
  }

  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    if (this.hostsSummary.length === 0) return Promise.resolve();
    const generation = this.generation;
    const hostsSnapshot = this.hostsSummary.slice();
    this.refreshing = true;
    this.emit();
    let run: Promise<void>;
    run = pollHostResources({
      hosts: hostsSnapshot,
      root: this.root,
      timeoutMs: this.timeoutMs,
      onHostUpdate: (result) => {
        if (this.disposed || generation !== this.generation) return;
        this.applyHostResult(result);
      },
    }).then(
      () => {
        if (this.disposed || generation !== this.generation) return;
        this.refreshing = false;
        this.emit();
      },
      () => {
        if (this.disposed || generation !== this.generation) return;
        this.refreshing = false;
        this.emit();
      },
    ).finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.clearTimer();
    this.inFlight = null;
    this.refreshing = false;
    this.consumers.clear();
    this.foreground = false;
    this.listeners.clear();
  }
}

export function getSharedHostResourcesRuntime(options: HostResourcesControllerOptions = {}): HostResourcesController {
  const root = options.root ?? (globalThis as unknown as RootObject);
  const existing = root[HOST_RESOURCES_RUNTIME_KEY] as HostResourcesController | undefined;
  if (existing && typeof existing.getState === "function" && typeof existing.subscribe === "function") {
    if (options.storage && existing.storage !== options.storage) existing.setStorage(options.storage);
    return existing;
  }
  const controller = new HostResourcesController(options);
  root[HOST_RESOURCES_RUNTIME_KEY] = controller;
  return controller;
}

export function resetSharedHostResourcesRuntime(root: RootObject = globalThis as unknown as RootObject): void {
  const existing = root[HOST_RESOURCES_RUNTIME_KEY] as HostResourcesController | undefined;
  if (existing && typeof existing.dispose === "function") {
    try { existing.dispose(); } catch { /* best effort */ }
  }
  delete root[HOST_RESOURCES_RUNTIME_KEY];
}
