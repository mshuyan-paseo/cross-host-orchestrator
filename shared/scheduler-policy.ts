/**
 * R178 — browser-safe single authority for cross-host elastic scheduling policy.
 *
 * Pure constants and formatting only (zero Node built-ins, zero I/O, zero state). Server modules
 * re-export these bindings from their historical entry points (server/capacity-signal.ts exposes
 * HOST_ROLE_PROFILES; server/elastic-scheduler.ts exposes the buffer/warmup constants), while the
 * client settings screen and shared prompt consume the same bindings directly without pulling a
 * server-only module into the plugin shared bundle.
 */

export type HostRole = "interactive" | "worker";

export interface HostRoleProfile {
  readonly role: HostRole;
  /** At or above this CPU average a closed host would cruise; open hosts leave open. */
  readonly admitThreshold: number;
  /** At or above this CPU average an open/cruising host becomes full. */
  readonly stopThreshold: number;
  /** Memory at or below this reserve forces full; reopen requires strictly more. */
  readonly baseReserveMB: number;
}

export const HOST_ROLE_PROFILES: Readonly<Record<HostRole, HostRoleProfile>> = Object.freeze({
  interactive: Object.freeze({ role: "interactive", admitThreshold: 0.7, stopThreshold: 0.82, baseReserveMB: 3072 }),
  worker: Object.freeze({ role: "worker", admitThreshold: 0.8, stopThreshold: 0.9, baseReserveMB: 2048 }),
});

export function getHostRoleProfile(role: HostRole | string | null | undefined): HostRoleProfile {
  return role === "worker" ? HOST_ROLE_PROFILES.worker : HOST_ROLE_PROFILES.interactive;
}

const HOST_ROLE_DISPLAY_NAMES: Readonly<Record<HostRole, string>> = Object.freeze({
  interactive: "日常办公机",
  worker: "后台算力机",
});

/**
 * The one formatter for role-profile copy (settings selector, previews, diagnostics).
 * Every number comes from the supplied/frozen HOST_ROLE_PROFILES entry, never from local literals.
 */
export function formatHostRoleOptionLabel(role: HostRole, profile: HostRoleProfile = HOST_ROLE_PROFILES[role]): string {
  const percent = (ratio: number): string => `${Math.round(ratio * 100)}%`;
  return `${HOST_ROLE_DISPLAY_NAMES[role]} ${role}（CPU 准入 ${percent(profile.admitThreshold)}，停派 ${percent(profile.stopThreshold)}，保留 ${profile.baseReserveMB} MB）`;
}

export type SchedulerTaskWeight = "light" | "normal" | "heavy";

/** Startup pre-charge per task weight (MB). Mature steady sessions do not reserve this again. */
export const TASK_MEMORY_BUFFER_MB: Readonly<Record<SchedulerTaskWeight, number>> = Object.freeze({
  light: 256,
  normal: 512,
  heavy: 1024,
});

/** Startup warmup / pacing / local reservation window (ms). */
export const HOST_WARMUP_MS = 20_000;
/** Reservation TTL/pacing equals the 20s observation window. */
export const HOST_RESERVATION_TTL_MS = HOST_WARMUP_MS;
