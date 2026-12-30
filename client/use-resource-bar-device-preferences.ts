import { useEffect } from "react";
import * as pluginClient from "@getpaseo/plugin/client";
import { hostResourcesDevicePreferences } from "../shared/device-preferences.ts";
import { getSharedHostResourcesRuntime } from "./host-resources-store.ts";
import { hostResourcesWebStorage } from "./web.ts";
import {
  getSharedResourceBarDevicePreferencesSync,
  type ResourceBarDeviceSettingsStateLike,
} from "./device-preferences-sync.ts";

/**
 * R253 (REQ-39) — mount the official Paseo device-scoped settings hook and feed its snapshots
 * into the shared serial persistence bridge.
 *
 * The hook is intentionally defensive: in pure unit tests or on an older host without a
 * `useSettings` provider the call may throw or be unavailable. In that case we never crash; the
 * shared bridge stays attached to the existing in-memory + localStorage fallback path.
 */
export function useResourceBarDevicePreferencesSync(): void {
  let state: ResourceBarDeviceSettingsStateLike | null = null;
  const useSettingsFn = (pluginClient as unknown as { useSettings?: unknown }).useSettings;
  if (typeof useSettingsFn === "function") {
    try {
      const result = (useSettingsFn as (definition: typeof hostResourcesDevicePreferences) => unknown)(
        hostResourcesDevicePreferences,
      );
      if (result && typeof result === "object") state = result as ResourceBarDeviceSettingsStateLike;
    } catch {
      state = null;
    }
  }

  useEffect(() => {
    const sync = getSharedResourceBarDevicePreferencesSync();
    try {
      // Ensure the shared runtime exists with its real storage adapter; an explicit device
      // interval still wins over the old localStorage mirror (controller keeps it authoritative).
      getSharedHostResourcesRuntime({ storage: hostResourcesWebStorage });
    } catch {
      // Runtime creation is best-effort here; the resource bar hook creates it as usual.
    }
    if (state) sync.syncFromSettingsState(state);
    else sync.markSettingsUnavailable();
  }, [state]);
}
