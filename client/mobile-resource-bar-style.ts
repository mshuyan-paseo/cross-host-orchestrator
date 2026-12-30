import { useSyncExternalStore } from "react";

/**
 * R164 — per-device mobileResourceBarStyle preference owned by cross-host-orchestrator.
 *
 * Pure TypeScript + React's useSyncExternalStore only (no react-native / DOM hard dependency):
 *  - browser runtimes persist to CHO's own localStorage key;
 *  - native runtimes without localStorage keep the same live in-memory store;
 *  - settings page and mobile drawer subscribe to the same runtime for realtime bidirectional sync;
 *  - a missing CHO value falls back once to the legacy RWS document as a read-only migration hint
 *    (never written back).
 */
export type MobileResourceBarStyle = "bars" | "rings";

export interface MobileResourceBarStyleOption {
  readonly value: MobileResourceBarStyle;
  readonly label: string;
  readonly description: string;
  readonly settingsLabel: string;
}

export const DEFAULT_MOBILE_RESOURCE_BAR_STYLE: MobileResourceBarStyle = "bars";

export const MOBILE_RESOURCE_BAR_STYLE_OPTIONS: readonly MobileResourceBarStyleOption[] = Object.freeze([
  Object.freeze({ value: "bars", label: "双竖立柱", description: "均衡器 + 百分比", settingsLabel: "双竖立柱（均衡器 + 百分比）" }),
  Object.freeze({ value: "rings", label: "双同心圆环", description: "外环 CPU、内环内存 + 百分比", settingsLabel: "双同心圆环（外环 CPU、内环内存 + 百分比）" }),
]);

/** CHO's own device preference document (never shared with RWS). */
export const MOBILE_RESOURCE_BAR_STORAGE_KEY = "paseo.cross-host-orchestrator.mobile-resource-bar-style.v1";

/**
 * Legacy RWS document names that may carry the previous device style. Reads are best-effort and
 * strictly read-only; RWS itself remains the sole writer of its own key.
 */
export const LEGACY_RWS_MOBILE_RESOURCE_BAR_STORAGE_KEYS: readonly string[] = Object.freeze([
  "paseo.remote-workspaces-sidebar.preferences.v1",
  "paseo.plugin.remote-workspaces-sidebar.preferences.v1",
  "paseo.remote-workspaces-sidebar.host-resources.v1",
  "paseo.plugin.remote-workspaces-sidebar.host-resources.v1",
  "paseo.remote-workspaces-sidebar.host-tree-view.v1",
  "paseo.plugin.remote-workspaces-sidebar.host-tree-view.v1",
  "paseo.remote-workspaces-sidebar.mobile-resource-bar.v1",
  "remote-workspaces-sidebar.preferences.v1",
  "remote-workspaces-sidebar.mobileResourceBarStyle",
  "paseo.host-tree-view.v1",
  "paseo.settings.host-tree-view",
  "host-tree-view.preferences.v1",
]);

export const MOBILE_RESOURCE_BAR_STYLE_RUNTIME_KEY: symbol = Symbol.for(
  "paseo.plugin.cross-host-orchestrator.mobile-resource-bar-style.runtime.v1",
);

type RootObject = Record<PropertyKey, unknown>;

interface StyleStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

interface MobileResourceBarStyleRuntime {
  style: MobileResourceBarStyle;
  listeners: Set<() => void>;
  /** R252 r2 S-04: stored on the global-symbol runtime so it survives client hot reload. */
  persistenceHandler: MobileResourceBarStylePersistenceHandler | null;
}

/** R253: optional device-settings persistence listener attached by the serial sync bridge. */
type MobileResourceBarStylePersistenceHandler = (style: MobileResourceBarStyle) => void;

/** R253: attach/detach the device-settings writer without changing any R164 local behaviour. */
export function setMobileResourceBarStylePersistenceHandler(
  handler: MobileResourceBarStylePersistenceHandler | null,
  root: RootObject = globalThis as unknown as RootObject,
): void {
  runtimeFor(root).persistenceHandler = typeof handler === "function" ? handler : null;
}

const LEGACY_RWS_KEY_PATTERN = /remote[-_]workspaces[-_]sidebar|host[-_]tree[-_]view|hostTreePreferences/i;
const MAX_STORED_DOCUMENT_LENGTH = 65_536;

