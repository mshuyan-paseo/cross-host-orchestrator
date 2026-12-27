import type { HostResourcesSnapshot } from "./host-resources.ts";
import type { CapacityHostView, CapacityTaskWeight } from "./capacity-verdict.ts";
import { buildCapacityHostView } from "./capacity-build.ts";
import { evaluateElasticSchedule, buildHostTelemetrySignal } from "./elastic-scheduler.ts";

/**
 * R188 — fallback used ONLY when no authoritative scheduler view is available (old controller or
 * failed view RPC). It feeds the plugin's snapshot into the SAME pure evaluateHost engine for
 * heavy/normal/light and then the SAME buildCapacityHostView selector. No client-side thresholds.
 * It has no access to controller-local reservations, so the returned record is explicitly marked
 * reservationIncluded:false and the UI must show “未含刚派出任务的预留”.
 */
export const SNAPSHOT_FALLBACK_SIGNAL_TTL_MS = 30_000;

export function deriveCapacityFromSnapshot(snapshot: HostResourcesSnapshot, options: { now?: number } = {}): CapacityHostView {
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const role = snapshot.hostRole === "worker" ? "worker" : "interactive";
  const avg = typeof snapshot.cpuAvg60s === "number" && Number.isFinite(snapshot.cpuAvg60s) && snapshot.cpuAvg60s >= 0 && snapshot.cpuAvg60s <= 1
    ? snapshot.cpuAvg60s
    : null;
  const short = typeof snapshot.cpuUsageRatio === "number" && Number.isFinite(snapshot.cpuUsageRatio) && snapshot.cpuUsageRatio >= 0 && snapshot.cpuUsageRatio <= 1
    ? snapshot.cpuUsageRatio
    : null;
  const paused = snapshot.capacityState === "paused";
  const isController = snapshot.capacityState === "controller";
  let telemetry: unknown = null;
  if (snapshot.cpuReady === true && avg !== null) {
    try {
      telemetry = buildHostTelemetrySignal({
        serverId: snapshot.serverId,
        state: paused ? "paused" : "open",
        role,
        cpuCores: snapshot.cpuCores,
        cpuAvg60s: avg,
        ...(short !== null ? { cpuShortRatio: short } : {}),
        availMemMB: snapshot.availMemMB,
        ...(typeof snapshot.totalMemMB === "number" && Number.isFinite(snapshot.totalMemMB) && snapshot.totalMemMB > 0
          ? { totalMemMB: snapshot.totalMemMB }
          : {}),
        sampledAt: snapshot.sampledAt,
        ttlMs: SNAPSHOT_FALLBACK_SIGNAL_TTL_MS,
      });
    } catch {
      telemetry = null;
    }
  }
  const host = {
    serverId: snapshot.serverId,
    label: snapshot.hostname,
    online: true,
    reachable: true,
    status: "ok",
    runningCount: typeof snapshot.runningCount === "number" ? snapshot.runningCount : null,
    running: [],
    sessions: [],
    dshRunningCount: typeof snapshot.dshRunningCount === "number" ? snapshot.dshRunningCount : null,
    requireAuthoritativeTelemetry: true,
    telemetry,
  };
  const evaluations = {} as Record<CapacityTaskWeight, ReturnType<typeof evaluateElasticSchedule>["hosts"][number]>;
  for (const weight of ["heavy", "normal", "light"] as const) {
    evaluations[weight] = evaluateElasticSchedule({ hosts: [host], now, taskWeight: weight }).hosts[0];
  }
  return buildCapacityHostView({
    evaluations,
    isController,
    paused,
    facts: {
      role,
      totalMemMB: evaluations.heavy.totalMemMB ?? snapshot.totalMemMB,
      availMemMB: evaluations.heavy.availMemMB ?? snapshot.availMemMB,
      memPercent: snapshot.memPercent,
      baseReserveMB: evaluations.heavy.baseReserveMB,
      cpuCores: snapshot.cpuCores,
      cpuAvg60s: snapshot.cpuReady === true ? snapshot.cpuAvg60s ?? null : null,
      cpuUsageRatio: snapshot.cpuReady === true ? snapshot.cpuUsageRatio ?? null : null,
      cpuShortRatio: evaluations.heavy.cpuShortRatio ?? short,
      cpuAvg60sSpanMs: snapshot.cpuAvg60sSpanMs ?? null,
    },
    reservationIncluded: false,
    source: "snapshot-fallback",
  });
}
