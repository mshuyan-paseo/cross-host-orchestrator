import type { HostResourcesSnapshot } from "../shared/host-resources.ts";
import type { OrchestratorHostView } from "../shared/scheduler.ts";
import {
  capacityReservationNotice,
  type CapacityHostView,
  type CapacityMetrics,
  type CapacityVerdict,
  type CapacityVerdictCode,
  type CapacityVerdictTone,
} from "../shared/capacity-verdict.ts";
import { deriveCapacityFromSnapshot } from "../shared/capacity-fallback.ts";
import { buildCapacityHostView } from "../shared/capacity-build.ts";

/**
 * R188 — shared, pure desktop/mobile view model for the redesigned host list and the collapsed
 * meter. No React Native imports: Node and real-browser checks can exercise it directly.
 *
 * Source rules:
 *  - when the authoritative scheduler view carries `capacity`, render it verbatim (the client
 *    never recomputes verdicts, thresholds, trigger items or numbers);
 *  - only without that view field fall back to the same pure engine over the snapshot, marked
 *    reservationIncluded:false and visibly labelled “未含刚派出任务的预留”.
 */

export type CapacityDotShape =
  | "solid-circle"
  | "half-circle"
  | "hollow-circle"
  | "solid-square"
  | "ring-dot"
  | "pause-bars"
  | "hollow-circle-muted"
  | "dash"
  | "hollow-diamond";

export const CAPACITY_DOT_SHAPES: Readonly<Record<CapacityVerdictCode, CapacityDotShape>> = Object.freeze({
  ok: "solid-circle",
  small_only: "half-circle",
  wait: "hollow-circle",
  red: "solid-square",
  backing_off: "hollow-circle",
  probing: "ring-dot",
  paused: "pause-bars",
  controller: "hollow-circle-muted",
  offline: "dash",
  unknown: "hollow-diamond",
});

export interface CapacityPalette {
  readonly success: string;
  readonly warning: string;
  readonly danger: string;
  readonly neutralBar: string;
  readonly reservation: string;
  readonly foreground: string;
  readonly foregroundMuted: string;
}

/**
 * Approved reference colours (light/dark) that keep ≥4.5:1 on every surface these rows use.
 * R188 r3 R2-01: the light muted row token is deliberately one restrained step deeper than the
 * host's generic #71717a (4.3969:1 on the collapsed mobile bar's surface2 #f4f4f5). #6a6a73
 * reaches 4.8713:1 on surface2, 5.1299:1 on surface1 and 5.3544:1 on surface0 while staying quiet.
 */
export const CAPACITY_PALETTES: Readonly<Record<"light" | "dark", CapacityPalette>> = Object.freeze({
  light: Object.freeze({
    success: "#20744A",
    warning: "#b45309",
    danger: "#b04138",
    neutralBar: "#a1a1aa",
    reservation: "#d4d4d8",
    foreground: "#1a1a1e",
    foregroundMuted: "#6a6a73",
  }),
  dark: Object.freeze({
    success: "#4ade80",
    warning: "#f59e0b",
    danger: "#ff7b72",
    neutralBar: "#71717a",
    reservation: "#52525b",
    foreground: "#f4f4f5",
    foregroundMuted: "#a1a1aa",
  }),
});

export type ThemeColorLike = { readonly foreground?: string; readonly foregroundMuted?: string; readonly [key: string]: unknown };

export function capacityPalette(isDark: boolean, colors?: ThemeColorLike | null): CapacityPalette {
  const base = isDark ? CAPACITY_PALETTES.dark : CAPACITY_PALETTES.light;
  return {
    ...base,
    foreground: typeof colors?.foreground === "string" ? colors.foreground : base.foreground,
    // Capacity rows can sit on surface2 (collapsed mobile bar), surface1 (desktop footer) or
    // surface0 (expanded panel). Keep the approved contrast-checked muted token in both themes
    // instead of inheriting a lighter generic host muted value.
    foregroundMuted: base.foregroundMuted,
  };
}

