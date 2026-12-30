import {
  HOST_RESOURCES_LEGACY_WEB_STORAGE_KEY,
  applyResourceBarDevicePreferencePatch,
  sanitizeResourceBarDeviceIntervalSec,
  sanitizeResourceBarDevicePreferences,
  sanitizeResourceBarDeviceStyle,
  type HostResourcesDevicePreferences,
  type ResourceBarDeviceIntervalSec,
} from "../shared/device-preferences.ts";
import {
  applyMobileResourceBarStyleFromDevice,
  readLegacyMobileResourceBarStyleMigrationSnapshot,
  setMobileResourceBarStylePersistenceHandler,
  type LegacyMobileResourceBarStyleMigrationSnapshot,
  type MobileResourceBarStyle,
} from "./mobile-resource-bar-style.ts";
import { getSharedHostResourcesRuntime } from "./host-resources-store.ts";

/**
 * R253 (REQ-39) — pure TypeScript serial device-preferences persistence bridge.
 *
 * No React / react-native / DOM imports: the React entry (`use-resource-bar-device-preferences.ts`)
 * calls `useSettings(hostResourcesDevicePreferences)` and feeds each snapshot into this bridge.
 *
 * The host `save(values, revision)` API is an optimistic-lock WHOLE-DOCUMENT overwrite. Therefore:
 *  - every local change is a patch appended to a FIFO queue; only one save is in flight at a time;
 *  - the next save starts only after the host publishes the new revision/document (or after a
 *    conflict refresh), so a later patch is always rebased on the confirmed host document;
 *  - if a save returns false while the host revision has advanced, the same unflushed patch is
 *    replayed against the new document at most ONCE; a second conflict drops that patch instead
 *    of looping forever;
 *  - ready snapshots never overwrite local pending/just-saved optimistic values (revision-aware),
 *    while a newer authoritative revision is adopted and stale local overrides are discarded;
 *  - first-run migration reads the legacy localStorage style / web interval ONLY when the device
 *    document has never set that field, then writes the migrated value to the device document;
 *    explicit `"bars"`/`"rings"` (or an explicit interval) can never be overwritten by legacy data.
 */

export type DeviceSettingsSaveFn = (
  values: HostResourcesDevicePreferences,
  revision: string,
) => Promise<boolean>;

export interface ResourceBarDeviceSettingsStateLike {
  status?: unknown;
  revision?: unknown;
  values?: unknown;
  save?: unknown;
  [key: string]: unknown;
}

export interface ResourceBarDeviceRuntimeLike {
  setIntervalSec(intervalSec: number): void;
}

export interface ResourceBarDevicePreferencesSyncOptions {
  /** Bind this instance as the mobile style setter's device persistence listener (default true). */
  bindMobileStyleSetter?: boolean;
  /** Injectable host-resources runtime (defaults to the shared singleton). */
  getRuntime?: () => ResourceBarDeviceRuntimeLike;
  /** Injectable legacy style reader (defaults to the real CHO/RWS localStorage reader). */
  readLegacyStyle?: () => LegacyMobileResourceBarStyleMigrationSnapshot | null;
  /** Injectable legacy hostResourcesWebStorage interval reader. */
  readLegacyIntervalSec?: () => unknown;
  /** Optional root used for the style runtime mirror (defaults to globalThis). */
  root?: Record<PropertyKey, unknown>;
}

export interface ResourceBarDevicePreferencesSyncSnapshot {
  readonly queueLength: number;
  readonly hostRevision: string | null;
  readonly optimistic: HostResourcesDevicePreferences;
  readonly pending: readonly HostResourcesDevicePreferences[];
}

export interface ResourceBarDevicePreferencesSync {
  syncFromSettingsState(state: ResourceBarDeviceSettingsStateLike | null | undefined): void;
  markSettingsUnavailable(): void;
  notifyMobileResourceBarStyleChange(style: unknown): void;
  notifyHostResourcesIntervalSecChange(intervalSec: number): void;
  whenIdle(): Promise<void>;
  getSnapshot(): ResourceBarDevicePreferencesSyncSnapshot;
  dispose(): void;
}

interface QueuedPatch {
  patch: HostResourcesDevicePreferences;
  conflictRetries: number;
}

const MAX_QUEUED_PATCHES = 100;