function unwrapStyleCandidate(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value;
  if (depth > 3 || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const object = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(object, "mobileResourceBarStyle")) return object.mobileResourceBarStyle;
  for (const nestedKey of ["values", "preferences", "state", "value", "settings", "hostTreePreferences"]) {
    if (!Object.prototype.hasOwnProperty.call(object, nestedKey)) continue;
    const nested = unwrapStyleCandidate(object[nestedKey], depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/** Missing, legacy-unknown or corrupt values all fail safe to the default "bars". */
export function sanitizeMobileResourceBarStyle(value: unknown): MobileResourceBarStyle {
  return unwrapStyleCandidate(value) === "rings" ? "rings" : DEFAULT_MOBILE_RESOURCE_BAR_STYLE;
}

export function isMobileResourceBarStyle(value: unknown): value is MobileResourceBarStyle {
  return value === "bars" || value === "rings";
}

function storageFor(root: RootObject): StyleStorageLike | null {
  try {
    const candidate = (root as { localStorage?: unknown }).localStorage;
    if (!candidate || typeof candidate !== "object") return null;
    const storage = candidate as Partial<StyleStorageLike>;
    if (typeof storage.getItem !== "function" || typeof storage.setItem !== "function") return null;
    return candidate as StyleStorageLike;
  } catch {
    return null;
  }
}

function safeGetItem(storage: StyleStorageLike, key: string): string | null {
  try {
    const raw = storage.getItem(key);
    return typeof raw === "string" ? raw : null;
  } catch {
    return null;
  }
}

function parseOwnStoredStyle(raw: string): MobileResourceBarStyle {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return DEFAULT_MOBILE_RESOURCE_BAR_STYLE;
  try {
    return sanitizeMobileResourceBarStyle(JSON.parse(trimmed));
  } catch {
    return trimmed === "rings" || trimmed === "bars" ? trimmed : DEFAULT_MOBILE_RESOURCE_BAR_STYLE;
  }
}

function legacyStyleFromDocument(raw: unknown): MobileResourceBarStyle | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_STORED_DOCUMENT_LENGTH) return null;
  let parsed: unknown = trimmed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Older/simple stores may persist the bare string value.
  }
  if (isMobileResourceBarStyle(parsed)) return parsed;
  if (!parsed || typeof parsed !== "object") return null;
  const unwrapped = unwrapStyleCandidate(parsed);
  return isMobileResourceBarStyle(unwrapped) ? unwrapped : null;
}

function storageKeys(storage: StyleStorageLike): string[] {
  const keys: string[] = [];
  try {
    if (typeof storage.key === "function" && typeof storage.length === "number" && Number.isFinite(storage.length)) {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (typeof key === "string" && !keys.includes(key)) keys.push(key);
      }
      return keys;
    }
  } catch {
    return keys;
  }
  try {
    for (const key of Object.keys(storage)) {
      if (typeof (storage as unknown as Record<string, unknown>)[key] === "string") keys.push(key);
    }
  } catch {
    // ignore opaque storage wrappers
  }
  return keys;
}

/**
 * First-run migration only: when CHO has no own value, inspect the legacy RWS document names (and
 * any RWS-named/foreign document carrying mobileResourceBarStyle). Never calls setItem/removeItem.
 */
function readLegacyRwsStyle(storage: StyleStorageLike): MobileResourceBarStyle | null {
  for (const key of LEGACY_RWS_MOBILE_RESOURCE_BAR_STORAGE_KEYS) {
    const raw = safeGetItem(storage, key);
    if (raw === null) continue;
    const style = legacyStyleFromDocument(raw);
    if (style) return style;
  }
  const keys = storageKeys(storage);
  const otherKeys = keys.filter((key) => key !== MOBILE_RESOURCE_BAR_STORAGE_KEY && !LEGACY_RWS_MOBILE_RESOURCE_BAR_STORAGE_KEYS.includes(key));
  const rwsNamed = otherKeys.filter((key) => LEGACY_RWS_KEY_PATTERN.test(key));
  for (const key of rwsNamed) {
    const style = legacyStyleFromDocument(safeGetItem(storage, key));
    if (style) return style;
  }
  for (const key of otherKeys) {
    if (rwsNamed.includes(key)) continue;
    const raw = safeGetItem(storage, key);
    if (raw === null || raw.length > MAX_STORED_DOCUMENT_LENGTH || !raw.includes("mobileResourceBarStyle")) continue;
    const style = legacyStyleFromDocument(raw);
    if (style) return style;
  }
  return null;
}