/** Colour of the status dot. Green is reserved for the dot only; conclusion text uses foreground. */
export function capacityDotColor(tone: CapacityVerdictTone, isDark: boolean, colors?: ThemeColorLike | null): string {
  const p = capacityPalette(isDark, colors);
  switch (tone) {
    case "ok": return p.success;
    case "warning": return p.warning;
    case "danger": return p.danger;
    default: return p.foregroundMuted;
  }
}

/** Conclusion text: green ok uses normal foreground; yellow/red text shares the dot colour. */
export function capacityConclusionColor(tone: CapacityVerdictTone, isDark: boolean, colors?: ThemeColorLike | null): string {
  const p = capacityPalette(isDark, colors);
  if (tone === "ok") return p.foreground;
  if (tone === "warning") return p.warning;
  if (tone === "danger") return p.danger;
  return p.foregroundMuted;
}

/** Metric numbers/bars stay neutral unless that resource actually triggered the limitation. */
export function capacityMetricColor(triggered: boolean, tone: CapacityVerdictTone, isDark: boolean, colors?: ThemeColorLike | null): string {
  const p = capacityPalette(isDark, colors);
  if (triggered && tone === "danger") return p.danger;
  if (triggered && tone === "warning") return p.warning;
  return p.foreground;
}

export function capacityBarColor(triggered: boolean, tone: CapacityVerdictTone, isDark: boolean, colors?: ThemeColorLike | null): string {
  const p = capacityPalette(isDark, colors);
  if (triggered && tone === "danger") return p.danger;
  if (triggered && tone === "warning") return p.warning;
  return p.neutralBar;
}

export function capacityReservationColor(isDark: boolean): string {
  return isDark ? CAPACITY_PALETTES.dark.reservation : CAPACITY_PALETTES.light.reservation;
}

export interface HostResourcesViewLike {
  readonly serverId: string;
  readonly label: string;
  readonly status: string;
  readonly snapshot?: HostResourcesSnapshot;
}

export interface CapacityRowInput {
  readonly view: HostResourcesViewLike;
  readonly schedulerHost?: OrchestratorHostView | null;
  /** Reference "now" for freshness when deriving from a snapshot fallback; defaults to Date.now(). */
  readonly now?: number;
}

export interface CapacityRowMetricModel {
  readonly text: string;
  readonly unit: string;
  readonly star: boolean;
  readonly arrow: boolean;
  /** R190 physical remaining fraction before subtracting recently dispatched reservations (0..1). */
  readonly remainingFraction: number | null;
  /** R190 solid battery segment actually filled with the main colour: net remaining after reservations. */
  readonly barFraction: number | null;
  /** R190 light-gray reservation segment drawn immediately right of the solid fill. */
  readonly reservedFraction: number;
  readonly triggered: boolean;
  readonly colorRole: "neutral" | "warning" | "danger";
}

