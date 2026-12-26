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
  /** R178 Part 3 — first monotone mark: at/above projected CPU peak the alert-zone cooldown applies. */
  readonly alertCpuThreshold: number;
  /** Second mark: at/above projected sustained CPU (60s + virtual cores) admission closes (cruise). */
  readonly admitThreshold: number;
  /** Third mark: at/above the real 60s CPU average the host is hard full (never short-window/projection). */
  readonly stopThreshold: number;
  /** Memory at or below this reserve forces full; reopen requires strictly more. */
  readonly baseReserveMB: number;
  /** Symmetric memory alert buffer: projected memory at/below base + this enters the alert cooldown. */
  readonly alertMemBufferMB: number;
}

export const HOST_ROLE_PROFILES: Readonly<Record<HostRole, HostRoleProfile>> = Object.freeze({
  interactive: Object.freeze({ role: "interactive", alertCpuThreshold: 0.55, admitThreshold: 0.7, stopThreshold: 0.82, baseReserveMB: 3072, alertMemBufferMB: 2048 }),
  worker: Object.freeze({ role: "worker", alertCpuThreshold: 0.65, admitThreshold: 0.8, stopThreshold: 0.9, baseReserveMB: 2048, alertMemBufferMB: 2048 }),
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
  return `${HOST_ROLE_DISPLAY_NAMES[role]} ${role}（CPU 警戒 ${percent(profile.alertCpuThreshold)} / 准入 ${percent(profile.admitThreshold)} / 停派 ${percent(profile.stopThreshold)}，保留 ${profile.baseReserveMB} MB + 警戒缓冲 ${profile.alertMemBufferMB} MB）`;
}

export type SchedulerTaskWeight = "light" | "normal" | "heavy";

/** Virtual ledger memory buffer per task weight (MB); observed sessions decay it linearly over HOST_WARMUP_MS. */
export const TASK_MEMORY_BUFFER_MB: Readonly<Record<SchedulerTaskWeight, number>> = Object.freeze({
  light: 256,
  normal: 512,
  heavy: 1024,
});

/** Virtual ledger CPU-core buffer per task weight, paired 1:1 with TASK_MEMORY_BUFFER_MB. */
export const TASK_CPU_CORES_BUFFER: Readonly<Record<SchedulerTaskWeight, number>> = Object.freeze({
  light: 0.25,
  normal: 0.5,
  heavy: 1.0,
});

/** Linear warmup decay window / local reservation TTL (ms). */
export const HOST_WARMUP_MS = 20_000;
/** Reservation TTL/pacing equals the 20s observation window. */
export const HOST_RESERVATION_TTL_MS = HOST_WARMUP_MS;