export interface LegacyMobileResourceBarStyleMigrationSnapshot {
  readonly style: MobileResourceBarStyle;
  /** `own` = CHO's own legacy key explicitly exists; `legacy` = read-only RWS fallback. */
  readonly source: "own" | "legacy";
}

/**
 * R253 first-run migration reader. Returns null when no legacy value exists at all; a corrupt own
 * document is still an explicit own choice (fails safe to bars), while corrupt legacy RWS documents
 * are ignored. Never writes to any storage key.
 */
export function readLegacyMobileResourceBarStyleMigrationSnapshot(
  root: RootObject = globalThis as unknown as RootObject,
): LegacyMobileResourceBarStyleMigrationSnapshot | null {
  const storage = storageFor(root);
  if (!storage) return null;
  const ownRaw = safeGetItem(storage, MOBILE_RESOURCE_BAR_STORAGE_KEY);
  if (ownRaw !== null) {
    // A present CHO document is authoritative even when corrupt: bad value → bars, never legacy.
    return { style: parseOwnStoredStyle(ownRaw), source: "own" };
  }
  const legacy = readLegacyRwsStyle(storage);
  return legacy ? { style: legacy, source: "legacy" } : null;
}

function loadInitialStyle(root: RootObject): MobileResourceBarStyle {
  const storage = storageFor(root);
  if (!storage) return DEFAULT_MOBILE_RESOURCE_BAR_STYLE;
  const ownRaw = safeGetItem(storage, MOBILE_RESOURCE_BAR_STORAGE_KEY);
  if (ownRaw !== null) {
    // A present CHO document is authoritative even when corrupt: bad value → bars, never legacy.
    return parseOwnStoredStyle(ownRaw);
  }
  return readLegacyRwsStyle(storage) ?? DEFAULT_MOBILE_RESOURCE_BAR_STYLE;
}

function runtimeFor(root: RootObject): MobileResourceBarStyleRuntime {
  const existing = root[MOBILE_RESOURCE_BAR_STYLE_RUNTIME_KEY] as Partial<MobileResourceBarStyleRuntime> | undefined;
  if (existing && isMobileResourceBarStyle(existing.style) && existing.listeners instanceof Set) {
    const runtime = existing as MobileResourceBarStyleRuntime;
    // Older bundles created the runtime before this field existed; normalize in place on the same
    // global object so both bundles converge on one handler slot after hot reload.
    if (typeof runtime.persistenceHandler !== "function") runtime.persistenceHandler = null;
    return runtime;
  }
  const runtime: MobileResourceBarStyleRuntime = {
    style: loadInitialStyle(root),
    listeners: new Set<() => void>(),
    persistenceHandler: null,
  };
  try {
    root[MOBILE_RESOURCE_BAR_STYLE_RUNTIME_KEY] = runtime;
  } catch {
    // Frozen exotic roots cannot persist a runtime; callers should normally pass globalThis.
  }
  return runtime;
}

/** Current device style; lazily hydrates from CHO storage (then legacy RWS read-only fallback). */
export function getMobileResourceBarStyle(root: RootObject = globalThis as unknown as RootObject): MobileResourceBarStyle {
  return runtimeFor(root).style;
}

/**
 * Realtime setter shared by settings radios and the drawer quick switch. Persists to CHO's own
 * storage when available, updates native memory otherwise, and notifies only on a real change.
 */
export function setMobileResourceBarStyle(value: unknown, root: RootObject = globalThis as unknown as RootObject): MobileResourceBarStyle {
  const next = sanitizeMobileResourceBarStyle(value);
  const runtime = runtimeFor(root);
  const storage = storageFor(root);
  if (storage) {
    try {
      storage.setItem(MOBILE_RESOURCE_BAR_STORAGE_KEY, JSON.stringify({ mobileResourceBarStyle: next }));
    } catch {
      // Storage can be denied/full on a device; the live in-memory preference still applies.
    }
  }
  if (runtime.style !== next) {
    runtime.style = next;
    for (const listener of [...runtime.listeners]) {
      try { listener(); } catch { /* a broken subscriber must not break the style switch */ }
    }
  }
  // R253: user-initiated switches also persist to the host's device settings document.
  // R252 r2 S-04: read the handler from the shared runtime rather than a module-local variable so
  // a hot-reloaded bundle still invokes the bridge registered before reload.
  if (runtime.persistenceHandler) {
    try { runtime.persistenceHandler(next); } catch { /* device persistence is best-effort in memory */ }
  }
  return next;
}