export interface CapacityRowModel {
  readonly serverId: string;
  readonly label: string;
  readonly capacity: CapacityHostView;
  readonly verdict: CapacityVerdict;
  readonly metrics: CapacityMetrics;
  readonly dotShape: CapacityDotShape;
  readonly tone: CapacityVerdictTone;
  readonly cpu: CapacityRowMetricModel;
  readonly memory: CapacityRowMetricModel;
  readonly sessionsText: string;
  readonly sessionsAccessible: string;
  readonly supplementalText: string | null;
  readonly accessibilityLabel: string;
  readonly tooltipText: string;
  readonly reservationNotice: string | null;
  readonly fromSnapshotFallback: boolean;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/** True when a capacity metrics record carries at least one real, displayable CPU or memory value. */
function hasDisplayableCapacityMetrics(metrics: CapacityMetrics | null | undefined): boolean {
  if (!metrics) return false;
  const cpuUsable = typeof metrics.remainingCpuPercent === "number" && Number.isFinite(metrics.remainingCpuPercent);
  const memUsable =
    typeof metrics.totalMemMB === "number"
    && Number.isFinite(metrics.totalMemMB)
    && metrics.totalMemMB > 0
    && typeof metrics.availMemMB === "number"
    && Number.isFinite(metrics.availMemMB)
    && metrics.availMemMB >= 0;
  return cpuUsable || memUsable;
}

/**
 * R250: an `unknown` scheduler capacity with no metrics is only a backoff/failure placeholder,
 * never authoritative display data. Offline and every concrete verdict stay authoritative, as do
 * `unknown` records that still carry real CPU or memory numbers.
 */
function isAuthoritativeSchedulerCapacity(capacity: CapacityHostView | null): boolean {
  if (!capacity || !capacity.verdict) return false;
  const code = capacity.verdict.code;
  if (code === "offline" || code !== "unknown") return true;
  return hasDisplayableCapacityMetrics(capacity.metrics);
}

/** R250: concise, honest reasons for a non-offline host that has no displayable data yet. */
const UNKNOWN_VIEW_STATUS_REASONS: Readonly<Record<string, string>> = Object.freeze({
  pending: "正在获取主机数据",
  unavailable: "暂未建立主机资源连接",
  timeout: "获取主机资源超时，稍后重试",
  error: "获取主机资源失败，稍后重试",
});

function withUnknownReason(capacity: CapacityHostView, reasonText: string): CapacityHostView {
  return {
    ...capacity,
    verdict: { ...capacity.verdict, reasonText },
  };
}

export function buildCapacityRowModel(input: CapacityRowInput): CapacityRowModel {
  const view = input.view;
  const schedulerHost = input.schedulerHost ?? null;
  const schedulerCapacity = (schedulerHost?.capacity ?? null) as CapacityHostView | null;
  let capacity: CapacityHostView;
  let label = view.label || schedulerHost?.label || view.serverId;
  let schedulerFallbackNote: string | null = null;
  const explicitOffline = view.status === "offline" || schedulerHost?.online === false;
  if (explicitOffline) {
    // R250 red line: an explicitly offline host is never shown with stale healthy metrics.
    capacity = schedulerCapacity && schedulerCapacity.verdict?.code === "offline"
      ? schedulerCapacity
      : buildCapacityHostView({ offline: true, facts: {} });
  } else if (schedulerCapacity && isAuthoritativeSchedulerCapacity(schedulerCapacity)) {
    capacity = schedulerCapacity;
  } else if (view.status === "ready" && view.snapshot) {
    capacity = deriveCapacityFromSnapshot(view.snapshot, { now: input.now });
    if (schedulerCapacity && schedulerCapacity.verdict?.code === "unknown") {
      const schedulerReason = typeof schedulerCapacity.verdict.reasonText === "string"
        ? schedulerCapacity.verdict.reasonText.trim()
        : "";
      schedulerFallbackNote = schedulerReason.length > 0
        ? `调度视图暂未同步（${schedulerReason}），以下为直连实时读数`
        : "调度视图暂未同步，以下为直连实时读数";
    }
  } else {
    capacity = buildCapacityHostView({
      offline: false,
      unknown: true,
      facts: {},
    });
    const statusReason = UNKNOWN_VIEW_STATUS_REASONS[view.status];
    if (statusReason) capacity = withUnknownReason(capacity, statusReason);
  }
  const verdict = capacity.verdict;
  const metrics = capacity.metrics;
  const offline = verdict.code === "offline";
  const controller = verdict.code === "controller";
  const dotShape = CAPACITY_DOT_SHAPES[verdict.code];
  const tone = verdict.tone;

  const cpuKnown = !offline && metrics.remainingCpuPercent !== null;
  // R196: CPU and memory colour independently from their own true remaining values (never from verdict tone),
  // so CPU yellow + memory red never bleeds CPU into red, and paused/backing_off still colour by real remaining.
  const cpuColorRole: "neutral" | "warning" | "danger" = !cpuKnown
    ? "neutral"
    : verdict.cpuColor === "red"
      ? "danger"
      : verdict.cpuColor === "yellow"
        ? "warning"
        : "neutral";
  const cpuTriggered = cpuColorRole !== "neutral";
  const cpu: CapacityRowMetricModel = {
    // R196: floored true 60s average remaining CPU percent; 5s spikes never trigger arrows.
    text: cpuKnown && metrics.remainingCpuPercent !== null ? String(metrics.remainingCpuPercent) : "—",
    unit: cpuKnown ? "%" : "",
    star: cpuKnown && metrics.cpuStar,
    arrow: false,
    remainingFraction: cpuKnown && metrics.cpuRemainingFraction !== null ? clamp01(metrics.cpuRemainingFraction) : null,
    barFraction: cpuKnown && metrics.cpuRemainingFraction !== null ? clamp01(metrics.netCpuRemaining) : null,
    reservedFraction: cpuKnown && metrics.cpuRemainingFraction !== null ? clamp01(metrics.reservedCpuSegment) : 0,
    triggered: cpuTriggered,
    colorRole: cpuColorRole,
  };

  const memKnown = !offline && metrics.totalMemMB !== null && metrics.availMemMB !== null;
  const memColorRole: "neutral" | "warning" | "danger" = !memKnown
    ? "neutral"
    : verdict.memoryColor === "red"
      ? "danger"
      : verdict.memoryColor === "yellow"
        ? "warning"
        : "neutral";
  const memoryTriggered = memColorRole !== "neutral";
  const memoryDisplayGB =
    typeof metrics.displayAvailMemGB === "number" && Number.isFinite(metrics.displayAvailMemGB)
      ? metrics.displayAvailMemGB
      : metrics.availMemMB !== null
        ? Math.floor((metrics.availMemMB / 1024) * 10 + 1e-9) / 10
        : 0;
  const memory: CapacityRowMetricModel = {
    // R196: physical available memory GB floored to 1 decimal place (no 3GB pre-deduction).
    text: memKnown ? memoryDisplayGB.toFixed(1) : "—",
    unit: memKnown ? "GB" : "",
    star: false,
    arrow: false,
    remainingFraction: memKnown && metrics.memRemainingFraction !== null ? clamp01(metrics.memRemainingFraction) : null,
    barFraction: memKnown && metrics.memRemainingFraction !== null ? clamp01(metrics.netMemRemaining) : null,
    reservedFraction: memKnown && metrics.memRemainingFraction !== null ? clamp01(metrics.reservedMemSegment) : 0,
    triggered: memoryTriggered,
    colorRole: memColorRole,
  };

  const running = typeof schedulerHost?.runningCount === "number" && Number.isFinite(schedulerHost.runningCount)
    ? schedulerHost.runningCount
    : view.status === "ready" && view.snapshot && typeof view.snapshot.runningCount === "number" && Number.isFinite(view.snapshot.runningCount)
      ? view.snapshot.runningCount
      : null;
  const sessionsText = controller ? "" : offline ? "—" : running !== null && running >= 0 ? String(Math.floor(running)) : "—";
  const sessionsAccessible = controller
    ? "会话数不适用（主控机）"
    : offline
      ? "离线，会话数未知"
    : running !== null && running >= 0
      ? `运行中 ${Math.floor(running)} 个会话`
      : "会话数未知";

  const supplementalParts: string[] = [];
  if (verdict.code !== "ok" && verdict.reasonText) supplementalParts.push(verdict.reasonText);
  if (schedulerFallbackNote) supplementalParts.push(schedulerFallbackNote);
  if (cpu.star && metrics.cpuStarReason) supplementalParts.push(metrics.cpuStarReason);
  const supplementalText = supplementalParts.length > 0 ? supplementalParts.join("；") : null;

  const reservedCores = metrics.reservedCores;
  const reservedMemGB = metrics.reservedMemMB / 1024;
  const reservedText = reservedCores > 0 || metrics.reservedMemMB > 0
    ? `已预留 ${reservedCores.toFixed(2).replace(/\.?0+$/, "")} 核 / ${reservedMemGB.toFixed(2).replace(/\.?0+$/, "")} GB`
    : null;
  const reservationNotice = capacityReservationNotice(capacity);

  const segments: string[] = [`${label}，结论：${verdict.label}`];
  if (verdict.code !== "ok" && verdict.reasonText) segments.push(`原因：${verdict.reasonText}`);
  if (schedulerFallbackNote) segments.push(`说明：${schedulerFallbackNote}`);
  if (!cpuKnown) {
    segments.push("CPU 数据不可用");
  } else {
    const averageLabel = metrics.cpuSource === "fallback-short"
      ? "旧版主机回退短窗值，非 60 秒平均"
      : metrics.cpuPartialWindow && metrics.cpuSpanSeconds !== null
        ? `已统计 ${metrics.cpuSpanSeconds} 秒，不足 60 秒平均`
        : "60 秒平均";
    segments.push(`CPU 剩余 ${metrics.remainingCpuPercent}%${cpu.star ? "*" : ""}（${averageLabel}）`);
  }
  if (!memKnown) {
    segments.push("内存数据不可用");
  } else {
    const memPctPart = metrics.remainingMemPercent !== null ? `（物理可用占比 ${metrics.remainingMemPercent}%）` : "";
    segments.push(`内存剩余 ${memory.text} GB${memPctPart}`);
  }
  if (reservedText) segments.push(reservedText);
  segments.push(sessionsAccessible);
  if (metrics.instantaneousRemainingCpuPercent !== null && !offline) segments.push(`瞬时 CPU 剩余 ${metrics.instantaneousRemainingCpuPercent}%`);
  if (!offline && metrics.totalMemMB !== null) segments.push(`内存总量 ${(metrics.totalMemMB / 1024).toFixed(1)} GB`);
  if (controller) segments.push("本机为主控，不参与派单");
  if (reservationNotice) segments.push(reservationNotice);
  const accessibilityLabel = segments.join("；");
  void clamp01;

  return Object.freeze({
    serverId: view.serverId,
    label,
    capacity,
    verdict,
    metrics,
    dotShape,
    tone,
    cpu,
    memory,
    sessionsText,
    sessionsAccessible,
    supplementalText,
    accessibilityLabel,
    tooltipText: accessibilityLabel,
    reservationNotice,
    fromSnapshotFallback: capacity.source === "snapshot-fallback" || capacity.reservationIncluded === false,
  });
}

/** Build all rows in the FIXED host order (the resource store order); never re-sorts by load. */
export function buildCapacityRows(inputs: readonly CapacityRowInput[]): CapacityRowModel[] {
  return inputs.map((input) => buildCapacityRowModel(input));
}

export interface CollapsedMetricModel {
  /** R190 remaining CPU integer for the single-line collapsed meter, e.g. "75" or "75*" for partial/legacy data. */
  readonly cpuRemainingPercentText: string;
  /** R190 remaining memory integer (100 - memPercent), e.g. "62". */
  readonly memRemainingPercentText: string;
  readonly cpuRemainingPercent: number | null;
  readonly memRemainingPercent: number | null;
  readonly cpuArrow: boolean;
  /** Backward-compatible aliases: both now carry the remaining integer text, never used percent. */
  readonly cpuPercentText: string;
  readonly memPercentText: string;
}

export function formatCollapsedMetric(model: CapacityRowModel): CollapsedMetricModel {
  // R190: collapsed meters show the same remaining language as the full battery graphic:
  // CPU remaining = 100 - rounded 60s-average used% (fallback short-window kept with *),
  // memory remaining = 100 - current used%. Colors are still decided only by trigger flags.
  const offline = model.verdict.code === "offline";
  const cpuRemainingPercent = offline || model.cpu.text === "—" || model.metrics.remainingCpuPercent === null ? null : model.metrics.remainingCpuPercent;
  const memRemainingPercent = offline || model.metrics.remainingMemPercent === null ? null : model.metrics.remainingMemPercent;
  const cpuText = cpuRemainingPercent === null ? "—" : `${cpuRemainingPercent}${model.cpu.star ? "*" : ""}`;
  const memText = memRemainingPercent === null ? "—" : String(memRemainingPercent);
  return {
    cpuRemainingPercentText: cpuText,
    memRemainingPercentText: memText,
    cpuRemainingPercent,
    memRemainingPercent,
    cpuPercentText: cpuText,
    memPercentText: memText,
    cpuArrow: model.cpu.arrow,
  };
}
