import { useEffect, useMemo, useState } from "react";
import { Modal, Platform, Pressable, ScrollView as NativeScrollView, Text, View, useWindowDimensions } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import type { SidebarTopSlotProps } from "../shared/sidebar-top-slot.ts";
import type { OrchestratorHostView } from "../shared/scheduler.ts";
import type { HostResourcesView } from "./host-resources-store.ts";
import { useHostResources } from "./use-host-resources.ts";
import { useResourceBarDevicePreferencesSync } from "./use-resource-bar-device-preferences.ts";
import { formatMetricPercent, isDarkColor, shortHostNames } from "./host-resources-format.ts";
import {
  MOBILE_RESOURCE_BAR_STYLE_OPTIONS,
  setResourceBarStyle,
  setMobileResourceBarStyle,
  useResourceBarStyle,
  useMobileResourceBarStyle,
  type MobileResourceBarStyle,
} from "./mobile-resource-bar-style.ts";
import {
  buildCapacityRows,
  buildCapacityRowModel,
  capacityBarColor,
  capacityDotColor,
  capacityConclusionColor,
  capacityMetricColor,
  capacityPalette,
  capacityReservationColor,
  formatCollapsedMetric,
  type CapacityRowInput,
  type CapacityRowMetricModel,
  type CapacityRowModel,
} from "./capacity-view-model.ts";

/**
 * R188 — quiet, alignment-first host resource surfaces.
 *
 * Collapsed PC footer / mobile top strip keep the compact single-line meters (now preceded by a
 * shape-coded verdict dot; numbers are neutral unless that resource actually triggered the
 * scheduler limitation). R190: every number and every graphic speaks remaining capacity like a
 * battery — fuller means more left, empty means cannot accept more, and only structured triggers
 * turn the affected metric yellow/red. The expanded PC popover and mobile drawer share ONE pure
 * view model and ONE list panel: title "主机", icon-only title actions (refresh / pause-resume /
 * settings inline), one column header (剩余 CPU / 剩余内存 / 会话), fixed-order rows with thin
 * separators, remaining battery gauges with gray reservation segments, and a single tappable
 * supplemental explanation line on mobile.
 */

export const PC_RESOURCE_BAR_HEIGHT = 28;
export const PC_METER_ALIAS_FONT_SIZE = 12;
export const PC_METER_ALIAS_LINE_HEIGHT = 16;
export const PC_METER_VALUES_FONT_SIZE = 9.5;
export const PC_METER_VALUES_LINE_HEIGHT = 10.5;
export const PC_METER_VALUES_MIN_WIDTH = 18;
export const PC_BAR_COLUMN_WIDTH = 4;
export const PC_BAR_COLUMN_HEIGHT = 16;
export const PC_BAR_COLUMN_RADIUS = 2;
export const PC_BAR_COLUMN_GAP = 3;
export const PC_RING_OUTER_DIAMETER = 20;
export const PC_RING_INNER_DIAMETER = 13;
export const PC_RING_STROKE_WIDTH = 2.5;
export const PC_DETAIL_PANEL_MAX_WIDTH = 540;
/** R188 frozen list geometry. */
export const CAPACITY_DESKTOP_ROW_HEIGHT = 48;
export const CAPACITY_DESKTOP_NAME_WIDTH = 96;
export const CAPACITY_DESKTOP_CPU_WIDTH = 88;
export const CAPACITY_DESKTOP_MEM_WIDTH = 96;
export const CAPACITY_DESKTOP_SESSION_WIDTH = 30;
export const CAPACITY_DESKTOP_COLUMN_GAP = 20;
export const CAPACITY_DESKTOP_DOT_SIZE = 7;
export const CAPACITY_MOBILE_ROW_HEIGHT = 56;
export const CAPACITY_MOBILE_CPU_WIDTH = 76;
export const CAPACITY_MOBILE_MEM_WIDTH = 84;
export const CAPACITY_MOBILE_SESSION_WIDTH = 26;
export const CAPACITY_MOBILE_COLUMN_GAP = 14;

export const MOBILE_HOST_RESOURCE_BAR_MAX_WIDTH = 640;
export const MOBILE_RESOURCE_BAR_HEIGHT = 44;
export const MOBILE_RESOURCE_BAR_PADDING_HORIZONTAL = 8;
const MOBILE_METER_ALIAS_FONT_SIZE = 14;
const MOBILE_METER_VALUES_FONT_SIZE = 11;
const MOBILE_METER_VALUES_LINE_HEIGHT = 12;
export const MOBILE_METER_VALUE_MIN_WIDTH = 22;
export const MOBILE_METER_TRACK_LIGHT = "#dedee3";
export const MOBILE_BAR_COLUMN_WIDTH = 5;
export const MOBILE_BAR_COLUMN_HEIGHT = 18;
export const MOBILE_BAR_COLUMN_RADIUS = 2.5;
export const MOBILE_BAR_COLUMN_GAP = 4;
export const MOBILE_RING_OUTER_DIAMETER = 24;
export const MOBILE_RING_INNER_DIAMETER = 16;
export const MOBILE_RING_STROKE_WIDTH = 3;

const NUMERIC = { fontVariant: ["tabular-nums"] as const };

function webTitle(text: string): Record<string, unknown> {
  // Native hover is a no-op, but web/desktop forwards this as the real HTML title tooltip.
  return { title: text };
}

function themeIsDark(theme: any): boolean {
  return isDarkColor(theme?.colors?.surface0) || isDarkColor(theme?.colors?.surface1) || isDarkColor(theme?.colors?.surface2);
}

function withSoftAlpha(color: string, alphaHex: string): string | null {
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : null;
}

function mobileTrackColor(theme: any): string {
  if (!themeIsDark(theme)) return MOBILE_METER_TRACK_LIGHT;
  const border = String(theme?.colors?.border ?? "");
  return withSoftAlpha(border, "80") ?? border;
}

export function shouldRenderMobileHostResourceBar(input: {
  readonly platformOS?: string | null;
  readonly layoutPlatform?: string | null;
  readonly compact?: boolean | null;
  readonly viewportWidth?: number | null;
}): boolean {
  const os = typeof input.platformOS === "string" ? input.platformOS : "";
  if (os === "ios" || os === "android") return true;
  const layoutPlatform = typeof input.layoutPlatform === "string" ? input.layoutPlatform : "";
  if (layoutPlatform === "ios" || layoutPlatform === "android") return true;
  if (input.compact === true) return true;
  const width = input.viewportWidth;
  return typeof width === "number" && Number.isFinite(width) && width > 0 && width <= MOBILE_HOST_RESOURCE_BAR_MAX_WIDTH;
}

/* --------------------------------------------------------------------------------------------- */
/* Shared cells: status glyph, metric gauge, icon button                                        */
/* --------------------------------------------------------------------------------------------- */