/**
 * R253: apply an authoritative device-settings value to the shared runtime without echoing it back
 * into the device writer (prevents save/hydrate loops). Also mirrors the value to CHO's own legacy
 * localStorage key when available so non-settings fallback surfaces stay consistent.
 */
export function applyMobileResourceBarStyleFromDevice(
  value: unknown,
  root: RootObject = globalThis as unknown as RootObject,
): MobileResourceBarStyle {
  const next = sanitizeMobileResourceBarStyle(value);
  const runtime = runtimeFor(root);
  if (runtime.style === next) return next;
  const storage = storageFor(root);
  if (storage) {
    try {
      storage.setItem(MOBILE_RESOURCE_BAR_STORAGE_KEY, JSON.stringify({ mobileResourceBarStyle: next }));
    } catch {
      // Mirror is best-effort; device settings remain the authority.
    }
  }
  runtime.style = next;
  for (const listener of [...runtime.listeners]) {
    try { listener(); } catch { /* a broken subscriber must not break device hydration */ }
  }
  return next;
}

export function subscribeMobileResourceBarStyle(
  listener: () => void,
  root: RootObject = globalThis as unknown as RootObject,
): () => void {
  if (typeof listener !== "function") return () => {};
  const runtime = runtimeFor(root);
  runtime.listeners.add(listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    runtime.listeners.delete(listener);
  };
}

/** Drop the runtime (used by tests); the next read re-hydrates from storage or defaults to bars. */
export function resetMobileResourceBarStyleRuntime(root: RootObject = globalThis as unknown as RootObject): void {
  try {
    const existing = root[MOBILE_RESOURCE_BAR_STYLE_RUNTIME_KEY] as Partial<MobileResourceBarStyleRuntime> | undefined;
    if (existing && typeof existing === "object") existing.persistenceHandler = null;
  } catch {
    // Best-effort cleanup on exotic/frozen roots.
  }
  try { delete root[MOBILE_RESOURCE_BAR_STYLE_RUNTIME_KEY]; } catch { /* ignore */ }
}

export function readMobileResourceBarStyle(root: RootObject = globalThis as unknown as RootObject): MobileResourceBarStyle {
  return getMobileResourceBarStyle(root);
}

export function writeMobileResourceBarStyle(value: unknown, root: RootObject = globalThis as unknown as RootObject): MobileResourceBarStyle {
  return setMobileResourceBarStyle(value, root);
}

function subscribeDefault(listener: () => void): () => void {
  return subscribeMobileResourceBarStyle(listener);
}

function getDefaultSnapshot(): MobileResourceBarStyle {
  return getMobileResourceBarStyle();
}

/** React hook over the shared device store (useSyncExternalStore-compatible primitive snapshot). */
export function useMobileResourceBarStyle(): MobileResourceBarStyle {
  return useSyncExternalStore(subscribeDefault, getDefaultSnapshot, getDefaultSnapshot);
}

/* R168: the same per-device preference now drives PC sidebar footers, PC detail popovers and
 * mobile resource bars/drawers. Generic aliases keep both surfaces on one authority. */
export type ResourceBarStyle = MobileResourceBarStyle;
export const DEFAULT_RESOURCE_BAR_STYLE = DEFAULT_MOBILE_RESOURCE_BAR_STYLE;
export const RESOURCE_BAR_STYLE_OPTIONS = MOBILE_RESOURCE_BAR_STYLE_OPTIONS;
export const useResourceBarStyle = useMobileResourceBarStyle;
export const setResourceBarStyle = setMobileResourceBarStyle;
export const getResourceBarStyle = getMobileResourceBarStyle;
export const subscribeResourceBarStyle = subscribeMobileResourceBarStyle;