function defaultReadLegacyIntervalSec(): ResourceBarDeviceIntervalSec | undefined {
  try {
    const storage = (globalThis as unknown as {
      localStorage?: { getItem?: (key: string) => unknown };
    }).localStorage;
    if (!storage || typeof storage.getItem !== "function") return undefined;
    const raw = storage.getItem(HOST_RESOURCES_LEGACY_WEB_STORAGE_KEY);
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 8_192) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    let candidate: unknown = record.intervalSec;
    if (candidate === undefined && record.values && typeof record.values === "object" && !Array.isArray(record.values)) {
      candidate = (record.values as Record<string, unknown>).intervalSec;
    }
    let numeric: number;
    if (typeof candidate === "number") numeric = candidate;
    else if (typeof candidate === "string" && candidate.trim().length > 0) numeric = Number(candidate);
    else return undefined;
    return sanitizeResourceBarDeviceIntervalSec(numeric);
  } catch {
    return undefined;
  }
}

export function createResourceBarDevicePreferencesSync(
  options: ResourceBarDevicePreferencesSyncOptions = {},
): ResourceBarDevicePreferencesSync {
  const getRuntime = options.getRuntime ?? (() => getSharedHostResourcesRuntime());
  const readLegacyStyle = options.readLegacyStyle ?? (() => readLegacyMobileResourceBarStyleMigrationSnapshot());
  const readLegacyIntervalSec = options.readLegacyIntervalSec ?? defaultReadLegacyIntervalSec;
  const bindMobileStyleSetter = options.bindMobileStyleSetter !== false;

  let disposed = false;
  let saveApi: DeviceSettingsSaveFn | null = null;
  let currentRevision: string | null = null;
  let hostRevision: string | null = null;
  let hostValues: HostResourcesDevicePreferences = {};
  let optimistic: HostResourcesDevicePreferences = {};
  let waitingForRevision: string | null = null;
  let draining = false;
  let styleMigrationChecked = false;
  let intervalMigrationChecked = false;
  const queue: QueuedPatch[] = [];
  const idleWaiters: Array<() => void> = [];

  function isIdle(): boolean {
    if (disposed) return true;
    if (queue.length === 0) return true;
    if (!saveApi || currentRevision === null) return true;
    return false;
  }

  function notifyIdleWaiters(): void {
    if (!isIdle()) return;
    for (const resolve of idleWaiters.splice(0)) {
      try { resolve(); } catch { /* waiter cleanup */ }
    }
  }

  function applyEffectiveToRuntime(): void {
    if (disposed) return;
    if (optimistic.style !== undefined) {
      try {
        applyMobileResourceBarStyleFromDevice(optimistic.style, options.root);
      } catch {
        // Runtime hydration is best effort; style remains in optimistic state.
      }
    }
    if (optimistic.intervalSec !== undefined) {
      try {
        getRuntime().setIntervalSec(optimistic.intervalSec);
      } catch {
        // Runtime interval application is best effort.
      }
    }
  }

  function recomputeOptimistic(): void {
    let next: HostResourcesDevicePreferences = { ...hostValues };
    for (const entry of queue) next = applyResourceBarDevicePreferencePatch(next, entry.patch);
    optimistic = next;
  }

  function pendingHasField(field: "style" | "intervalSec"): boolean {
    return queue.some((entry) => entry.patch[field] !== undefined);
  }

  function safeReadLegacyStyle(): LegacyMobileResourceBarStyleMigrationSnapshot | null {
    try {
      const snapshot = readLegacyStyle();
      if (!snapshot || typeof snapshot !== "object") return null;
      const style = sanitizeResourceBarDeviceStyle(snapshot.style);
      if (style === undefined) return null;
      if (snapshot.source !== "own" && snapshot.source !== "legacy") return null;
      return { style, source: snapshot.source };
    } catch {
      return null;
    }
  }

  function safeReadLegacyInterval(): ResourceBarDeviceIntervalSec | undefined {
    try {
      return sanitizeResourceBarDeviceIntervalSec(readLegacyIntervalSec());
    } catch {
      return undefined;
    }
  }

  function migrateLegacyIfNeeded(): void {
    const migrationPatch: HostResourcesDevicePreferences = {};
    if (!styleMigrationChecked) {
      styleMigrationChecked = true;
      if (hostValues.style === undefined && !pendingHasField("style")) {
        const legacy = safeReadLegacyStyle();
        // Migrate rings from either source, or explicit bars ONLY when CHO's own legacy key exists.
        if (legacy && (legacy.style === "rings" || (legacy.style === "bars" && legacy.source === "own"))) {
          migrationPatch.style = legacy.style;
        }
      }
    }
    if (!intervalMigrationChecked) {
      intervalMigrationChecked = true;
      if (hostValues.intervalSec === undefined && !pendingHasField("intervalSec")) {
        const legacy = safeReadLegacyInterval();
        if (legacy !== undefined) migrationPatch.intervalSec = legacy;
      }
    }
    if (migrationPatch.style !== undefined || migrationPatch.intervalSec !== undefined) {
      queue.push({ patch: migrationPatch, conflictRetries: 0 });
    }
  }

  async function drainLoop(): Promise<void> {
    if (draining || disposed) return;
    draining = true;
    try {
      while (!disposed && queue.length > 0) {
        if (!saveApi || currentRevision === null) break;
        if (waitingForRevision !== null && currentRevision === waitingForRevision) break;
        waitingForRevision = null;
        const entry = queue[0];
        const attemptedRevision = currentRevision;
        const saveFn = saveApi;
        const values = applyResourceBarDevicePreferencePatch(hostValues, entry.patch);
        let ok = false;
        try {
          ok = (await saveFn(values, attemptedRevision)) === true;
        } catch {
          ok = false;
        }
        if (disposed) return;
        if (ok) {
          if (queue[0] === entry) queue.shift();
          // Keep optimistic values until the host publishes the new revision/document.
          waitingForRevision = attemptedRevision;
          notifyIdleWaiters();
          if (queue.length === 0) break;
          if (currentRevision === attemptedRevision) break;
          continue;
        }
        // Save returned false (or threw). Replay only if the host revision actually advanced.
        if (currentRevision !== null && currentRevision !== attemptedRevision) {
          if (entry.conflictRetries < 1) {
            entry.conflictRetries += 1;
            continue;
          }
          if (queue[0] === entry) queue.shift();
          recomputeOptimistic();
          applyEffectiveToRuntime();
          notifyIdleWaiters();
          continue;
        }
        // Revision did not advance: validation/unavailable failure; never tight-loop.
        if (queue[0] === entry) queue.shift();
        recomputeOptimistic();
        applyEffectiveToRuntime();
        notifyIdleWaiters();
        break;
      }
    } finally {
      draining = false;
      notifyIdleWaiters();
    }
  }

  function kickDrain(): void {
    if (disposed || draining) return;
    if (queue.length === 0 || !saveApi || currentRevision === null) {
      notifyIdleWaiters();
      return;
    }
    void drainLoop().catch(() => undefined);
  }

  function enqueuePatch(rawPatch: unknown): void {
    if (disposed) return;
    const patch = applyResourceBarDevicePreferencePatch({}, rawPatch);
    if (patch.style === undefined && patch.intervalSec === undefined) return;
    queue.push({ patch, conflictRetries: 0 });
    if (queue.length > MAX_QUEUED_PATCHES) queue.splice(0, queue.length - MAX_QUEUED_PATCHES);
    optimistic = applyResourceBarDevicePreferencePatch(optimistic, patch);
    applyEffectiveToRuntime();
    kickDrain();
  }

  function markSettingsUnavailable(): void {
    if (disposed) return;
    saveApi = null;
    currentRevision = null;
    hostRevision = null;
    notifyIdleWaiters();
  }

  function syncFromSettingsState(state: ResourceBarDeviceSettingsStateLike | null | undefined): void {
    if (disposed) return;
    if (!state || typeof state !== "object" || state.status !== "ready") {
      markSettingsUnavailable();
      return;
    }
    const revision =
      typeof state.revision === "string" && state.revision.length > 0
        ? state.revision
        : typeof state.revision === "number" && Number.isFinite(state.revision)
          ? String(state.revision)
          : "";
    if (!revision) {
      markSettingsUnavailable();
      return;
    }
    const save = state.save;
    saveApi = typeof save === "function" ? (save as DeviceSettingsSaveFn).bind(state) : null;
    currentRevision = revision;

    if (hostRevision !== revision) {
      // A newer authoritative device document: adopt it, then rebase pending patches/migration.
      hostRevision = revision;
      hostValues = sanitizeResourceBarDevicePreferences(state.values);
      migrateLegacyIfNeeded();
      recomputeOptimistic();
      applyEffectiveToRuntime();
      kickDrain();
    } else {
      // Same revision: the snapshot may be stale relative to optimistic local writes. Never adopt
      // its values over pending/just-saved local choices; only make sure the runtime is hydrated.
      applyEffectiveToRuntime();
      kickDrain();
    }
    notifyIdleWaiters();
  }

  function notifyMobileResourceBarStyleChange(style: unknown): void {
    if (disposed) return;
    const safe = sanitizeResourceBarDeviceStyle(style);
    if (safe === undefined) return;
    enqueuePatch({ style: safe });
  }

  function notifyHostResourcesIntervalSecChange(intervalSec: number): void {
    if (disposed) return;
    const safe = sanitizeResourceBarDeviceIntervalSec(intervalSec);
    if (safe === undefined) return;
    enqueuePatch({ intervalSec: safe });
  }

  function whenIdle(): Promise<void> {
    if (isIdle()) return Promise.resolve();
    return new Promise<void>((resolve) => { idleWaiters.push(resolve); });
  }

  function getSnapshot(): ResourceBarDevicePreferencesSyncSnapshot {
    return {
      queueLength: queue.length,
      hostRevision,
      optimistic: { ...optimistic },
      pending: queue.map((entry) => ({ ...entry.patch })),
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    queue.length = 0;
    optimistic = {};
    hostValues = {};
    hostRevision = null;
    currentRevision = null;
    saveApi = null;
    waitingForRevision = null;
    if (bindMobileStyleSetter) {
      try { setMobileResourceBarStylePersistenceHandler(null); } catch { /* ignore */ }
    }
    for (const resolve of idleWaiters.splice(0)) {
      try { resolve(); } catch { /* ignore */ }
    }
  }

  const api: ResourceBarDevicePreferencesSync = {
    syncFromSettingsState,
    markSettingsUnavailable,
    notifyMobileResourceBarStyleChange,
    notifyHostResourcesIntervalSecChange,
    whenIdle,
    getSnapshot,
    dispose,
  };

  if (bindMobileStyleSetter) {
    setMobileResourceBarStylePersistenceHandler((style: MobileResourceBarStyle) => {
      api.notifyMobileResourceBarStyleChange(style);
    });
  }

  return api;
}

const SHARED_DEVICE_PREFERENCES_SYNC_SYMBOL: symbol = Symbol.for(
  "paseo.plugin.cross-host-orchestrator.device-preferences-sync.v1",
);

interface SharedSyncHolder {
  api?: ResourceBarDevicePreferencesSync;
}

/** One coordinator per client JS runtime so concurrent components converge on one queue. */
export function getSharedResourceBarDevicePreferencesSync(): ResourceBarDevicePreferencesSync {
  const root = globalThis as unknown as Record<PropertyKey, unknown>;
  const existing = root[SHARED_DEVICE_PREFERENCES_SYNC_SYMBOL] as SharedSyncHolder | undefined;
  if (existing && existing.api && typeof existing.api.syncFromSettingsState === "function") {
    return existing.api;
  }
  const api = createResourceBarDevicePreferencesSync({ bindMobileStyleSetter: true });
  try { root[SHARED_DEVICE_PREFERENCES_SYNC_SYMBOL] = { api } satisfies SharedSyncHolder; } catch { /* exotic root */ }
  return api;
}

export function resetSharedResourceBarDevicePreferencesSync(root: Record<PropertyKey, unknown> = globalThis as unknown as Record<PropertyKey, unknown>): void {
  const existing = root[SHARED_DEVICE_PREFERENCES_SYNC_SYMBOL] as SharedSyncHolder | undefined;
  if (existing?.api) {
    try { existing.api.dispose(); } catch { /* best effort */ }
  }
  try { delete root[SHARED_DEVICE_PREFERENCES_SYNC_SYMBOL]; } catch { /* ignore */ }
}

/** Hook/component convenience: route a runtime interval change into the shared device queue. */
export function notifyHostResourcesIntervalSecChange(intervalSec: number): void {
  getSharedResourceBarDevicePreferencesSync().notifyHostResourcesIntervalSecChange(intervalSec);
}