export function HostVerdictGlyph({ shape, color, size = CAPACITY_DESKTOP_DOT_SIZE, testID }: { shape: CapacityRowModel["dotShape"]; color: string; size?: number; testID?: string }) {
  const styleBase = { width: size, height: size, flexShrink: 0, alignItems: "center" as const, justifyContent: "center" as const };
  switch (shape) {
    case "solid-circle":
      return <View testID={testID} style={[styleBase, { borderRadius: size / 2, backgroundColor: color }]} />;
    case "solid-square":
      return <View testID={testID} style={[styleBase, { borderRadius: 1.5, backgroundColor: color }]} />;
    case "dash":
      return (
        <View testID={testID} style={styleBase}>
          <View style={{ width: size, height: 2, borderRadius: 1, backgroundColor: color }} />
        </View>
      );
    case "hollow-circle":
      return <View testID={testID} style={[styleBase, { borderRadius: size / 2, borderWidth: 1.4, borderColor: color, backgroundColor: "transparent" }]} />;
    case "hollow-circle-muted":
      return <View testID={testID} style={[styleBase, { borderRadius: size / 2, borderWidth: 1.4, borderColor: color, backgroundColor: "transparent" }]} />;
    case "half-circle":
      return (
        <View testID={testID} style={[styleBase, { borderRadius: size / 2, borderWidth: 1.2, borderColor: color, overflow: "hidden", backgroundColor: "transparent" }]}>
          <View style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: size / 2, backgroundColor: color }} />
        </View>
      );
    case "ring-dot":
      return (
        <View testID={testID} style={[styleBase, { borderRadius: size / 2, borderWidth: 1.3, borderColor: color, backgroundColor: "transparent" }]}>
          <View style={{ width: size / 2.8, height: size / 2.8, borderRadius: size / 5.6, backgroundColor: color }} />
        </View>
      );
    case "pause-bars":
      return (
        <View testID={testID} style={[styleBase, { flexDirection: "row", gap: 1.2 }]}>
          <View style={{ width: 1.7, height: size, borderRadius: 0.8, backgroundColor: color }} />
          <View style={{ width: 1.7, height: size, borderRadius: 0.8, backgroundColor: color }} />
        </View>
      );
    case "hollow-diamond":
    default:
      return (
        <View testID={testID} style={styleBase}>
          <View style={{ width: size - 2.5, height: size - 2.5, borderWidth: 1.2, borderColor: color, transform: [{ rotate: "45deg" }], backgroundColor: "transparent" }} />
        </View>
      );
  }
}

/* --------------------------------------------------------------------------------------------- */
/* Collapsed meters (PC footer + mobile strip)                                                  */
/* --------------------------------------------------------------------------------------------- */

interface CollapsedMeterModel {
  readonly row: CapacityRowModel;
  readonly serverId: string;
  readonly shortName: string;
  /** R190 remaining percentages drive the collapsed column heights and ring arcs directly. */
  readonly cpuRemainingPercent: number | null;
  readonly memRemainingPercent: number | null;
  readonly cpuText: string;
  readonly memText: string;
  readonly cpuColor: string;
  readonly memColor: string;
  readonly cpuGraphicColor: string;
  readonly memGraphicColor: string;
  readonly dotColor: string;
  readonly dotShape: CapacityRowModel["dotShape"];
  readonly muted: boolean;
}

function collapsedMeterFromRow(row: CapacityRowModel, shortName: string, theme: any): CollapsedMeterModel {
  const isDark = themeIsDark(theme);
  const colors = theme.colors;
  const palette = capacityPalette(isDark, colors);
  const collapsed = formatCollapsedMetric(row);
  // R188 r2 R-06/R-07: controller and offline are both quiet rows using the same direct muted
  // gray for alias and values; neither relies on ancestor opacity.
  const muted = row.verdict.code === "controller" || row.verdict.code === "offline";
  const neutralText = muted ? palette.foregroundMuted : palette.foreground;
  const cpuRemainingPercent = row.verdict.code === "offline" || collapsed.cpuRemainingPercent === null ? null : collapsed.cpuRemainingPercent;
  const memRemainingPercent = row.verdict.code === "offline" || collapsed.memRemainingPercent === null ? null : collapsed.memRemainingPercent;
  return {
    row,
    serverId: row.serverId,
    shortName,
    cpuRemainingPercent: Number.isFinite(cpuRemainingPercent as number) ? cpuRemainingPercent : null,
    memRemainingPercent: Number.isFinite(memRemainingPercent as number) ? memRemainingPercent : null,
    // Keep the honest star on the collapsed CPU integer when the average window is still partial
    // or an old host only reported the short-window value; memory never carries the star.
    cpuText: collapsed.cpuRemainingPercentText === "—" ? formatMetricPercent(null) : collapsed.cpuRemainingPercentText,
    memText: formatMetricPercent(memRemainingPercent),
    cpuColor: row.cpu.triggered ? capacityMetricColor(true, row.cpu.colorRole as any, isDark, colors) : neutralText,
    memColor: row.memory.triggered ? capacityMetricColor(true, row.memory.colorRole as any, isDark, colors) : neutralText,
    cpuGraphicColor: row.cpu.triggered ? capacityBarColor(true, row.cpu.colorRole as any, isDark, colors) : palette.neutralBar,
    memGraphicColor: row.memory.triggered ? capacityBarColor(true, row.memory.colorRole as any, isDark, colors) : palette.neutralBar,
    dotColor: capacityDotColor(row.tone, isDark, colors),
    dotShape: row.dotShape,
    muted,
  };
}

function schedulerHostMap(view: ReturnType<typeof useHostResources>["orchestratorView"]): Map<string, OrchestratorHostView> {
  const map = new Map<string, OrchestratorHostView>();
  for (const host of view?.hosts ?? []) map.set(host.serverId, host);
  return map;
}

function capacityInputsFor(resources: ReturnType<typeof useHostResources>): CapacityRowInput[] {
  const scheduler = schedulerHostMap(resources.orchestratorView);
  if (resources.hosts.length > 0) {
    return resources.hosts.map((view) => ({ view, schedulerHost: scheduler.get(view.serverId) ?? null }));
  }
  return (resources.orchestratorView?.hosts ?? []).map((host) => ({
    view: { serverId: host.serverId, label: host.label, status: host.online ? "ready" : "offline" } satisfies HostResourcesView,
    schedulerHost: host,
  }));
}

/* --------------------------------------------------------------------------------------------- */
/* PC collapsed 28px footer                                                                     */
/* --------------------------------------------------------------------------------------------- */

