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
  readonly barFraction: number | null;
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

export function buildCapacityRowModel(input: CapacityRowInput): CapacityRowModel {
  const view = input.view;
  const schedulerHost = input.schedulerHost ?? null;
  const schedulerCapacity = schedulerHost?.capacity ?? null;
  let capacity: CapacityHostView;
  let label = view.label || schedulerHost?.label || view.serverId;
  if (schedulerCapacity) {
    capacity = schedulerCapacity as unknown as CapacityHostView;
  } else if (view.status === "ready" && view.snapshot) {
    capacity = deriveCapacityFromSnapshot(view.snapshot, { now: input.now });
  } else {
    const offline = view.status === "offline" || schedulerHost?.online === false;
    capacity = buildCapacityHostView({
      offline,
      unknown: !offline,
      facts: {},
    });
  }
  const verdict = capacity.verdict;
  const metrics = capacity.metrics;
  const offline = verdict.code === "offline";
  const controller = verdict.code === "controller";
  const dotShape = CAPACITY_DOT_SHAPES[verdict.code];
  const tone = verdict.tone;

  const cpuKnown = !offline && metrics.cpuPercent !== null;
  const cpuTriggered = verdict.cpuTriggered && (tone === "warning" || tone === "danger");
  const cpu: CapacityRowMetricModel = {
    text: cpuKnown ? String(metrics.cpuPercent) : "—",
    unit: cpuKnown ? "%" : "",
    star: cpuKnown && metrics.cpuStar,
    arrow: cpuTriggered && verdict.burst,
    barFraction: cpuKnown && metrics.cpuBarFraction !== null ? clamp01(metrics.cpuBarFraction) : null,
    reservedFraction: cpuKnown ? clamp01(metrics.reservedCpuBarFraction) : 0,
    triggered: cpuTriggered,
    colorRole: cpuTriggered ? (tone === "danger" ? "danger" : "warning") : "neutral",
  };

  const memKnown = !offline && metrics.totalMemMB !== null && metrics.availMemMB !== null;
  const memoryTriggered = verdict.memoryTriggered && (tone === "warning" || tone === "danger");
  const memory: CapacityRowMetricModel = {
    text: memKnown ? metrics.availableAfterReserveGB.toFixed(1) : "—",
    unit: memKnown ? "GB" : "",
    star: false,
    arrow: false,
    barFraction: memKnown && metrics.memoryBarFraction !== null ? clamp01(metrics.memoryBarFraction) : null,
    reservedFraction: memKnown ? clamp01(metrics.reservedMemBarFraction) : 0,
    triggered: memoryTriggered,
    colorRole: memoryTriggered ? (tone === "danger" ? "danger" : "warning") : "neutral",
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
  if (!cpuKnown) {
    segments.push("CPU 数据不可用");
  } else {
    const cpuBarPct = cpu.barFraction !== null ? Math.round(cpu.barFraction * 100) : null;
    const averageLabel = metrics.cpuSource === "fallback-short"
      ? "旧版主机回退短窗值，非 60 秒平均"
      : metrics.cpuPartialWindow && metrics.cpuSpanSeconds !== null
        ? `已统计 ${metrics.cpuSpanSeconds} 秒，不足 60 秒平均`
        : "60 秒平均";
    segments.push(`CPU ${metrics.cpuPercent}%${cpu.star ? "*" : ""}（${averageLabel}${cpu.arrow ? "，短时突发" : ""}）${cpuBarPct !== null ? `，距承接上限还剩 ${100 - cpuBarPct}%` : ""}`);
  }
  if (!memKnown) {
    segments.push("内存数据不可用");
  } else {
    const memBarPct = memory.barFraction !== null ? Math.round(memory.barFraction * 100) : null;
    segments.push(`可用内存 ${metrics.availableAfterReserveGB.toFixed(1)} GB（已扣基础保留 ${(metrics.baseReserveMB / 1024).toFixed(1)} GB，不为负）${memBarPct !== null ? `，距承接上限还剩 ${100 - memBarPct}%` : ""}`);
  }
  if (reservedText) segments.push(reservedText);
  segments.push(sessionsAccessible);
  if (metrics.instantaneousCpuPercent !== null && !offline) segments.push(`瞬时 CPU ${metrics.instantaneousCpuPercent}%`);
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

export function formatCollapsedMetric(model: CapacityRowModel): { cpuPercentText: string; memPercentText: string; cpuArrow: boolean } {
  // Collapsed state keeps raw percentages (CPU is the 60s average when real, legacy short fallback
  // otherwise; memory is current used %). Colors are decided by trigger flags, never by thresholds.
  const offline = model.verdict.code === "offline";
  const memPercent = offline ? null : model.metrics.memPercent;
  return {
    cpuPercentText: model.cpu.text === "—" ? "—" : model.cpu.text,
    memPercentText: memPercent === null ? "—" : String(memPercent),
    cpuArrow: model.cpu.arrow,
  };
}
