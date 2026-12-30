import { Platform } from "react-native";
import type { HostResourcesPreferenceStorage, HostResourcesPreferences } from "./host-resources-store.ts";
import { HOST_RESOURCES_LEGACY_WEB_STORAGE_KEY } from "../shared/device-preferences.ts";

/**
 * R144 web-only adapters. Every export is strictly gated on `Platform.OS === "web"`;
 * native (iOS/Android) receives safe no-op/visible fallbacks. DOM globals are accessed only
 * through guarded `globalThis` lookups here — no other client module touches DOM/storage.
 */
export const HOST_RESOURCES_WEB_STORAGE_KEY = HOST_RESOURCES_LEGACY_WEB_STORAGE_KEY;

function webLocalStorage(): {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
} | null {
  if (Platform.OS !== "web") return null;
  try {
    const storage = (globalThis as unknown as { localStorage?: unknown }).localStorage;
    if (!storage || typeof storage !== "object") return null;
    const candidate = storage as { getItem?: unknown; setItem?: unknown; removeItem?: unknown };
    if (typeof candidate.getItem !== "function" || typeof candidate.setItem !== "function") return null;
    return candidate as ReturnType<typeof webLocalStorage>;
  } catch {
    return null;
  }
}

export function readHostResourcesWebPreferences(): Partial<HostResourcesPreferences> | null {
  const storage = webLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(HOST_RESOURCES_WEB_STORAGE_KEY);
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 8_192) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as Partial<HostResourcesPreferences>;
  } catch {
    return null;
  }
}

export function writeHostResourcesWebPreferences(value: HostResourcesPreferences): void {
  const storage = webLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(
      HOST_RESOURCES_WEB_STORAGE_KEY,
      JSON.stringify({ collapsed: Boolean(value.collapsed), intervalSec: value.intervalSec }),
    );
  } catch {
    // Storage can be full or denied; preference persistence is best-effort, polling continues.
  }
}

export const hostResourcesWebStorage: HostResourcesPreferenceStorage = {
  read: () => readHostResourcesWebPreferences(),
  write: (value) => { writeHostResourcesWebPreferences(value); },
};

export function isWebDocumentVisible(): boolean {
  if (Platform.OS !== "web") return true;
  try {
    const doc = (globalThis as unknown as { document?: { visibilityState?: unknown } }).document;
    if (!doc || typeof doc.visibilityState !== "string") return true;
    return doc.visibilityState === "visible";
  } catch {
    return true;
  }
}

export function subscribeWebVisibility(listener: () => void): () => void {
  if (Platform.OS !== "web") return () => {};
  try {
    const doc = (globalThis as unknown as {
      document?: {
        addEventListener?: (type: string, handler: () => void) => void;
        removeEventListener?: (type: string, handler: () => void) => void;
      };
    }).document;
    if (!doc || typeof doc.addEventListener !== "function" || typeof doc.removeEventListener !== "function") {
      return () => {};
    }
    doc.addEventListener("visibilitychange", listener);
    return () => {
      try { doc.removeEventListener?.("visibilitychange", listener); } catch { /* ignore */ }
    };
  } catch {
    return () => {};
  }
}