function PcDualColumnBars({ meter, theme }: { meter: CollapsedMeterModel; theme: any }) {
  const trackColor = mobileTrackColor(theme);
  const columns: readonly { kind: "cpu" | "mem"; percent: number | null; color: string }[] = [
    { kind: "cpu", percent: meter.cpuRemainingPercent, color: meter.cpuGraphicColor },
    { kind: "mem", percent: meter.memRemainingPercent, color: meter.memGraphicColor },
  ];
  return (
    <View testID={`host-resources-pc-bars-${meter.serverId}`} style={{ flexDirection: "row", alignItems: "flex-end", gap: PC_BAR_COLUMN_GAP, height: PC_BAR_COLUMN_HEIGHT, flexShrink: 0 }}>
      {columns.map((column) => {
        const fillHeight = (column.percent === null ? "0%" : `${column.percent}%`) as `${number}%`;
        const showFill = column.percent !== null && column.percent > 0;
        return (
          <View key={column.kind} testID={`host-resources-pc-meter-${column.kind}-track-${meter.serverId}`} style={{ width: PC_BAR_COLUMN_WIDTH, height: PC_BAR_COLUMN_HEIGHT, borderRadius: PC_BAR_COLUMN_RADIUS, backgroundColor: trackColor, overflow: "hidden", position: "relative" }}>
            {showFill ? (
              <View testID={`host-resources-pc-meter-${column.kind}-fill-${meter.serverId}`} style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: fillHeight, borderRadius: PC_BAR_COLUMN_RADIUS, backgroundColor: column.color }} />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function MobileRingArc({ sid, kind, diameter, stroke, percent, color, trackColor }: { sid: string; kind: "cpu" | "mem"; diameter: number; stroke: number; percent: number | null; color: string; trackColor: string }) {
  const radius = (diameter - stroke) / 2;
  const center = diameter / 2;
  const ringStyle = { position: "absolute" as const, width: diameter, height: diameter, borderRadius: center, borderWidth: stroke, borderStyle: "solid" as const, borderColor: color };
  const theta = percent === null ? 0 : Math.min(360, Math.max(0, percent * 3.6));
  const partial = percent !== null && theta > 0 && theta < 360;
  const rightDeg = partial ? Math.min(theta, 180) : 0;
  const leftDeg = partial ? Math.max(0, theta - 180) : 0;
  const cap = (angleDeg: number, suffix: "start" | "end") => {
    const angle = (angleDeg * Math.PI) / 180;
    const x = center + radius * Math.sin(angle) - stroke / 2;
    const y = center - radius * Math.cos(angle) - stroke / 2;
    return <View key={suffix} testID={`host-resource-ring-${kind}-cap-${suffix}-${sid}`} style={{ position: "absolute", left: x, top: y, width: stroke, height: stroke, borderRadius: stroke / 2, backgroundColor: color }} />;
  };
  return (
    <View testID={`host-resource-ring-${kind}-${sid}`} style={{ position: "relative", width: diameter, height: diameter, flexShrink: 0 }}>
      <View testID={`host-resource-ring-${kind}-track-${sid}`} style={{ position: "absolute", left: 0, top: 0, width: diameter, height: diameter, borderRadius: center, borderWidth: stroke, borderStyle: "solid", borderColor: trackColor }} />
      {percent !== null && theta >= 360 ? <View testID={`host-resource-ring-${kind}-full-${sid}`} style={ringStyle} /> : null}
      {partial && rightDeg > 0 ? (
        <View testID={`host-resource-ring-${kind}-right-clip-${sid}`} style={{ position: "absolute", left: center, top: 0, width: center, height: diameter, overflow: "hidden" }}>
          <View testID={`host-resource-ring-${kind}-right-rot-${sid}`} style={{ position: "absolute", left: -center, top: 0, width: diameter, height: diameter, transform: [{ rotate: `${-(180 - rightDeg)}deg` }] }}>
            <View style={{ position: "absolute", left: center, top: 0, width: center, height: diameter, overflow: "hidden" }}>
              <View testID={`host-resource-ring-${kind}-right-arc-${sid}`} style={[ringStyle, { left: -center }]} />
            </View>
          </View>
        </View>
      ) : null}
      {partial && leftDeg > 0 ? (
        <View testID={`host-resource-ring-${kind}-left-clip-${sid}`} style={{ position: "absolute", left: 0, top: 0, width: center, height: diameter, overflow: "hidden" }}>
          <View testID={`host-resource-ring-${kind}-left-rot-${sid}`} style={{ position: "absolute", left: 0, top: 0, width: diameter, height: diameter, transform: [{ rotate: `${-(180 - leftDeg)}deg` }] }}>
            <View style={{ position: "absolute", left: 0, top: 0, width: center, height: diameter, overflow: "hidden" }}>
              <View testID={`host-resource-ring-${kind}-left-arc-${sid}`} style={ringStyle} />
            </View>
          </View>
        </View>
      ) : null}
      {partial ? cap(0, "start") : null}
      {partial ? cap(theta, "end") : null}
    </View>
  );
}

function PcConcentricRings({ meter, theme }: { meter: CollapsedMeterModel; theme: any }) {
  const trackColor = mobileTrackColor(theme);
  const inset = (PC_RING_OUTER_DIAMETER - PC_RING_INNER_DIAMETER) / 2;
  return (
    <View testID={`host-resources-pc-rings-${meter.serverId}`} style={{ position: "relative", width: PC_RING_OUTER_DIAMETER, height: PC_RING_OUTER_DIAMETER, flexShrink: 0 }}>
      <MobileRingArc sid={`pc-${meter.serverId}`} kind="cpu" diameter={PC_RING_OUTER_DIAMETER} stroke={PC_RING_STROKE_WIDTH} percent={meter.cpuRemainingPercent} color={meter.cpuGraphicColor} trackColor={trackColor} />
      <View style={{ position: "absolute", left: inset, top: inset, width: PC_RING_INNER_DIAMETER, height: PC_RING_INNER_DIAMETER }}>
        <MobileRingArc sid={`pc-${meter.serverId}`} kind="mem" diameter={PC_RING_INNER_DIAMETER} stroke={PC_RING_STROKE_WIDTH} percent={meter.memRemainingPercent} color={meter.memGraphicColor} trackColor={trackColor} />
      </View>
    </View>
  );
}

function PcMeterValues({ meter }: { meter: CollapsedMeterModel }) {
  const valueStyle = { minWidth: PC_METER_VALUES_MIN_WIDTH, fontSize: PC_METER_VALUES_FONT_SIZE, lineHeight: PC_METER_VALUES_LINE_HEIGHT, fontWeight: "500" as const, fontVariant: ["tabular-nums"] as const };
  return (
    <View testID={`host-resources-pc-values-${meter.serverId}`} style={{ flexDirection: "column", alignItems: "flex-start", justifyContent: "center", flexShrink: 0 }}>
      <Text testID={`host-resources-pc-value-cpu-${meter.serverId}`} style={[valueStyle, { color: meter.cpuColor }]}>{meter.cpuText}</Text>
      <Text testID={`host-resources-pc-value-mem-${meter.serverId}`} style={[valueStyle, { color: meter.memColor }]}>{meter.memText}</Text>
    </View>
  );
}

function PcMeterItem({ meter, theme, styleVariant }: { meter: CollapsedMeterModel; theme: any; styleVariant: MobileResourceBarStyle }) {
  return (
    <View testID={`host-resources-pc-chip-${meter.serverId}`} style={{ flexGrow: 0, flexShrink: 1, minWidth: 0, height: PC_RESOURCE_BAR_HEIGHT, flexDirection: "row", alignItems: "center", justifyContent: "flex-start", gap: styleVariant === "rings" ? 1.5 : 2.5 }}>
      <HostVerdictGlyph testID={`host-resources-pc-dot-${meter.serverId}`} shape={meter.dotShape} color={meter.dotColor} size={5} />
      <Text testID={`host-resources-pc-name-${meter.serverId}`} numberOfLines={1} style={{ flexShrink: 0, fontSize: PC_METER_ALIAS_FONT_SIZE, lineHeight: PC_METER_ALIAS_LINE_HEIGHT, fontWeight: "400", color: meter.muted ? capacityPalette(themeIsDark(theme), theme.colors).foregroundMuted : theme.colors.foreground }}>{meter.shortName}</Text>
      {meter.row.verdict.code === "offline" ? null : styleVariant === "rings" ? <PcConcentricRings meter={meter} theme={theme} /> : <PcDualColumnBars meter={meter} theme={theme} />}
      <PcMeterValues meter={meter} />
    </View>
  );
}

export function HostResourcesSidebarItem({ theme, openPopover }: PluginSidebarItemProps) {
  // R253: mount the Paseo device-settings bridge at the PC bottom bar entry (shared coordinator).
  useResourceBarDevicePreferencesSync();
  const resources = useHostResources();
  const styleVariant = useResourceBarStyle();
  // R188: collapsed meters colour the item that actually limited evaluateHost, so the
  // authoritative view is refreshed even before the popover is opened (fallback still works).
  useEffect(() => {
    void resources.refreshOrchestratorView();
  }, [resources.refreshCompletedSeq]);
  const shortNames = useMemo(() => shortHostNames(resources.hosts.map((host) => host.label)), [resources.hosts]);
  const rows = useMemo(() => buildCapacityRows(capacityInputsFor(resources)), [resources.hosts, resources.orchestratorView]);
  const hosts = resources.hosts;
  const shownRows = rows.slice(0, 4);
  const hiddenCount = Math.max(0, rows.length - shownRows.length);
  const meters = shownRows.map((row, index) => collapsedMeterFromRow(row, shortNames[index] ?? row.label.slice(0, 1), theme));
  const intervalSec = resources.intervalSec;
  const onlineCount = resources.onlineCount;
  const hostSummarySemantics = rows.map((row) => row.accessibilityLabel).join("；");
  const summaryLabel = `多机资源，${onlineCount} 台在线，共 ${rows.length} 台主机，每${intervalSec}秒刷新，${styleVariant === "rings" ? "双同心圆环" : "双竖立柱"}样式，点击打开主机资源与调度面板${hostSummarySemantics ? `；${hostSummarySemantics}` : ""}`;
  return (
    <View testID="host-resources-bar" style={{ width: "100%", alignSelf: "stretch", height: PC_RESOURCE_BAR_HEIGHT, minHeight: PC_RESOURCE_BAR_HEIGHT, maxHeight: PC_RESOURCE_BAR_HEIGHT, backgroundColor: "transparent", borderWidth: 0, paddingHorizontal: 0, paddingVertical: 0, overflow: "hidden", margin: 0 }}>
      <Pressable testID="host-resources-summary" accessibilityRole="button" accessibilityLabel={summaryLabel} {...webTitle(summaryLabel)} onPress={() => { openPopover(HostResourcesDetailPopover); }} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", width: "100%", height: PC_RESOURCE_BAR_HEIGHT, minHeight: PC_RESOURCE_BAR_HEIGHT, maxHeight: PC_RESOURCE_BAR_HEIGHT, paddingHorizontal: 8, paddingVertical: 4, margin: 0, gap: 2, backgroundColor: "transparent" }}>
        {rows.length === 0 ? (
          <Text style={{ fontSize: PC_METER_ALIAS_FONT_SIZE, lineHeight: PC_METER_ALIAS_LINE_HEIGHT, color: theme.colors.foregroundMuted }}>—</Text>
        ) : meters.map((meter) => <PcMeterItem key={meter.serverId} meter={meter} theme={theme} styleVariant={styleVariant} />)}
        {hiddenCount > 0 ? (
          <Text testID="host-resources-pc-summary-overflow" numberOfLines={1} style={[{ flexShrink: 0, fontSize: 10, lineHeight: 16, fontWeight: "600", color: theme.colors.foregroundMuted }, NUMERIC]}>{`+${hiddenCount}`}</Text>
        ) : null}
      </Pressable>
    </View>
  );
}

/* --------------------------------------------------------------------------------------------- */
/* Expanded unified list panel (desktop popover + mobile drawer)                                */
/* --------------------------------------------------------------------------------------------- */

type PanelVariant = "desktop" | "mobile";
type HostResourcesHook = ReturnType<typeof useHostResources>;

function IconAction({
  icon,
  label,
  onPress,
  testID,
  theme,
  variant,
  accent = false,
  expanded,
  disabled = false,
}: {
  icon: "RefreshCw" | "Pause" | "Play" | "Settings";
  label: string;
  onPress: () => void;
  testID: string;
  theme: any;
  variant: PanelVariant;
  accent?: boolean;
  expanded?: boolean;
  disabled?: boolean;
}) {
  const visual = variant === "mobile" ? 28 : 30;
  const hit = variant === "mobile" ? 44 : 32;
  const [hovered, setHovered] = useState(false);
  const colors = theme.colors;
  const iconColor = accent ? colors.accent : colors.foregroundMuted;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      {...webTitle(label)}
      {...(expanded !== undefined ? { accessibilityState: { expanded }, "aria-expanded": expanded } : {})}
      disabled={disabled}
      onHoverIn={() => { if (!disabled) setHovered(true); }}
      onHoverOut={() => { setHovered(false); }}
      onPress={onPress}
      style={{ width: hit, height: hit, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: hovered && !disabled ? colors.surface2 : "transparent", opacity: disabled ? 0.5 : 1 }}
    >
      <View style={{ width: visual, height: visual, alignItems: "center", justifyContent: "center" }}>
        <Icon name={icon} size={variant === "mobile" ? 14 : 15} color={iconColor} />
      </View>
    </Pressable>
  );
}

function PanelSegmented<T extends string | number>({
  options,
  value,
  onChange,
  theme,
  testID,
  ariaLabel,
  optionTestID,
  optionLabel,
  selectedLabel,
}: {
  options: readonly T[];
  value: T;
  onChange: (next: T) => void;
  theme: any;
  testID: string;
  ariaLabel: string;
  optionTestID: (option: T) => string;
  optionLabel: (option: T) => string;
  selectedLabel: (option: T) => string;
}) {
  const colors = theme.colors;
  return (
    <View testID={testID} accessibilityLabel={ariaLabel} style={{ flexDirection: "row", alignItems: "center", padding: 2, borderRadius: 7, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      {options.map((option) => {
        const active = option === value;
        const label = optionLabel(option);
        return (
          <Pressable
            key={String(option)}
            testID={optionTestID(option)}
            accessibilityRole="button"
            accessibilityLabel={selectedLabel(option)}
            accessibilityState={{ selected: active }}
            aria-selected={active}
            onPress={() => { onChange(option); }}
            style={{ height: 28, minWidth: 34, paddingHorizontal: 8, borderRadius: 5, borderWidth: 1, borderColor: active ? colors.foregroundMuted : "transparent", backgroundColor: active ? colors.surface2 : "transparent", alignItems: "center", justifyContent: "center" }}
          >
            <Text style={[{ fontSize: 11.5, lineHeight: 16, fontWeight: active ? "600" : "400", color: active ? colors.foreground : colors.foregroundMuted }, NUMERIC]}>{label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function MetricCell({
  kind,
  metric,
  width,
  theme,
  isDark,
  muted,
  serverId,
}: {
  kind: "cpu" | "mem";
  metric: CapacityRowMetricModel;
  width: number;
  theme: any;
  isDark: boolean;
  muted: boolean;
  serverId: string;
}) {
  const colors = theme.colors;
  const palette = capacityPalette(isDark, colors);
  const numberColor = metric.triggered
    ? capacityMetricColor(true, metric.colorRole as any, isDark, colors)
    : muted ? palette.foregroundMuted : palette.foreground;
  const barColor = capacityBarColor(metric.triggered, metric.colorRole as any, isDark, colors);
  const subduedColor = muted ? palette.foregroundMuted : colors.foregroundMuted;
  const fillPct = metric.barFraction === null ? 0 : Math.max(0, Math.min(100, metric.barFraction * 100));
  const reservedPct = Math.max(0, Math.min(100 - fillPct, metric.reservedFraction * 100));
  return (
    <View testID={`host-capacity-${kind}-col-${serverId}`} style={{ width, flexShrink: 0, minWidth: 0 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", height: 18 }}>
        <Text testID={`host-capacity-${kind}-value-${serverId}`} numberOfLines={1} style={{ fontSize: 13.5, lineHeight: 18, fontWeight: "500", fontVariant: ["tabular-nums"], color: numberColor }}>{metric.text}</Text>
        {metric.unit ? <Text testID={`host-capacity-${kind}-unit-${serverId}`} numberOfLines={1} style={{ fontSize: 10.5, lineHeight: 14, marginLeft: 1.5, color: subduedColor }}>{metric.unit}</Text> : null}
        {metric.arrow ? <Text testID={`host-capacity-cpu-arrow-${serverId}`} numberOfLines={1} style={{ fontSize: 12.5, lineHeight: 18, fontWeight: "600", marginLeft: 1.5, color: numberColor }}>↓</Text> : null}
        {metric.star ? <Text testID={`host-capacity-cpu-star-${serverId}`} numberOfLines={1} style={{ fontSize: 10.5, lineHeight: 14, marginLeft: 1.5, color: subduedColor }}>*</Text> : null}
      </View>
      {metric.barFraction !== null ? (
        <View
          testID={`host-capacity-${kind}-bar-${serverId}`}
          accessibilityLabel={kind === "cpu" ? "CPU 剩余电量条，总长表示最近 60 秒平均剩余百分比" : "内存剩余电量条，总长表示物理可用内存占总内存百分比"}
          style={{ height: 2, borderRadius: 1, marginTop: 5, backgroundColor: colors.surface2, overflow: "hidden", position: "relative", width: "100%" }}
        >
          <View testID={`host-capacity-${kind}-fill-${serverId}`} style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: `${fillPct}%`, borderRadius: 1, backgroundColor: barColor }} />
          {reservedPct > 0 ? (
            <View testID={`host-capacity-${kind}-reserved-${serverId}`} style={{ position: "absolute", left: `${fillPct}%`, top: 0, bottom: 0, width: `${reservedPct}%`, backgroundColor: capacityReservationColor(isDark) }} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function VerdictGroup({ row, theme, isDark, size }: { row: CapacityRowModel; theme: any; isDark: boolean; size: number }) {
  const colors = theme.colors;
  const dotColor = capacityDotColor(row.tone, isDark, colors);
  const textColor = capacityConclusionColor(row.tone, isDark, colors);
  return (
    <View testID={`host-capacity-verdict-group-${row.serverId}`} style={{ flexDirection: "row", alignItems: "center", gap: 4, minWidth: 0 }}>
      <HostVerdictGlyph testID={`host-capacity-dot-${row.serverId}`} shape={row.dotShape} color={dotColor} size={size} />
      <Text testID={`host-capacity-verdict-${row.serverId}`} numberOfLines={1} style={{ fontSize: 12, lineHeight: 16, fontWeight: "500", color: textColor }}>{row.verdict.label}</Text>
    </View>
  );
}

function HostCapacityRow({
  row,
  theme,
  isDark,
  variant,
  expanded,
  onToggle,
}: {
  row: CapacityRowModel;
  theme: any;
  isDark: boolean;
  variant: PanelVariant;
  expanded: boolean;
  onToggle?: () => void;
}) {
  const colors = theme.colors;
  const palette = capacityPalette(isDark, colors);
  const controller = row.verdict.code === "controller";
  const offline = row.verdict.code === "offline";
  // R188 r2 R-06/R-07: one direct muted gray for the whole quiet row (no opacity multiplier).
  const mutedRow = controller || offline;
  const nameColor = mutedRow ? palette.foregroundMuted : colors.foreground;
  const supplemental = expanded && row.supplementalText ? (
    <Text testID={`host-capacity-supplement-${row.serverId}`} style={{ fontSize: 12, lineHeight: 16, color: mutedRow ? palette.foregroundMuted : colors.foregroundMuted, paddingBottom: 8, paddingRight: 4 }}>{row.supplementalText}</Text>
  ) : null;
  if (variant === "desktop") {
    return (
      <View testID={`host-capacity-item-${row.serverId}`}>
        <View
          testID={`host-capacity-row-${row.serverId}`}
          accessibilityLabel={row.accessibilityLabel}
          {...webTitle(row.tooltipText)}
          style={{ height: CAPACITY_DESKTOP_ROW_HEIGHT, flexDirection: "row", alignItems: "center", gap: CAPACITY_DESKTOP_COLUMN_GAP }}
        >
          <Text testID={`host-capacity-name-${row.serverId}`} numberOfLines={1} ellipsizeMode="tail" style={{ width: CAPACITY_DESKTOP_NAME_WIDTH, flexShrink: 0, fontSize: 13.5, lineHeight: 18, fontWeight: "500", color: nameColor, overflow: "hidden" }}>{row.label}</Text>
          <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
            <VerdictGroup row={row} theme={theme} isDark={isDark} size={CAPACITY_DESKTOP_DOT_SIZE} />
          </View>
          <MetricCell kind="cpu" metric={row.cpu} width={CAPACITY_DESKTOP_CPU_WIDTH} theme={theme} isDark={isDark} muted={mutedRow} serverId={row.serverId} />
          <MetricCell kind="mem" metric={row.memory} width={CAPACITY_DESKTOP_MEM_WIDTH} theme={theme} isDark={isDark} muted={mutedRow} serverId={row.serverId} />
          <Text testID={`host-capacity-sessions-${row.serverId}`} numberOfLines={1} style={{ width: CAPACITY_DESKTOP_SESSION_WIDTH, flexShrink: 0, textAlign: "right", fontSize: 13.5, lineHeight: 18, fontWeight: "500", fontVariant: ["tabular-nums"], color: mutedRow ? palette.foregroundMuted : palette.foreground }}>{row.sessionsText}</Text>
        </View>
        {supplemental}
      </View>
    );
  }
  return (
    <View testID={`host-capacity-item-${row.serverId}`}>
      <Pressable
        testID={`host-capacity-row-${row.serverId}`}
        accessibilityRole="button"
        accessibilityLabel={row.accessibilityLabel}
        {...webTitle(row.tooltipText)}
        accessibilityState={{ expanded: row.supplementalText ? expanded : undefined }}
        aria-expanded={row.supplementalText ? expanded : undefined}
        disabled={!row.supplementalText}
        onPress={() => { onToggle?.(); }}
        style={{ minHeight: CAPACITY_MOBILE_ROW_HEIGHT, flexDirection: "row", alignItems: "center", gap: CAPACITY_MOBILE_COLUMN_GAP }}
      >
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, justifyContent: "center", gap: 3 }}>
          <Text testID={`host-capacity-name-${row.serverId}`} numberOfLines={1} ellipsizeMode="tail" style={{ fontSize: 13.5, lineHeight: 18, fontWeight: "500", color: nameColor, overflow: "hidden" }}>{row.label}</Text>
          <VerdictGroup row={row} theme={theme} isDark={isDark} size={CAPACITY_DESKTOP_DOT_SIZE} />
        </View>
        <MetricCell kind="cpu" metric={row.cpu} width={CAPACITY_MOBILE_CPU_WIDTH} theme={theme} isDark={isDark} muted={mutedRow} serverId={row.serverId} />
        <MetricCell kind="mem" metric={row.memory} width={CAPACITY_MOBILE_MEM_WIDTH} theme={theme} isDark={isDark} muted={mutedRow} serverId={row.serverId} />
        <Text testID={`host-capacity-sessions-${row.serverId}`} numberOfLines={1} style={{ width: CAPACITY_MOBILE_SESSION_WIDTH, flexShrink: 0, textAlign: "right", fontSize: 13.5, lineHeight: 18, fontWeight: "500", fontVariant: ["tabular-nums"], color: mutedRow ? palette.foregroundMuted : palette.foreground }}>{row.sessionsText}</Text>
      </Pressable>
      {supplemental}
    </View>
  );
}

function HostCapacityList({ resources, theme, variant }: { resources: HostResourcesHook; theme: any; variant: PanelVariant }) {
  const isDark = themeIsDark(theme);
  const colors = theme.colors;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const desktopStyle = useResourceBarStyle();
  const mobileStyle = useMobileResourceBarStyle();
  const styleVariant = variant === "mobile" ? mobileStyle : desktopStyle;
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const view = resources.orchestratorView;
  const paused = view?.doorbellPaused === true;
  const controlPending = resources.orchestratorControlPending;
  const rows = useMemo(() => buildCapacityRows(capacityInputsFor(resources)), [resources.hosts, resources.orchestratorView]);
  const notice = rows.some((row) => row.fromSnapshotFallback) ? "未含刚派出任务的预留" : null;
  useEffect(() => {
    void resources.refreshOrchestratorView();
  }, [resources.refreshCompletedSeq]);
  useEffect(() => {
    if (expandedRow && !rows.some((row) => row.serverId === expandedRow && row.supplementalText)) setExpandedRow(null);
  }, [rows, expandedRow]);

  const refresh = () => { void resources.refreshNow(); void resources.refreshOrchestratorView(true); };
  const togglePause = () => { if (view && !controlPending) void resources.setSchedulerPaused(!paused); };
  const prefix = variant === "mobile" ? "host-resource" : "host-resources";
  const pauseLabel = paused ? "恢复唤醒" : "暂停唤醒";
  const settingsLabel = settingsOpen ? "收起设置" : "设置";
  const intervalLabel = (seconds: number) => variant === "mobile" ? `刷新周期 ${seconds} 秒` : `刷新间隔 ${seconds}s`;
  const styleLabel = (value: string) => value === "bars" ? "竖柱" : "圆环";
  const setStyle = (value: MobileResourceBarStyle) => {
    if (variant === "mobile") setMobileResourceBarStyle(value);
    else setResourceBarStyle(value);
  };

  return (
    <View testID="host-capacity-panel" style={{ width: "100%", minWidth: 0, minHeight: 0, flexShrink: 1, backgroundColor: colors.surface0, overflow: "hidden" }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: variant === "mobile" ? 12 : 20, paddingTop: variant === "mobile" ? 8 : 16, paddingBottom: 6, gap: 8 }}>
        <Text testID="host-capacity-title" style={{ fontSize: 15, lineHeight: 20, fontWeight: "600", color: colors.foreground }}>主机</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: variant === "mobile" ? 0 : 2, flexShrink: 0 }}>
          <IconAction testID={`${prefix}-refresh`} icon="RefreshCw" label="立即刷新" onPress={refresh} theme={theme} variant={variant} disabled={resources.refreshing} />
          {view ? (
            <IconAction testID={`${prefix}-pause-toggle`} icon={paused ? "Play" : "Pause"} label={pauseLabel} onPress={togglePause} theme={theme} variant={variant} accent={paused} disabled={controlPending} />
          ) : null}
          <IconAction testID={`${prefix}-settings-toggle`} icon="Settings" label={settingsLabel} onPress={() => { setSettingsOpen((open) => !open); }} theme={theme} variant={variant} expanded={settingsOpen} />
        </View>
      </View>

      {settingsOpen ? (
        <View testID={`${prefix}-settings-row`} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, rowGap: 6, paddingHorizontal: variant === "mobile" ? 12 : 20, paddingBottom: 10 }}>
          <Text style={{ fontSize: 11, lineHeight: 16, color: colors.foregroundMuted }}>刷新间隔</Text>
          <PanelSegmented options={resources.intervalOptions} value={resources.intervalSec} onChange={(seconds) => { resources.setIntervalSec(seconds); }} theme={theme} testID={`${prefix}-interval-switch`} ariaLabel="刷新间隔" optionTestID={(seconds) => `${prefix}-interval-${seconds}`} optionLabel={(seconds) => `${seconds}s`} selectedLabel={intervalLabel} />
          <Text style={{ fontSize: 11, lineHeight: 16, color: colors.foregroundMuted, marginLeft: 2 }}>顶栏样式</Text>
          <PanelSegmented options={MOBILE_RESOURCE_BAR_STYLE_OPTIONS.map((option) => option.value)} value={styleVariant} onChange={setStyle} theme={theme} testID={`${prefix}-style-switch`} ariaLabel="顶栏样式" optionTestID={(value) => `${prefix}-style-${value}`} optionLabel={styleLabel} selectedLabel={(value) => `${styleLabel(value)}样式`} />
        </View>
      ) : null}

      {notice ? (
        <Text testID="host-capacity-reservation-notice" style={{ fontSize: 11, lineHeight: 16, color: colors.foregroundMuted, paddingHorizontal: variant === "mobile" ? 12 : 20, paddingBottom: 6 }}>{notice}</Text>
      ) : null}

      <NativeScrollView testID="host-capacity-scroll" style={{ flexGrow: 0, flexShrink: 1, minHeight: 0 }} contentContainerStyle={{ paddingHorizontal: variant === "mobile" ? 12 : 20, paddingBottom: variant === "mobile" ? 14 : 16 }}>
        {rows.length === 0 ? (
          <Text style={{ fontSize: 12, lineHeight: 18, color: colors.foregroundMuted, paddingVertical: 14 }}>暂无已配置主机</Text>
        ) : (
          <>
            {variant === "desktop" ? (
              <View testID="host-capacity-columns" style={{ height: 24, flexDirection: "row", alignItems: "center", gap: CAPACITY_DESKTOP_COLUMN_GAP, borderBottomWidth: 1, borderBottomColor: colors.border }}>
                <View style={{ width: CAPACITY_DESKTOP_NAME_WIDTH, flexShrink: 0 }} />
                <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }} />
                <Text testID="host-capacity-col-cpu" numberOfLines={1} style={{ width: CAPACITY_DESKTOP_CPU_WIDTH, fontSize: 11, lineHeight: 15, color: colors.foregroundMuted }}>剩余 CPU</Text>
                <Text testID="host-capacity-col-mem" numberOfLines={1} style={{ width: CAPACITY_DESKTOP_MEM_WIDTH, fontSize: 11, lineHeight: 15, color: colors.foregroundMuted }}>剩余内存</Text>
                <Text testID="host-capacity-col-sessions" style={{ width: CAPACITY_DESKTOP_SESSION_WIDTH, textAlign: "right", fontSize: 11, lineHeight: 15, color: colors.foregroundMuted }}>会话</Text>
              </View>
            ) : (
              <View testID="host-capacity-columns" style={{ height: 24, flexDirection: "row", alignItems: "center", gap: CAPACITY_MOBILE_COLUMN_GAP, borderBottomWidth: 1, borderBottomColor: colors.border }}>
                <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }} />
                <Text testID="host-capacity-col-cpu" numberOfLines={1} style={{ width: CAPACITY_MOBILE_CPU_WIDTH, fontSize: 11, lineHeight: 15, color: colors.foregroundMuted }}>剩余 CPU</Text>
                <Text testID="host-capacity-col-mem" numberOfLines={1} style={{ width: CAPACITY_MOBILE_MEM_WIDTH, fontSize: 11, lineHeight: 15, color: colors.foregroundMuted }}>剩余内存</Text>
                <Text testID="host-capacity-col-sessions" style={{ width: CAPACITY_MOBILE_SESSION_WIDTH, textAlign: "right", fontSize: 11, lineHeight: 15, color: colors.foregroundMuted }}>会话</Text>
              </View>
            )}
            {rows.map((row, index) => (
              <View key={row.serverId}>
                <HostCapacityRow row={row} theme={theme} isDark={isDark} variant={variant} expanded={expandedRow === row.serverId} onToggle={() => { setExpandedRow((current) => current === row.serverId ? null : row.serverId); }} />
                {index < rows.length - 1 ? <View testID={`host-capacity-separator-${index}`} style={{ height: 1, backgroundColor: colors.border }} /> : null}
              </View>
            ))}
          </>
        )}
      </NativeScrollView>
    </View>
  );
}

/**
 * Desktop popover: a single quiet panel (540px max, host-controlled max height) with the shared
 * list. No cards, no grid, no bottom action bar.
 */
export function HostResourcesDetailPopover(props: PluginPopoverProps) {
  const { theme, layout } = props;
  // R253: the PC detail popover can mount independently; keep device preferences live here too.
  useResourceBarDevicePreferencesSync();
  const resources = useHostResources();
  const compact = Boolean(layout?.compact);
  const windowDimensions = useWindowDimensions();
  const viewportHeight = Number.isFinite(windowDimensions?.height) && windowDimensions.height > 0 ? windowDimensions.height : 850;
  const panelMaxHeight = Math.max(220, viewportHeight - 140);
  return (
    <View
      testID="host-resources-popover"
      style={{ width: "100%", maxWidth: PC_DETAIL_PANEL_MAX_WIDTH, alignSelf: "center", minHeight: 0, maxHeight: panelMaxHeight, flexDirection: "column", backgroundColor: theme.colors.surface0, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 16, overflow: "hidden", paddingTop: compact ? 0 : 2 }}
    >
      <HostCapacityList resources={resources} theme={theme} variant="desktop" />
    </View>
  );
}

/* --------------------------------------------------------------------------------------------- */
/* Mobile collapsed strip + drawer sharing the same list panel                                  */
/* --------------------------------------------------------------------------------------------- */

function MobileMeterValues({ meter }: { meter: CollapsedMeterModel }) {
  return (
    <View testID={`host-resource-values-${meter.serverId}`} style={{ flexDirection: "column", alignItems: "flex-start", justifyContent: "center", flexShrink: 0 }}>
      <Text testID={`host-resource-value-cpu-${meter.serverId}`} style={{ minWidth: MOBILE_METER_VALUE_MIN_WIDTH, fontSize: MOBILE_METER_VALUES_FONT_SIZE, lineHeight: MOBILE_METER_VALUES_LINE_HEIGHT, fontWeight: "500", fontVariant: ["tabular-nums"], color: meter.cpuColor }}>{meter.cpuText}</Text>
      <Text testID={`host-resource-value-mem-${meter.serverId}`} style={{ minWidth: MOBILE_METER_VALUE_MIN_WIDTH, fontSize: MOBILE_METER_VALUES_FONT_SIZE, lineHeight: MOBILE_METER_VALUES_LINE_HEIGHT, fontWeight: "500", fontVariant: ["tabular-nums"], color: meter.memColor }}>{meter.memText}</Text>
    </View>
  );
}

function MobileDualColumnBars({ meter, theme }: { meter: CollapsedMeterModel; theme: any }) {
  const trackColor = mobileTrackColor(theme);
  const columns: readonly { kind: "cpu" | "mem"; percent: number | null; color: string }[] = [
    { kind: "cpu", percent: meter.cpuRemainingPercent, color: meter.cpuGraphicColor },
    { kind: "mem", percent: meter.memRemainingPercent, color: meter.memGraphicColor },
  ];
  return (
    <View testID={`host-resource-bars-${meter.serverId}`} style={{ flexDirection: "row", alignItems: "flex-end", gap: MOBILE_BAR_COLUMN_GAP, height: MOBILE_BAR_COLUMN_HEIGHT, flexShrink: 0 }}>
      {columns.map((column) => {
        const fillHeight = (column.percent === null ? "0%" : `${column.percent}%`) as `${number}%`;
        const showFill = column.percent !== null && column.percent > 0;
        return (
          <View key={column.kind} testID={`host-resource-meter-${column.kind}-track-${meter.serverId}`} style={{ width: MOBILE_BAR_COLUMN_WIDTH, height: MOBILE_BAR_COLUMN_HEIGHT, borderRadius: MOBILE_BAR_COLUMN_RADIUS, backgroundColor: trackColor, overflow: "hidden", position: "relative" }}>
            {showFill ? <View testID={`host-resource-meter-${column.kind}-fill-${meter.serverId}`} style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: fillHeight, borderRadius: MOBILE_BAR_COLUMN_RADIUS, backgroundColor: column.color }} /> : null}
          </View>
        );
      })}
    </View>
  );
}

function MobileConcentricRings({ meter, theme }: { meter: CollapsedMeterModel; theme: any }) {
  const trackColor = mobileTrackColor(theme);
  const outerInset = (MOBILE_RING_OUTER_DIAMETER - MOBILE_RING_INNER_DIAMETER) / 2;
  return (
    <View testID={`host-resource-rings-${meter.serverId}`} style={{ position: "relative", width: MOBILE_RING_OUTER_DIAMETER, height: MOBILE_RING_OUTER_DIAMETER, flexShrink: 0 }}>
      <MobileRingArc sid={meter.serverId} kind="cpu" diameter={MOBILE_RING_OUTER_DIAMETER} stroke={MOBILE_RING_STROKE_WIDTH} percent={meter.cpuRemainingPercent} color={meter.cpuGraphicColor} trackColor={trackColor} />
      <View style={{ position: "absolute", left: outerInset, top: outerInset, width: MOBILE_RING_INNER_DIAMETER, height: MOBILE_RING_INNER_DIAMETER }}>
        <MobileRingArc sid={meter.serverId} kind="mem" diameter={MOBILE_RING_INNER_DIAMETER} stroke={MOBILE_RING_STROKE_WIDTH} percent={meter.memRemainingPercent} color={meter.memGraphicColor} trackColor={trackColor} />
      </View>
    </View>
  );
}

function MobileMeterItem({ meter, theme, styleVariant }: { meter: CollapsedMeterModel; theme: any; styleVariant: MobileResourceBarStyle }) {
  return (
    <View testID={`host-resource-chip-${meter.serverId}`} style={{ flexGrow: 0, flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: "flex-start", gap: 5 }}>
      <HostVerdictGlyph testID={`host-resource-chip-dot-${meter.serverId}`} shape={meter.dotShape} color={meter.dotColor} size={6} />
      <Text testID={`host-resource-chip-name-${meter.serverId}`} numberOfLines={1} style={{ flexShrink: 0, fontSize: MOBILE_METER_ALIAS_FONT_SIZE, lineHeight: 18, fontWeight: "400", color: meter.muted ? capacityPalette(themeIsDark(theme), theme.colors).foregroundMuted : theme.colors.foreground }}>{meter.shortName}</Text>
      {meter.row.verdict.code === "offline" ? null : styleVariant === "rings" ? <MobileConcentricRings meter={meter} theme={theme} /> : <MobileDualColumnBars meter={meter} theme={theme} />}
      <MobileMeterValues meter={meter} />
    </View>
  );
}

function MobileHostResourceDrawer({ resources, theme, onClose }: { resources: HostResourcesHook; theme: any; onClose: () => void }) {
  const colors = theme.colors;
  return (
    <Modal visible transparent animationType="none" onRequestClose={onClose}>
      <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: "rgba(15, 23, 42, 0.42)", justifyContent: "flex-end" }}>
        <Pressable testID="host-resource-backdrop" accessibilityRole="button" accessibilityLabel="关闭资源面板" onPress={onClose} style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0 }} />
        <View testID="host-resource-drawer" style={{ width: "100%", maxHeight: "88%", zIndex: 1, backgroundColor: colors.surface0, borderTopLeftRadius: 20, borderTopRightRadius: 20, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 6, paddingBottom: 14, overflow: "hidden" }}>
          <View testID="host-resource-grabber" style={{ alignSelf: "center", width: 36, height: 4, borderRadius: 999, backgroundColor: colors.border, marginBottom: 2 }} />
          <HostCapacityList resources={resources} theme={theme} variant="mobile" />
        </View>
      </View>
    </Modal>
  );
}

function MobileHostResourceBarConnected({ theme }: { theme: any }) {
  const resources = useHostResources();
  const styleVariant = useMobileResourceBarStyle();
  const [drawerOpen, setDrawerOpen] = useState(false);
  useEffect(() => {
    void resources.refreshOrchestratorView();
  }, [resources.refreshCompletedSeq]);
  useEffect(() => {
    if (resources.hosts.length === 0 && (resources.orchestratorView?.hosts.length ?? 0) === 0) setDrawerOpen(false);
  }, [resources.hosts.length, resources.orchestratorView]);
  const shortNames = useMemo(() => shortHostNames(resources.hosts.map((host) => host.label)), [resources.hosts]);
  const rows = useMemo(() => buildCapacityRows(capacityInputsFor(resources)), [resources.hosts, resources.orchestratorView]);
  if (rows.length === 0) return null;
  const colors = theme.colors;
  const meters = rows.map((row, index) => collapsedMeterFromRow(row, shortNames[index] ?? row.label.slice(0, 1), theme));
  const visibleMeters = meters.slice(0, 4);
  const hiddenCount = Math.max(0, meters.length - visibleMeters.length);
  const hostSummarySemantics = rows.map((row) => row.accessibilityLabel).join("；");
  const summaryLabel = `主机资源用量，${resources.onlineCount} 台在线，共 ${rows.length} 台主机，点击查看详情${hostSummarySemantics ? `；${hostSummarySemantics}` : ""}`;
  return (
    <View testID="host-resource-bar" style={{ backgroundColor: colors.surface2, borderBottomWidth: 1, borderBottomColor: colors.border, paddingHorizontal: MOBILE_RESOURCE_BAR_PADDING_HORIZONTAL }}>
      <Pressable testID="host-resource-summary" accessibilityRole="button" accessibilityLabel={summaryLabel} {...webTitle(summaryLabel)} hitSlop={{ top: 4, bottom: 4, left: 0, right: 0 }} onPress={() => { setDrawerOpen(true); }} style={{ minHeight: MOBILE_RESOURCE_BAR_HEIGHT, paddingHorizontal: MOBILE_RESOURCE_BAR_PADDING_HORIZONTAL, paddingVertical: 4, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <View testID="host-resource-summary-row" style={{ width: "100%", minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 2 }}>
          {visibleMeters.map((meter) => <MobileMeterItem key={meter.serverId} meter={meter} theme={theme} styleVariant={styleVariant} />)}
          {hiddenCount > 0 ? (
            <View testID="host-resource-overflow-badge" style={{ height: 18, paddingHorizontal: 5, borderWidth: 1, borderColor: colors.border, borderRadius: 999, backgroundColor: colors.surface1, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
              <Text style={{ fontSize: 10, lineHeight: 14, fontWeight: "600", color: colors.foregroundMuted }}>{`+${hiddenCount}`}</Text>
            </View>
          ) : null}
        </View>
      </Pressable>
      {drawerOpen ? <MobileHostResourceDrawer resources={resources} theme={theme} onClose={() => { setDrawerOpen(false); }} /> : null}
    </View>
  );
}

export function MobileHostResourceBarSlot({ theme, layout }: SidebarTopSlotProps) {
  // R253: mount device-settings hydration at the mobile top strip entry before visibility gating.
  useResourceBarDevicePreferencesSync();
  const dimensions = useWindowDimensions();
  const viewportWidth = typeof dimensions?.width === "number" ? dimensions.width : null;
  const visible = shouldRenderMobileHostResourceBar({ platformOS: Platform.OS, layoutPlatform: layout?.platform ?? null, compact: layout?.compact ?? false, viewportWidth });
  if (!visible) return null;
  return <MobileHostResourceBarConnected theme={theme} />;
}

export { buildCapacityRowModel };
