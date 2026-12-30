import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * R253 (REQ-39) — Paseo-native per-device resource bar preferences.
 *
 * `scope: "device"` keeps the document on the physical device (host-native storage, no server RPC,
 * no workspace/host mutation). Both fields are intentionally OPTIONAL:
 *  - absent `style` means "this device has never persisted a style yet" (eligible for the one-way
 *    legacy localStorage migration);
 *  - explicit `"bars"`/`"rings"` means the user chose it and the device document is the single
 *    authority forever after (legacy localStorage can never overwrite it).
 * The same distinction applies to `intervalSec`.
 *
 * Zero React Native / DOM dependencies: only the official settings definition plus Zod and pure
 * sanitizers that safe for Node tests, browser, web and native runtimes.
 */

export const HOST_RESOURCES_DEVICE_PREFERENCES_ID = "host-resources-device";

export const RESOURCE_BAR_DEVICE_STYLES = ["bars", "rings"] as const;
export type ResourceBarDeviceStyle = (typeof RESOURCE_BAR_DEVICE_STYLES)[number];

/**
 * Single authoritative refresh-interval contract shared by the device settings schema, the
 * host-resources runtime and the real resource bar controls (REQ-39 / P-ARCH-03).
 */
export const RESOURCE_BAR_DEVICE_INTERVALS = [5, 10, 15, 30] as const;
export type ResourceBarDeviceIntervalSec = (typeof RESOURCE_BAR_DEVICE_INTERVALS)[number];

export const DEFAULT_RESOURCE_BAR_DEVICE_STYLE: ResourceBarDeviceStyle = "bars";
export const DEFAULT_RESOURCE_BAR_DEVICE_INTERVAL_SEC: ResourceBarDeviceIntervalSec = 10;

/**
 * Source of truth for the legacy web interval mirror. Kept here so the pure client sync module can
 * perform the one-way first-run read without importing react-native/web adapters.
 */
export const HOST_RESOURCES_LEGACY_WEB_STORAGE_KEY = "paseo.cross-host-orchestrator.host-resources.v1";

export const resourceBarDeviceStyleSchema = z.enum(["bars", "rings"]);
export const resourceBarDeviceIntervalSecSchema = z.union([
  z.literal(5),
  z.literal(10),
  z.literal(15),
  z.literal(30),
]);

export const hostResourcesDevicePreferencesSchema = z.object({
  style: resourceBarDeviceStyleSchema.optional(),
  intervalSec: resourceBarDeviceIntervalSecSchema.optional(),
});

export const hostResourcesDevicePreferences = defineSettings({
  id: HOST_RESOURCES_DEVICE_PREFERENCES_ID,
  scope: "device",
  version: 1,
  schema: hostResourcesDevicePreferencesSchema,
});

export type HostResourcesDevicePreferences = z.output<typeof hostResourcesDevicePreferencesSchema>;

/** Defaults are deliberately empty: never invent an explicit choice for an untouched device. */
export const DEFAULT_HOST_RESOURCES_DEVICE_PREFERENCES: Readonly<HostResourcesDevicePreferences> = Object.freeze({});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

export function isResourceBarDeviceStyle(value: unknown): value is ResourceBarDeviceStyle {
  return value === "bars" || value === "rings";
}

export function isResourceBarDeviceIntervalSec(value: unknown): value is ResourceBarDeviceIntervalSec {
  return typeof value === "number" && (RESOURCE_BAR_DEVICE_INTERVALS as readonly number[]).includes(value);
}

export function sanitizeResourceBarDeviceStyle(value: unknown): ResourceBarDeviceStyle | undefined {
  return isResourceBarDeviceStyle(value) ? value : undefined;
}

export function sanitizeResourceBarDeviceIntervalSec(value: unknown): ResourceBarDeviceIntervalSec | undefined {
  return isResourceBarDeviceIntervalSec(value) ? value : undefined;
}

/** Keep only valid, explicitly set fields; malformed/unknown fields are dropped, never defaulted. */
export function sanitizeResourceBarDevicePreferences(value: unknown): HostResourcesDevicePreferences {
  if (!isPlainRecord(value)) return {};
  const result: HostResourcesDevicePreferences = {};
  const style = sanitizeResourceBarDeviceStyle(value.style);
  if (style !== undefined) result.style = style;
  const intervalSec = sanitizeResourceBarDeviceIntervalSec(value.intervalSec);
  if (intervalSec !== undefined) result.intervalSec = intervalSec;
  return result;
}

export const normalizeResourceBarDevicePreferences = sanitizeResourceBarDevicePreferences;

/**
 * Pure patch merge used by the serial persistence queue and optimistic local rendering.
 * Invalid or undefined patch fields are ignored (they never erase an explicit saved choice), and
 * no default style/interval is injected for genuinely absent fields.
 */
export function applyResourceBarDevicePreferencePatch(
  current: unknown,
  patch: unknown,
): HostResourcesDevicePreferences {
  const next = sanitizeResourceBarDevicePreferences(current);
  if (!isPlainRecord(patch)) return next;
  if (Object.prototype.hasOwnProperty.call(patch, "style")) {
    const style = sanitizeResourceBarDeviceStyle(patch.style);
    if (style !== undefined) next.style = style;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "intervalSec")) {
    const intervalSec = sanitizeResourceBarDeviceIntervalSec(patch.intervalSec);
    if (intervalSec !== undefined) next.intervalSec = intervalSec;
  }
  return next;
}
