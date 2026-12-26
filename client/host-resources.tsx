import { useCallback, useEffect, useMemo, useState } from "react";
import { Modal, Platform, Pressable, ScrollView as NativeScrollView, Text, View, useWindowDimensions } from "react-native";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import type { HostResourceCapacityState, HostResourcesSnapshot } from "../shared/host-resources.ts";
import type { SidebarTopSlotProps } from "../shared/sidebar-top-slot.ts";
import type { HostStatusTone, OrchestratorDoorbellView, OrchestratorHostView } from "../shared/scheduler.ts";
import type { HostResourcesHostStatus, HostResourcesView } from "./host-resources-store.ts";
import { useHostResources } from "./use-host-resources.ts";
import {
  clampPercentValue,
  formatCoresTotal,
  formatCpuUsedTotal,
  formatMemUsedTotal,
  formatMetricPercent,
  formatUsedG,
  metricSeverity,
  planHostSummaryLayout,
  readyCpuPercent,
  readyMemPercent,
  resolveUsageIntensityColor,
  isDarkColor,
  shortHostNames,
  type HostSummaryChipModel,
} from "./host-resources-format.ts";
import {
  MOBILE_RESOURCE_BAR_STYLE_OPTIONS,
  setResourceBarStyle,
  setMobileResourceBarStyle,
  useResourceBarStyle,
  useMobileResourceBarStyle,
  type MobileResourceBarStyle,
} from "./mobile-resource-bar-style.ts";

/**
 * R148 — integrated PC sidebar resource bar (React Native cross-platform primitives only).
 *
 * Style A, fully blended with the official quota bar / sidebar:
 *  - Same background, frameless: the root bar, the whole-row summary hot zone and the expanded
 *    four-host area are all `transparent` with zero borders / zero capsule background.
 *  - Collapsed (first-run default, remembered per user): one compact single visual row (<=36px at
 *    every PC sidebar width 240..360px) listing all four hosts as ultra-short chips
 *    `●公 44/68 ●家 18/51 ●本 26/48 ●笼 14/51`. No 多机资源 / 主机资源 heading, no 在线 badge, no
 *    chevron / arrow glyph, no 详情 button row — full Chinese semantics remain in accessibilityLabel.
 *  - CPU/memory percentages are honest: an unready sample renders `—` (never a fabricated 0%); a
 *    genuine ready 0% still renders `0`. Normal values use theme.colors.foreground, >=65% warm
 *    amber (statusWarning), >=85% soft red (statusDanger); unavailable values are muted.
 *  - Clicking the whole summary row toggles expand/collapse. Expanded rows (<=30px each, strictly
 *    single-line at 240..360px) show the complete host name and CPU/memory percentages; wide bars
 *    additionally show exact used/total cores and GB. Clicking anywhere in the expanded area opens
 *    the detail popover (interval 5/10/15/30s, manual refresh, exact metrics + capacity badges).
 *  - Mobile no longer mounts this sidebar item (index.client only registers addSidebarFooterItem on
 *    non-mobile); R149 renders the integrated mobile bar inside the host sidebar view. The shared
 *    executor pool and server getHostResources RPC remain registered on every platform.
 */

type FontScale = {
  sm: number;
  base: number;
  lg: number;
  xl: number;
};

function fontScale(theme: PluginTheme): FontScale {
  return {
    sm: theme.fontSize?.sm ?? 12,
    base: theme.fontSize?.base ?? 14,
    lg: theme.fontSize?.lg ?? 16,
    xl: theme.fontSize?.xl ?? 18,
  };
}

const NUMERIC = { fontVariant: ["tabular-nums"] as const };
/** Before the first onLayout callback desktop assumes the default 320px sidebar (measured 304px). */
const PC_DEFAULT_MEASURED_WIDTH = 304;
/**
 * R148: measured bar width at which expanded rows additionally show exact used/total cores + GB.
 * Verified in real Edge under 100%/100% extreme load with the longest host name `公司-pc-cage`,
 * `16.0/16核` and `64.0/64G`: the natural row needs 299px at the narrowest wide-row font, so 302px
 * keeps headroom while the default 320px sidebar (bar 304px) shows exact values and every narrower
 * width stays clean percentages only.
 */
const PC_WIDE_USED_VALUES_MIN_WIDTH = 302;
const GPU_SAMPLING_TEXT = "采样中…";

function clampPercent(value: number): number {
  return clampPercentValue(value) ?? 0;
}

/** R164: a theme is dark when any of its surface tokens is a dark color. */
function isDarkTheme(theme: PluginTheme): boolean {
  const colors = (theme as { colors?: Record<string, unknown> } | null | undefined)?.colors ?? {};
  return isDarkColor(colors.surface0) || isDarkColor(colors.surface1) || isDarkColor(colors.surface2);
}

/** Single gradient entry point for every progress/percent/bar/ring/alias in this module. */
function usageColor(theme: PluginTheme, percent: number | null | undefined, role: "graphic" | "number" | "alias"): string {
  return resolveUsageIntensityColor(percent, {
    isDark: isDarkTheme(theme),
    role,
    colors: theme.colors as unknown as { foreground?: string; foregroundMuted: string; [key: string]: unknown },
  });
}

/** R148 Style A value color: normal follows theme foreground; >=65 warm amber; >=85 soft red. */
function metricTextColor(theme: PluginTheme, percent: number | null): string {
  const severity = metricSeverity(percent);
  if (severity === "danger") return theme.colors.statusDanger;
  if (severity === "warning") return theme.colors.statusWarning;
  if (severity === "normal") return theme.colors.foreground;
  return theme.colors.foregroundMuted;
}

function hostDotColor(theme: PluginTheme, cpuPercent: number | null, memPercent: number | null): string {
  const values = [cpuPercent, memPercent].filter((value): value is number => value !== null);
  if (values.length === 0) return theme.colors.foregroundMuted;
  return metricTextColor(theme, Math.max(...values));
}

function isCpuAvailable(snapshot: HostResourcesSnapshot): boolean {
  // R148-r3 W-01: the known CPU percentage is authoritative whenever cpuReady is true and the
  // percentage is a real number. A missing cpuUsedCores only removes the exact used-core text;
  // it must never turn a known percentage into 采样中… / a 0% muted fill bar.
  return readyCpuPercent(snapshot) !== null;
}

/** W-01: cpuReady:true may still carry cpuUsedCores:null — only a finite non-negative number is usable exact data. */
function hasCpuUsedCores(snapshot: Pick<HostResourcesSnapshot, "cpuUsedCores"> | null | undefined): boolean {
  const used = snapshot?.cpuUsedCores;
  return typeof used === "number" && Number.isFinite(used) && used >= 0;
}

interface BadgeInfo {
  label: string;
  color: string;
}

function notReadyLabel(status: HostResourcesHostStatus): string {
  switch (status) {
    case "offline":
      return "离线";
    case "unavailable":
      return "未就绪";
    case "timeout":
    case "error":
      return "暂不可用";
    default:
      return "采样中";
  }
}

function capacityBadge(theme: PluginTheme, state: HostResourceCapacityState): BadgeInfo {
  switch (state) {
    case "open":
      return { label: "可承接", color: theme.colors.statusSuccess };
    case "cruise":
      return { label: "巡航中", color: theme.colors.statusWarning };
    case "full":
      return { label: "饱和", color: theme.colors.statusDanger };
    case "paused":
      return { label: "暂不接单", color: theme.colors.statusWarning };
    case "controller":
      return { label: "本机", color: theme.colors.accent };
    default:
      return { label: "未知", color: theme.colors.foregroundMuted };
  }
}

function notReadyInfo(theme: PluginTheme, status: HostResourcesHostStatus): BadgeInfo {
  const label = notReadyLabel(status);
  const color = status === "timeout" || status === "error" ? theme.colors.statusWarning : theme.colors.foregroundMuted;
  return { label, color };
}

function viewBadge(theme: PluginTheme, view: HostResourcesView): BadgeInfo {
  if (view.status === "ready" && view.snapshot) return capacityBadge(theme, view.snapshot.capacityState);
  return notReadyInfo(theme, view.status);
}

/**
 * Full Chinese host semantics used by accessibilityLabel everywhere (summary row and expanded
 * rows): exact percentages + used/total values for ready samples, honest sampling words for an
 * unready CPU, and the status label for offline/unavailable hosts.
 */
function hostFullLabel(view: HostResourcesView): string {
  const snapshot = view.status === "ready" && view.snapshot ? view.snapshot : null;
  if (!snapshot) return `${view.label} ${notReadyLabel(view.status)}`;
  const cpuPercent = readyCpuPercent(snapshot);
  const memPercent = readyMemPercent(snapshot);
  const cpuPart = cpuPercent === null
    ? `CPU ${GPU_SAMPLING_TEXT}`
    : hasCpuUsedCores(snapshot)
      ? `CPU ${cpuPercent}%，${formatCpuUsedTotal(snapshot)}`
      : `CPU ${cpuPercent}%`;
  const memPart = memPercent === null
    ? `内存 ${GPU_SAMPLING_TEXT}`
    : `内存 ${memPercent}%，${formatMemUsedTotal(snapshot)}`;
  return `${view.label} ${cpuPart}，${memPart}`;
}

function detailCpuValue(snapshot: HostResourcesSnapshot): string {
  const cpuPercent = readyCpuPercent(snapshot);
  if (cpuPercent === null) return GPU_SAMPLING_TEXT;
  if (!hasCpuUsedCores(snapshot)) {
    // Known percentage, unknown used cores: show the known percent and an honest dash only in
    // the used-core slot (never 0.0/16核 and never collapse the whole metric to 采样中…).
    return `${cpuPercent}% · 已用 — / 共 ${formatCoresTotal(snapshot.cpuCores)} 核`;
  }
  return `${cpuPercent}% · 已用 ${(snapshot.cpuUsedCores as number).toFixed(1)} 核 / 共 ${formatCoresTotal(snapshot.cpuCores)} 核`;
}

function detailMemValue(snapshot: HostResourcesSnapshot): string {
  return `${clampPercent(snapshot.memPercent)}% · 已用 ${formatUsedG(snapshot.usedMemMB)} GB / 共 ${(Math.max(0, snapshot.totalMemMB) / 1024).toFixed(1)} GB`;
}

function SummaryHostChip({
  view,
  theme,
  shortName,
  fontSize,
  dotSize,
}: {
  view: HostResourcesView;
  theme: PluginTheme;
  shortName: string;
  fontSize: number;
  dotSize: number;
}) {
  const ready = view.status === "ready" && Boolean(view.snapshot);
  const snapshot = ready ? (view.snapshot as HostResourcesSnapshot) : null;
  const cpuPercent = snapshot ? readyCpuPercent(snapshot) : null;
  const memPercent = snapshot ? readyMemPercent(snapshot) : null;
  return (
    <View
      testID={`host-resources-summary-host-${view.serverId}`}
      style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}
    >
      <View
        testID={`host-resources-summary-dot-${view.serverId}`}
        style={{
          width: dotSize,
          height: dotSize,
          borderRadius: dotSize / 2,
          flexShrink: 0,
          marginRight: dotSize <= 4 ? 1.5 : 2,
          backgroundColor: snapshot ? hostDotColor(theme, cpuPercent, memPercent) : theme.colors.foregroundMuted,
        }}
      />
      <Text
        testID={`host-resources-summary-name-${view.serverId}`}
        style={[{ flexShrink: 0, fontSize, fontWeight: "500", color: ready ? theme.colors.foreground : theme.colors.foregroundMuted }, NUMERIC]}
      >
        {`${shortName} `}
      </Text>
      <Text
        testID={`host-resources-summary-cpu-${view.serverId}`}
        style={[{ flexShrink: 0, fontSize, fontWeight: "500", color: snapshot ? metricTextColor(theme, cpuPercent) : theme.colors.foregroundMuted }, NUMERIC]}
      >
        {formatMetricPercent(cpuPercent)}
      </Text>
      <Text
        testID={`host-resources-summary-slash-${view.serverId}`}
        style={{ flexShrink: 0, fontSize, color: theme.colors.foregroundMuted }}
      >
        /
      </Text>
      <Text
        testID={`host-resources-summary-mem-${view.serverId}`}
        style={[{ flexShrink: 0, fontSize, fontWeight: "500", color: snapshot ? metricTextColor(theme, memPercent) : theme.colors.foregroundMuted }, NUMERIC]}
      >
        {formatMetricPercent(memPercent)}
      </Text>
    </View>
  );
}

function ExpandedHostRow({
  view,
  theme,
  fontSize,
  showExactValues,
}: {
  view: HostResourcesView;
  theme: PluginTheme;
  fontSize: number;
  showExactValues: boolean;
}) {
  const ready = view.status === "ready" && Boolean(view.snapshot);
  const snapshot = ready ? (view.snapshot as HostResourcesSnapshot) : null;
  const cpuPercent = snapshot ? readyCpuPercent(snapshot) : null;
  const memPercent = snapshot ? readyMemPercent(snapshot) : null;
  const showCpuExact = hasCpuUsedCores(snapshot);
  const muted = theme.colors.foregroundMuted;
  const gap = (
    <Text style={[{ flexShrink: 0, fontSize, color: muted }, NUMERIC]}>{" "}</Text>
  );
  return (
    <View
      testID={`host-resources-row-${view.serverId}`}
      accessibilityLabel={hostFullLabel(view)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        width: "100%",
        minHeight: 24,
        paddingVertical: 3,
        paddingHorizontal: 0,
        borderWidth: 0,
        minWidth: 0,
        overflow: "hidden",
        backgroundColor: "transparent",
      }}
    >
      <View
        testID={`host-resources-row-dot-${view.serverId}`}
        style={{
          width: 5,
          height: 5,
          borderRadius: 2.5,
          flexShrink: 0,
          marginRight: 4,
          backgroundColor: snapshot ? hostDotColor(theme, cpuPercent, memPercent) : muted,
        }}
      />
      <Text
        testID={`host-resources-row-name-${view.serverId}`}
        numberOfLines={1}
        ellipsizeMode="tail"
        style={[{ flexShrink: 1, minWidth: 0, fontSize, fontWeight: "500", color: ready ? theme.colors.foreground : muted }, NUMERIC]}
      >
        {view.label}
      </Text>
      {gap}
      <Text
        testID={`host-resources-row-cpu-${view.serverId}`}
        style={[{ flexShrink: 0, fontSize, fontWeight: "500", color: snapshot ? metricTextColor(theme, cpuPercent) : muted }, NUMERIC]}
      >
        {`CPU ${cpuPercent === null ? "—" : `${cpuPercent}%`}`}
      </Text>
      {showExactValues && snapshot && cpuPercent !== null && showCpuExact ? (
        <>
          {gap}
          <Text
            testID={`host-resources-row-cpu-exact-${view.serverId}`}
            style={[{ flexShrink: 0, fontSize, color: muted }, NUMERIC]}
          >
            {formatCpuUsedTotal(snapshot)}
          </Text>
        </>
      ) : null}
      {gap}
      <Text
        testID={`host-resources-row-mem-${view.serverId}`}
        style={[{ flexShrink: 0, fontSize, fontWeight: "500", color: snapshot ? metricTextColor(theme, memPercent) : muted }, NUMERIC]}
      >
        {`内存 ${memPercent === null ? "—" : `${memPercent}%`}`}
      </Text>
      {showExactValues && snapshot && memPercent !== null ? (
        <>
          {gap}
          <Text
            testID={`host-resources-row-mem-exact-${view.serverId}`}
            style={[{ flexShrink: 0, fontSize, color: muted }, NUMERIC]}
          >
            {formatMemUsedTotal(snapshot)}
          </Text>
        </>
      ) : null}
    </View>
  );
}

/* ------------------------------------------------------------------------------------------- */
/* R168 — PC sidebar 24px dual-style resource footer + desktop 2×2 scheduler popover.           */
/* Both surfaces consume the same device ResourceBarStyle store and usage gradient as mobile.   */
/* ------------------------------------------------------------------------------------------- */

export const PC_RESOURCE_BAR_HEIGHT = 24;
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
export const PC_DETAIL_TWO_COLUMN_MIN_VIEWPORT = 420;

function pcUsageColor(theme: any, percent: number | null, role: "graphic" | "number" | "alias"): string {
  return resolveUsageIntensityColor(percent, {
    isDark: mobileIsDark(theme),
    role,
    colors: theme.colors,
  });
}

function pcMeterModel(view: HostResourcesView, shortName: string): MobileMeterModel {
  return mobileMeterModel(view, shortName);
}

function PcMeterValues({ meter, theme }: { meter: MobileMeterModel; theme: any }) {
  const valueStyle = {
    minWidth: PC_METER_VALUES_MIN_WIDTH,
    fontSize: PC_METER_VALUES_FONT_SIZE,
    lineHeight: PC_METER_VALUES_LINE_HEIGHT,
    fontWeight: "500" as const,
    fontVariant: ["tabular-nums"] as const,
  };
  return (
    <View
      testID={`host-resources-pc-values-${meter.serverId}`}
      style={{ flexDirection: "column", alignItems: "flex-start", justifyContent: "center", flexShrink: 0 }}
    >
      <Text
        testID={`host-resources-pc-value-cpu-${meter.serverId}`}
        style={[valueStyle, { color: pcUsageColor(theme, meter.cpuPercent, "number") }]}
      >
        {meter.cpuText}
      </Text>
      <Text
        testID={`host-resources-pc-value-mem-${meter.serverId}`}
        style={[valueStyle, { color: pcUsageColor(theme, meter.memPercent, "number") }]}
      >
        {meter.memText}
      </Text>
    </View>
  );
}

function PcDualColumnBars({ meter, theme }: { meter: MobileMeterModel; theme: any }) {
  const trackColor = mobileTrackColor(theme);
  const columns: readonly { kind: "cpu" | "mem"; percent: number | null }[] = [
    { kind: "cpu", percent: meter.cpuPercent },
    { kind: "mem", percent: meter.memPercent },
  ];
  return (
    <View
      testID={`host-resources-pc-bars-${meter.serverId}`}
      style={{
        flexDirection: "row",
        alignItems: "flex-end",
        gap: PC_BAR_COLUMN_GAP,
        height: PC_BAR_COLUMN_HEIGHT,
        flexShrink: 0,
      }}
    >
      {columns.map((column) => {
        const fillHeight = (column.percent === null ? "0%" : `${column.percent}%`) as `${number}%`;
        const showFill = column.percent !== null && column.percent > 0;
        return (
          <View
            key={column.kind}
            testID={`host-resources-pc-meter-${column.kind}-track-${meter.serverId}`}
            style={{
              width: PC_BAR_COLUMN_WIDTH,
              height: PC_BAR_COLUMN_HEIGHT,
              borderRadius: PC_BAR_COLUMN_RADIUS,
              backgroundColor: trackColor,
              overflow: "hidden",
              position: "relative",
            }}
          >
            {showFill ? (
              <View
                testID={`host-resources-pc-meter-${column.kind}-fill-${meter.serverId}`}
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: 0,
                  height: fillHeight,
                  borderRadius: PC_BAR_COLUMN_RADIUS,
                  backgroundColor: pcUsageColor(theme, column.percent, "graphic"),
                }}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function PcConcentricRings({ meter, theme }: { meter: MobileMeterModel; theme: any }) {
  const trackColor = mobileTrackColor(theme);
  const inset = (PC_RING_OUTER_DIAMETER - PC_RING_INNER_DIAMETER) / 2;
  return (
    <View
      testID={`host-resources-pc-rings-${meter.serverId}`}
      style={{ position: "relative", width: PC_RING_OUTER_DIAMETER, height: PC_RING_OUTER_DIAMETER, flexShrink: 0 }}
    >
      <MobileRingArc
        sid={`pc-${meter.serverId}`}
        kind="cpu"
        diameter={PC_RING_OUTER_DIAMETER}
        stroke={PC_RING_STROKE_WIDTH}
        percent={meter.cpuPercent}
        color={pcUsageColor(theme, meter.cpuPercent, "graphic")}
        trackColor={trackColor}
      />
      <View style={{ position: "absolute", left: inset, top: inset, width: PC_RING_INNER_DIAMETER, height: PC_RING_INNER_DIAMETER }}>
        <MobileRingArc
          sid={`pc-${meter.serverId}`}
          kind="mem"
          diameter={PC_RING_INNER_DIAMETER}
          stroke={PC_RING_STROKE_WIDTH}
          percent={meter.memPercent}
          color={pcUsageColor(theme, meter.memPercent, "graphic")}
          trackColor={trackColor}
        />
      </View>
    </View>
  );
}

function PcMeterItem({
  meter,
  theme,
  styleVariant,
}: {
  meter: MobileMeterModel;
  theme: any;
  styleVariant: MobileResourceBarStyle;
}) {
  return (
    <View
      testID={`host-resources-pc-chip-${meter.serverId}`}
      style={{
        flexGrow: 1,
        flexShrink: 1,
        flexBasis: 0,
        minWidth: 0,
        height: PC_RESOURCE_BAR_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: styleVariant === "rings" ? 1.5 : 2.5,
      }}
    >
      <Text
        testID={`host-resources-pc-name-${meter.serverId}`}
        numberOfLines={1}
        style={{
          flexShrink: 0,
          fontSize: PC_METER_ALIAS_FONT_SIZE,
          lineHeight: PC_METER_ALIAS_LINE_HEIGHT,
          fontWeight: "400",
          color: pcUsageColor(theme, meter.peakPercent, "alias"),
        }}
      >
        {meter.shortName}
      </Text>
      {styleVariant === "rings"
        ? <PcConcentricRings meter={meter} theme={theme} />
        : <PcDualColumnBars meter={meter} theme={theme} />}
      <PcMeterValues meter={meter} theme={theme} />
    </View>
  );
}

/**
 * R168 PC sidebar footer. Fixed 24px single row (same visual rhythm as the two native quota rows
 * above it), no status dots, no expansion. A click anywhere opens the desktop scheduler popover.
 */
export function HostResourcesSidebarItem({ theme, openPopover }: PluginSidebarItemProps) {
  const resources = useHostResources();
  const styleVariant = useResourceBarStyle();
  const shortNames = useMemo(() => shortHostNames(resources.hosts.map((host) => host.label)), [resources.hosts]);
  const hosts = resources.hosts;
  const shown = hosts.slice(0, 4);
  const hiddenCount = Math.max(0, hosts.length - shown.length);
  const meters = shown.map((view, index) => pcMeterModel(view, shortNames[index] ?? view.label.slice(0, 1)));
  const intervalSec = resources.intervalSec;
  const onlineCount = resources.onlineCount;
  const hostSummarySemantics = hosts.map((view) => hostFullLabel(view)).join("；");
  const summaryLabel = `多机资源，${onlineCount} 台在线，共 ${hosts.length} 台主机，每${intervalSec}秒刷新，${styleVariant === "rings" ? "双同心圆环" : "双竖立柱"}样式，点击打开主机资源与调度面板${hostSummarySemantics ? `；${hostSummarySemantics}` : ""}`;
  return (
    <View
      testID="host-resources-bar"
      style={{
        width: "100%",
        alignSelf: "stretch",
        height: PC_RESOURCE_BAR_HEIGHT,
        minHeight: PC_RESOURCE_BAR_HEIGHT,
        maxHeight: PC_RESOURCE_BAR_HEIGHT,
        backgroundColor: "transparent",
        borderWidth: 0,
        paddingHorizontal: 0,
        paddingVertical: 0,
        overflow: "hidden",
      }}
    >
      <Pressable
        testID="host-resources-summary"
        accessibilityRole="button"
        accessibilityLabel={summaryLabel}
        onPress={() => { openPopover(HostResourcesDetailPopover); }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          width: "100%",
          height: PC_RESOURCE_BAR_HEIGHT,
          minHeight: PC_RESOURCE_BAR_HEIGHT,
          maxHeight: PC_RESOURCE_BAR_HEIGHT,
          paddingHorizontal: 0,
          paddingVertical: 0,
          margin: 0,
          gap: 2.5,
          backgroundColor: "transparent",
        }}
      >
        {hosts.length === 0 ? (
          <Text style={{ fontSize: PC_METER_ALIAS_FONT_SIZE, lineHeight: PC_METER_ALIAS_LINE_HEIGHT, color: theme.colors.foregroundMuted }}>—</Text>
        ) : meters.map((meter) => (
          <PcMeterItem key={meter.serverId} meter={meter} theme={theme} styleVariant={styleVariant} />
        ))}
        {hiddenCount > 0 ? (
          <Text
            testID="host-resources-pc-summary-overflow"
            numberOfLines={1}
            style={[{ flexShrink: 0, fontSize: 10, lineHeight: 16, fontWeight: "600", color: theme.colors.accent }, NUMERIC]}
          >
            {`+${hiddenCount}`}
          </Text>
        ) : null}
      </Pressable>
    </View>
  );
}

function statusToneColor(theme: PluginTheme, tone: HostStatusTone): string {
  switch (tone) {
    case "ok":
      return theme.colors.statusSuccess;
    case "cool":
      return theme.colors.accent;
    case "busy":
      return theme.colors.statusWarning;
    case "warn":
      return theme.colors.statusDanger;
    case "offline":
      return theme.colors.foregroundMuted;
    case "controller":
      return theme.colors.accent;
    default:
      return theme.colors.foregroundMuted;
  }
}

function OrchestratorWaitingBlock({ resources, doorbells, theme, fonts }: { resources: ReturnType<typeof useHostResources>; doorbells: readonly OrchestratorDoorbellView[]; theme: PluginTheme; fonts: FontScale }) {
  if (doorbells.length === 0) return null;
  const pending = resources.orchestratorControlPending;
  return (
    <View
      testID="host-resources-waiting"
      style={{
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        paddingHorizontal: 10,
        paddingVertical: 7,
      }}
    >
      <Text style={{ fontSize: fonts.sm, fontWeight: "700", color: theme.colors.foregroundMuted, marginBottom: 3 }}>等待空位</Text>
      {doorbells.map((bell) => (
        <View
          key={`${bell.controllerAgentId}:${bell.waitKey}`}
          testID={`host-resources-doorbell-${bell.waitKey}`}
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 2 }}
        >
          <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, marginRight: 8 }}>
            <Text numberOfLines={1} style={{ fontSize: fonts.sm, fontWeight: "600", color: theme.colors.foreground }}>{bell.label || bell.waitKey}</Text>
            <Text numberOfLines={1} style={{ fontSize: fonts.sm - 0.5, color: theme.colors.foregroundMuted }}>{bell.filterSummary}{bell.controllerTitle ? ` · ${bell.controllerTitle}` : ""}</Text>
          </View>
          <Pressable
            testID={`host-resources-doorbell-cancel-${bell.waitKey}`}
            accessibilityRole="button"
            accessibilityLabel={`取消等待 ${bell.label || bell.waitKey}`}
            disabled={pending}
            onPress={() => { void resources.cancelDoorbell(bell.controllerAgentId, bell.waitKey); }}
            style={{
              flexShrink: 0,
              minHeight: 26,
              paddingHorizontal: 9,
              paddingVertical: 3,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: theme.colors.border,
              alignItems: "center",
              justifyContent: "center",
              opacity: pending ? 0.6 : 1,
            }}
          >
            <Text style={{ fontSize: fonts.sm - 0.5, fontWeight: "600", color: theme.colors.foreground }}>取消</Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
}

interface PcHostCardModel extends MobileDrawerCardModel {
  readonly cpuPercentText: string;
  readonly memPercentText: string;
  readonly runningText: string;
  readonly remainingText: string;
}

function pcRemainingText(host: OrchestratorHostView | undefined, snapshot: HostResourcesSnapshot | null): string {
  let cores: number | null = null;
  let memGB: number | null = null;
  const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  // R168 r2: physical remaining resources are bounded by the authoritative totals. The wire view
  // carries available memory in MB alongside GiB used/total fields from different sampling paths;
  // prefer measured availability, but never display more than total-used (or total) when those
  // fields are jointly present and disagree. This also protects cards when a host is offline.
  const boundedFreeGB = (totalGB: number | null, usedGB: number | null, availGB: number | null): number | null => {
    const total = finite(totalGB) && totalGB >= 0 ? totalGB : null;
    const used = finite(usedGB) && usedGB >= 0 ? usedGB : null;
    const avail = finite(availGB) && availGB >= 0 ? availGB : null;
    let free: number | null = avail;
    if (total !== null) {
      const totalBound = avail === null ? (used === null ? total : Math.max(0, total - used)) : Math.min(avail, total);
      free = used === null ? totalBound : Math.min(totalBound, Math.max(0, total - used));
    } else if (free === null && used !== null) {
      free = null;
    }
    return free !== null && finite(free) ? Math.max(0, free) : null;
  };
  if (host) {
    if (host.online && finite(host.cpuCores) && host.cpuCores >= 0 && finite(host.cpuUsedCores) && host.cpuUsedCores >= 0) {
      cores = Math.min(host.cpuCores, Math.max(0, host.cpuCores - host.cpuUsedCores));
    }
    const availGB = finite(host.availMemMB) && host.availMemMB >= 0 ? host.availMemMB / 1024 : null;
    const usedGB = finite(host.memUsedGB) && host.memUsedGB >= 0 ? host.memUsedGB : null;
    const totalGB = finite(host.memTotalGB) && host.memTotalGB >= 0 ? host.memTotalGB : null;
    if (host.online || availGB !== null) memGB = boundedFreeGB(totalGB, usedGB, availGB);
  } else if (snapshot) {
    if (finite(snapshot.cpuCores) && snapshot.cpuCores >= 0 && finite(snapshot.cpuUsedCores) && snapshot.cpuUsedCores >= 0) {
      cores = Math.min(snapshot.cpuCores, Math.max(0, snapshot.cpuCores - snapshot.cpuUsedCores));
    }
    const totalGB = finite(snapshot.totalMemMB) && snapshot.totalMemMB >= 0 ? snapshot.totalMemMB / 1024 : null;
    const usedGB = finite(snapshot.usedMemMB) && snapshot.usedMemMB >= 0 ? snapshot.usedMemMB / 1024 : null;
    const availGB = finite(snapshot.availMemMB) && snapshot.availMemMB >= 0 ? snapshot.availMemMB / 1024 : null;
    memGB = boundedFreeGB(totalGB, usedGB, availGB);
  }
  const coreText = cores !== null ? `${cores.toFixed(1)} 核` : null;
  const memText = memGB !== null ? `${memGB.toFixed(1)} GB` : null;
  if (host?.isController) return memText !== null ? `剩余 ${memText}` : coreText !== null ? `净余 ${coreText}` : "剩余 —";
  if (coreText !== null && memText !== null) return `净余 ${coreText} / ${memText}`;
  if (coreText !== null) return `净余 ${coreText}`;
  if (memText !== null) return `净余 ${memText}`;
  return "净余 —";
}

function pcCardModel(view: HostResourcesView, schedulerHost: OrchestratorHostView | undefined, theme: PluginTheme): PcHostCardModel {
  const snapshot = view.status === "ready" && view.snapshot ? view.snapshot : null;
  const base = schedulerHost ? mobileCardFromSchedulerHost(schedulerHost, theme) : mobileCardFromResourceView(view, undefined, theme);
  let runningText: string;
  if (schedulerHost) {
    if (schedulerHost.isController) runningText = "统筹主控";
    else if (typeof schedulerHost.runningCount === "number" && Number.isFinite(schedulerHost.runningCount) && schedulerHost.runningCount >= 0) runningText = `运行中 ${schedulerHost.runningCount} 会话`;
    else runningText = "运行中 —";
  } else {
    runningText = snapshot ? "会话数未提供" : notReadyLabel(view.status);
  }
  return {
    ...base,
    cpuPercentText: base.cpuPercent === null ? "—" : `${base.cpuPercent}%`,
    memPercentText: base.memPercent === null ? "—" : `${base.memPercent}%`,
    runningText,
    remainingText: pcRemainingText(schedulerHost, snapshot),
  };
}

function pcCardFromSchedulerOnly(host: OrchestratorHostView, theme: PluginTheme): PcHostCardModel {
  const base = mobileCardFromSchedulerHost(host, theme);
  return {
    ...base,
    cpuPercentText: base.cpuPercent === null ? "—" : `${base.cpuPercent}%`,
    memPercentText: base.memPercent === null ? "—" : `${base.memPercent}%`,
    runningText: host.isController ? "统筹主控" : typeof host.runningCount === "number" && Number.isFinite(host.runningCount) ? `运行中 ${host.runningCount} 会话` : "运行中 —",
    remainingText: pcRemainingText(host, null),
  };
}

function PcDetailMetricColumn({
  kind,
  serverId,
  percent,
  percentText,
  subText,
  theme,
}: {
  kind: "cpu" | "mem";
  serverId: string;
  percent: number | null;
  percentText: string;
  subText: string;
  theme: PluginTheme;
}) {
  const colors = theme.colors;
  const fillWidth = (percent === null ? "0%" : `${percent}%`) as `${number}%`;
  return (
    <View testID={`host-resources-pc-metric-${kind}-${serverId}`} style={{ flex: 1, minWidth: 0, gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 4 }}>
        <Text style={{ fontSize: 11, lineHeight: 15, color: colors.foregroundMuted }}>{kind === "cpu" ? "CPU" : "内存"}</Text>
        <Text
          testID={`host-resources-pc-percent-${kind}-${serverId}`}
          style={{ fontSize: 12.5, lineHeight: 17, fontWeight: "600", fontVariant: ["tabular-nums"], color: pcUsageColor(theme, percent, "number") }}
        >
          {percentText}
        </Text>
      </View>
      <View testID={`host-resources-pc-progress-${kind}-${serverId}`} style={{ height: 4, borderRadius: 999, backgroundColor: colors.surface2, overflow: "hidden" }}>
        <View
          testID={`host-resources-pc-progress-${kind}-fill-${serverId}`}
          style={{ width: fillWidth, height: 4, borderRadius: 999, backgroundColor: pcUsageColor(theme, percent, "graphic") }}
        />
      </View>
      <Text
        testID={`host-resources-pc-sub-${kind}-${serverId}`}
        numberOfLines={1}
        style={{ fontSize: 10.5, lineHeight: 15, color: colors.foregroundMuted, fontVariant: ["tabular-nums"] }}
      >
        {subText}
      </Text>
    </View>
  );
}

function PcSchedulerHostCard({ model, theme, widthStyle }: { model: PcHostCardModel; theme: PluginTheme; widthStyle: any }) {
  const colors = theme.colors;
  return (
    <View testID={`host-resources-pc-card-${model.serverId}`} style={[widthStyle, { minWidth: 0 }]}>
      <View
        testID={`host-resources-detail-host-${model.serverId}`}
        style={{
          width: "100%",
          backgroundColor: colors.surface1,
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 12,
          paddingHorizontal: 12,
          paddingVertical: 10,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
            <View
              testID={`host-resource-dot-${model.serverId}`}
              style={{ width: 7, height: 7, borderRadius: 999, backgroundColor: model.dotColor, flexShrink: 0 }}
            />
            <Text
              testID={`host-resource-detail-name-${model.serverId}`}
              numberOfLines={1}
              ellipsizeMode="tail"
              style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, fontSize: 13, lineHeight: 18, fontWeight: "600", color: colors.foreground }}
            >
              {model.label}
            </Text>
          </View>
          {model.badge ? (
            <View
              testID={`host-resource-status-badge-${model.serverId}`}
              style={{
                flexShrink: 0,
                maxWidth: "58%",
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 999,
                backgroundColor: model.badge.backgroundColor,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                testID={`host-resources-status-${model.serverId}`}
                numberOfLines={1}
                ellipsizeMode="tail"
                style={{ fontSize: 10.5, lineHeight: 15, fontWeight: "500", color: model.badge.color }}
              >
                {model.badge.text}
              </Text>
            </View>
          ) : null}
        </View>
        <View testID={`host-resource-cols-${model.serverId}`} style={{ flexDirection: "row", gap: 12 }}>
          <PcDetailMetricColumn kind="cpu" serverId={model.serverId} percent={model.cpuPercent} percentText={model.cpuPercentText} subText={model.cpuSubText} theme={theme} />
          <PcDetailMetricColumn kind="mem" serverId={model.serverId} percent={model.memPercent} percentText={model.memPercentText} subText={model.memSubText} theme={theme} />
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text
            testID={`host-resources-pc-running-${model.serverId}`}
            numberOfLines={1}
            style={{ flexShrink: 1, minWidth: 0, fontSize: 10.5, lineHeight: 15, color: colors.foregroundMuted }}
          >
            {model.runningText}
          </Text>
          <Text
            testID={`host-resources-pc-remaining-${model.serverId}`}
            numberOfLines={1}
            style={{ flexShrink: 0, fontSize: 10.5, lineHeight: 15, color: colors.foregroundMuted, fontVariant: ["tabular-nums"] }}
          >
            {model.remainingText}
          </Text>
        </View>
      </View>
    </View>
  );
}

/**
 * R168 desktop popover: 540px (shrinks with viewport), one-screen 2×2 host grid, style radio and
 * refresh controls in a single footer. Reads only the authoritative orchestrator view/snapshots.
 */
export function HostResourcesDetailPopover(props: PluginPopoverProps) {
  const { theme, layout } = props;
  const onClose = (props as unknown as { onClose?: () => void }).onClose;
  const closePopover = (props as unknown as { close?: () => void }).close;
  const resources = useHostResources();
  const fonts = useMemo(() => fontScale(theme), [theme]);
  const compact = Boolean(layout?.compact);
  const windowDimensions = useWindowDimensions();
  const viewportWidth = Number.isFinite(windowDimensions?.width) && windowDimensions.width > 0 ? windowDimensions.width : PC_DETAIL_PANEL_MAX_WIDTH;
  const twoColumns = viewportWidth >= PC_DETAIL_TWO_COLUMN_MIN_VIEWPORT;
  const styleVariant = useResourceBarStyle();
  const updatedText = resources.lastUpdatedAt !== null ? "刚刚更新" : "等待首次更新";
  const subtitle = `每 ${resources.intervalSec}s 自动刷新 · ${updatedText}`;
  const view = resources.orchestratorView;
  const paused = view?.doorbellPaused === true;
  const controlPending = resources.orchestratorControlPending;
  const pauseLabel = paused ? "恢复唤醒" : "暂停唤醒";
  useEffect(() => {
    void resources.refreshOrchestratorView();
  }, [resources.lastUpdatedAt]);

  const schedulerHosts = useMemo(() => {
    const map = new Map<string, OrchestratorHostView>();
    for (const host of view?.hosts ?? []) map.set(host.serverId, host);
    return map;
  }, [view]);
  const cards: PcHostCardModel[] = resources.hosts.length > 0
    ? resources.hosts.map((hostView) => pcCardModel(hostView, schedulerHosts.get(hostView.serverId), theme))
    : (view?.hosts ?? []).map((host) => pcCardFromSchedulerOnly(host, theme));
  const columnStyle = twoColumns ? { width: "48.8%" as const, flexGrow: 1 } : { width: "100%" as const };
  const footerTextColor = theme.colors.foregroundMuted;
  const refresh = () => { void resources.refreshNow(); void resources.refreshOrchestratorView(); };

  return (
    <View
      testID="host-resources-popover"
      style={{
        width: "100%",
        maxWidth: PC_DETAIL_PANEL_MAX_WIDTH,
        alignSelf: "center",
        minHeight: 0,
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 16,
        overflow: "hidden",
      }}
    >
      <View style={{ paddingHorizontal: compact ? 12 : 16, paddingTop: compact ? 10 : 14, paddingBottom: 10, gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
            <Text testID="host-resources-popover-title" style={{ fontSize: fonts.lg, lineHeight: 22, fontWeight: "700", color: theme.colors.foreground }}>主机资源与调度</Text>
            <Text testID="host-resources-popover-subtitle" numberOfLines={1} style={[{ fontSize: fonts.sm - 0.5, lineHeight: 16, color: theme.colors.foregroundMuted, marginTop: 2 }, NUMERIC]}>{subtitle}</Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
            <Pressable
              testID="host-resources-pause-toggle"
              accessibilityRole="button"
              accessibilityLabel={pauseLabel}
              disabled={!view || controlPending}
              accessibilityState={{ disabled: !view || controlPending }}
              onPress={() => { if (view && !controlPending) void resources.setSchedulerPaused(!paused); }}
              style={{
                height: 30,
                paddingHorizontal: 10,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: paused ? theme.colors.accent : theme.colors.border,
                backgroundColor: theme.colors.surface1,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                opacity: !view || controlPending ? 0.55 : 1,
              }}
            >
              <Icon name={paused ? "Play" : "Pause"} size={12} color={paused ? theme.colors.accent : theme.colors.foreground} />
              <Text style={{ fontSize: 11.5, lineHeight: 16, fontWeight: "600", color: paused ? theme.colors.accent : theme.colors.foreground }}>{pauseLabel}</Text>
            </Pressable>
            <Pressable
              testID="host-resources-close"
              accessibilityRole="button"
              accessibilityLabel="关闭主机资源与调度面板"
              onPress={() => {
                if (typeof onClose === "function") onClose();
                else if (typeof closePopover === "function") closePopover();
              }}
              style={{
                width: 30,
                height: 30,
                borderRadius: 15,
                backgroundColor: theme.colors.surface2,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>

        <View
          testID="host-resources-orchestrator-bar"
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            backgroundColor: theme.colors.surface1,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            paddingHorizontal: 10,
            paddingVertical: 8,
          }}
        >
          <Text
            testID="host-resources-orchestrator-summary"
            numberOfLines={1}
            style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, fontSize: fonts.sm, lineHeight: 17, fontWeight: "500", color: theme.colors.foreground }}
          >
            {view?.summaryLine ?? `调度视图暂不可用 · ${resources.onlineCount}/${resources.hosts.length} 台主机在线`}
          </Text>
          <View
            testID="host-resources-scheduler-badge"
            style={{
              flexShrink: 0,
              borderRadius: 999,
              paddingHorizontal: 8,
              paddingVertical: 2,
              backgroundColor: withSoftAlpha(paused ? theme.colors.statusWarning : theme.colors.accent, "22") ?? theme.colors.surface2,
            }}
          >
            <Text style={{ fontSize: 10.5, lineHeight: 15, fontWeight: "600", color: view ? (paused ? theme.colors.statusWarning : theme.colors.accent) : theme.colors.foregroundMuted }}>
              {view ? (paused ? "已暂停" : "调度运行中") : "调度视图不可用"}
            </Text>
          </View>
        </View>

        {view && view.doorbells.length > 0 ? (
          <OrchestratorWaitingBlock resources={resources} doorbells={view.doorbells} theme={theme} fonts={fonts} />
        ) : null}

        {cards.length === 0 ? (
          <Text style={{ fontSize: fonts.sm, color: theme.colors.foregroundMuted, paddingVertical: 10 }}>暂无已配置主机</Text>
        ) : (
          <View testID="host-resources-pc-grid" style={{ width: "100%", flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
            {cards.map((card) => (
              <PcSchedulerHostCard key={card.serverId} model={card} theme={theme} widthStyle={columnStyle} />
            ))}
          </View>
        )}
      </View>

      <View
        testID="host-resources-pc-controls"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
          paddingHorizontal: compact ? 10 : 16,
          paddingVertical: 10,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
          <Text style={{ fontSize: 11, lineHeight: 16, color: footerTextColor }}>样式</Text>
          <View
            testID="host-resources-style-switch"
            accessibilityRole="radiogroup"
            accessibilityLabel="资源条样式（PC 与移动端同步）"
            style={{ flexDirection: "row", alignItems: "center", padding: 2, borderRadius: 7, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }}
          >
            {([{ value: "bars", label: "竖柱" }, { value: "rings", label: "圆环" }] as const).map((option) => {
              const selected = styleVariant === option.value;
              return (
                <Pressable
                  key={option.value}
                  testID={`host-resources-style-${option.value}`}
                  accessibilityRole="radio"
                  accessibilityLabel={option.value === "bars" ? "竖柱" : "圆环"}
                  accessibilityState={{ checked: selected }}
                  aria-checked={selected}
                  onPress={() => { setResourceBarStyle(option.value); }}
                  style={{
                    height: 26,
                    minWidth: 36,
                    paddingHorizontal: 8,
                    borderRadius: 5,
                    borderWidth: 1,
                    borderColor: selected ? theme.colors.foregroundMuted : "transparent",
                    backgroundColor: selected ? theme.colors.surface2 : "transparent",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ fontSize: 11.5, lineHeight: 16, fontWeight: selected ? "600" : "400", color: selected ? theme.colors.foreground : footerTextColor }}>{option.label}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1, minWidth: 0 }}>
          <View
            testID="host-resources-interval-switch"
            style={{ flexDirection: "row", alignItems: "center", padding: 2, borderRadius: 7, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }}
          >
            {resources.intervalOptions.map((seconds) => {
              const active = resources.intervalSec === seconds;
              return (
                <Pressable
                  key={seconds}
                  testID={`host-resources-interval-${seconds}`}
                  accessibilityRole="button"
                  accessibilityLabel={`刷新间隔 ${seconds}s`}
                  accessibilityState={{ selected: active === true }}
                  aria-selected={active === true}
                  onPress={() => { resources.setIntervalSec(seconds); }}
                  style={{
                    height: 26,
                    minWidth: 28,
                    paddingHorizontal: 5,
                    borderRadius: 5,
                    borderWidth: 1,
                    borderColor: active ? theme.colors.foregroundMuted : "transparent",
                    backgroundColor: active ? theme.colors.surface2 : "transparent",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={[{ fontSize: 11, lineHeight: 15, fontWeight: active ? "600" : "400", color: active ? theme.colors.foreground : footerTextColor }, NUMERIC]}>{`${seconds}s`}</Text>
                </Pressable>
              );
            })}
          </View>
          <Pressable
            testID="host-resources-refresh"
            accessibilityRole="button"
            accessibilityLabel="手动刷新"
            onPress={refresh}
            style={{
              height: 30,
              paddingHorizontal: 9,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              alignItems: "center",
              justifyContent: "center",
              opacity: resources.refreshing ? 0.65 : 1,
            }}
          >
            <Text style={{ fontSize: 11, lineHeight: 16, fontWeight: "600", color: theme.colors.foreground }}>手动刷新</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

/* ------------------------------------------------------------------------------------------- */
/* R164 — CHO-owned mobile top resource slot + "主机资源与调度" drawer (c-25 / c-26)            */
/* ------------------------------------------------------------------------------------------- */

/** RWS v0.13.2 display boundary parity: native iOS/Android, compact layout or <=640px viewport. */
export const MOBILE_HOST_RESOURCE_BAR_MAX_WIDTH = 640;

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

const MOBILE_METER_ALIAS_FONT_SIZE = 14;
const MOBILE_METER_VALUES_FONT_SIZE = 11;
const MOBILE_METER_VALUES_LINE_HEIGHT = 12;
/** Fixed floor fits three tabular digits ("100") so mixed 100 / two-digit rows never drift. */
export const MOBILE_METER_VALUE_MIN_WIDTH = 22;
export const MOBILE_METER_TRACK_LIGHT = "#dedee3";
export const MOBILE_BAR_COLUMN_WIDTH = 5;
export const MOBILE_BAR_COLUMN_HEIGHT = 18;
export const MOBILE_BAR_COLUMN_RADIUS = 2.5;
export const MOBILE_BAR_COLUMN_GAP = 4;
export const MOBILE_RING_OUTER_DIAMETER = 24;
export const MOBILE_RING_INNER_DIAMETER = 16;
export const MOBILE_RING_STROKE_WIDTH = 3;

function withSoftAlpha(color: string, alphaHex: string): string | null {
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : null;
}

function mobileIsDark(theme: any): boolean {
  return isDarkColor(theme?.colors?.surface0) || isDarkColor(theme?.colors?.surface1) || isDarkColor(theme?.colors?.surface2);
}

function mobileUsageColor(theme: any, percent: number | null, role: "graphic" | "number" | "alias"): string {
  return resolveUsageIntensityColor(percent, {
    isDark: mobileIsDark(theme),
    role,
    colors: theme.colors,
  });
}

function mobileTrackColor(theme: any): string {
  if (!mobileIsDark(theme)) return MOBILE_METER_TRACK_LIGHT;
  const border = String(theme?.colors?.border ?? "");
  return withSoftAlpha(border, "80") ?? border;
}

function mobileToneBackground(theme: any, tone: HostStatusTone): string {
  if (tone === "offline" || tone === "controller") return theme.colors.surface2;
  return withSoftAlpha(statusToneColor(theme, tone), "26") ?? theme.colors.surface2;
}

interface MobileMeterModel {
  readonly serverId: string;
  readonly shortName: string;
  readonly cpuPercent: number | null;
  readonly memPercent: number | null;
  readonly cpuText: string;
  readonly memText: string;
  readonly peakPercent: number | null;
}

function mobileMeterModel(view: HostResourcesView, shortName: string): MobileMeterModel {
  const snapshot = view.status === "ready" && view.snapshot ? view.snapshot : null;
  const cpuPercent = snapshot ? readyCpuPercent(snapshot) : null;
  const memPercent = snapshot ? readyMemPercent(snapshot) : null;
  const available = [cpuPercent, memPercent].filter((value): value is number => value !== null);
  return {
    serverId: view.serverId,
    shortName,
    cpuPercent,
    memPercent,
    cpuText: formatMetricPercent(cpuPercent),
    memText: formatMetricPercent(memPercent),
    peakPercent: available.length > 0 ? Math.max(...available) : null,
  };
}

function MobileMeterValues({ meter, theme }: { meter: MobileMeterModel; theme: any }) {
  return (
    <View
      testID={`host-resource-values-${meter.serverId}`}
      style={{ flexDirection: "column", alignItems: "flex-start", justifyContent: "center", flexShrink: 0 }}
    >
      <Text
        testID={`host-resource-value-cpu-${meter.serverId}`}
        style={{
          minWidth: MOBILE_METER_VALUE_MIN_WIDTH,
          fontSize: MOBILE_METER_VALUES_FONT_SIZE,
          lineHeight: MOBILE_METER_VALUES_LINE_HEIGHT,
          fontWeight: "500",
          fontVariant: ["tabular-nums"],
          color: mobileUsageColor(theme, meter.cpuPercent, "number"),
        }}
      >
        {meter.cpuText}
      </Text>
      <Text
        testID={`host-resource-value-mem-${meter.serverId}`}
        style={{
          minWidth: MOBILE_METER_VALUE_MIN_WIDTH,
          fontSize: MOBILE_METER_VALUES_FONT_SIZE,
          lineHeight: MOBILE_METER_VALUES_LINE_HEIGHT,
          fontWeight: "500",
          fontVariant: ["tabular-nums"],
          color: mobileUsageColor(theme, meter.memPercent, "number"),
        }}
      >
        {meter.memText}
      </Text>
    </View>
  );
}

function MobileDualColumnBars({ meter, theme }: { meter: MobileMeterModel; theme: any }) {
  const trackColor = mobileTrackColor(theme);
  const columns: readonly { kind: "cpu" | "mem"; percent: number | null }[] = [
    { kind: "cpu", percent: meter.cpuPercent },
    { kind: "mem", percent: meter.memPercent },
  ];
  return (
    <View
      testID={`host-resource-bars-${meter.serverId}`}
      style={{ flexDirection: "row", alignItems: "flex-end", gap: MOBILE_BAR_COLUMN_GAP, height: MOBILE_BAR_COLUMN_HEIGHT, flexShrink: 0 }}
    >
      {columns.map((column) => {
        const fillHeight = (column.percent === null ? "0%" : `${column.percent}%`) as `${number}%`;
        const showFill = column.percent !== null && column.percent > 0;
        return (
          <View
            key={column.kind}
            testID={`host-resource-meter-${column.kind}-track-${meter.serverId}`}
            style={{
              width: MOBILE_BAR_COLUMN_WIDTH,
              height: MOBILE_BAR_COLUMN_HEIGHT,
              borderRadius: MOBILE_BAR_COLUMN_RADIUS,
              backgroundColor: trackColor,
              overflow: "hidden",
              position: "relative",
            }}
          >
            {showFill ? (
              <View
                testID={`host-resource-meter-${column.kind}-fill-${meter.serverId}`}
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: 0,
                  height: fillHeight,
                  borderRadius: MOBILE_BAR_COLUMN_RADIUS,
                  backgroundColor: mobileUsageColor(theme, column.percent, "graphic"),
                }}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

/**
 * Pure react-native View concentric ring arc (geometry延续 RWS v0.13.2):
 * circular track + up to two rotated/clipped half rings, round caps positioned by real
 * trigonometry, clockwise from 12 o'clock. Zero SVG, zero DOM, zero new dependency.
 */
function MobileRingArc({
  sid,
  kind,
  diameter,
  stroke,
  percent,
  color,
  trackColor,
}: {
  sid: string;
  kind: "cpu" | "mem";
  diameter: number;
  stroke: number;
  percent: number | null;
  color: string;
  trackColor: string;
}) {
  const radius = (diameter - stroke) / 2;
  const center = diameter / 2;
  const ringStyle = {
    position: "absolute" as const,
    width: diameter,
    height: diameter,
    borderRadius: center,
    borderWidth: stroke,
    borderStyle: "solid" as const,
    borderColor: color,
  };
  const theta = percent === null ? 0 : Math.min(360, Math.max(0, percent * 3.6));
  const partial = percent !== null && theta > 0 && theta < 360;
  const rightDeg = partial ? Math.min(theta, 180) : 0;
  const leftDeg = partial ? Math.max(0, theta - 180) : 0;
  const cap = (angleDeg: number, suffix: "start" | "end") => {
    const angle = (angleDeg * Math.PI) / 180;
    const x = center + radius * Math.sin(angle) - stroke / 2;
    const y = center - radius * Math.cos(angle) - stroke / 2;
    return (
      <View
        key={suffix}
        testID={`host-resource-ring-${kind}-cap-${suffix}-${sid}`}
        style={{
          position: "absolute",
          left: x,
          top: y,
          width: stroke,
          height: stroke,
          borderRadius: stroke / 2,
          backgroundColor: color,
        }}
      />
    );
  };
  return (
    <View
      testID={`host-resource-ring-${kind}-${sid}`}
      style={{ position: "relative", width: diameter, height: diameter, flexShrink: 0 }}
    >
      <View
        testID={`host-resource-ring-${kind}-track-${sid}`}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: diameter,
          height: diameter,
          borderRadius: center,
          borderWidth: stroke,
          borderStyle: "solid",
          borderColor: trackColor,
        }}
      />
      {percent !== null && theta >= 360 ? (
        <View testID={`host-resource-ring-${kind}-full-${sid}`} style={ringStyle} />
      ) : null}
      {partial && rightDeg > 0 ? (
        <View
          testID={`host-resource-ring-${kind}-right-clip-${sid}`}
          style={{ position: "absolute", left: center, top: 0, width: center, height: diameter, overflow: "hidden" }}
        >
          <View
            testID={`host-resource-ring-${kind}-right-rot-${sid}`}
            style={{
              position: "absolute",
              left: -center,
              top: 0,
              width: diameter,
              height: diameter,
              transform: [{ rotate: `${-(180 - rightDeg)}deg` }],
            }}
          >
            <View style={{ position: "absolute", left: center, top: 0, width: center, height: diameter, overflow: "hidden" }}>
              <View testID={`host-resource-ring-${kind}-right-arc-${sid}`} style={[ringStyle, { left: -center }]} />
            </View>
          </View>
        </View>
      ) : null}
      {partial && leftDeg > 0 ? (
        <View
          testID={`host-resource-ring-${kind}-left-clip-${sid}`}
          style={{ position: "absolute", left: 0, top: 0, width: center, height: diameter, overflow: "hidden" }}
        >
          <View
            testID={`host-resource-ring-${kind}-left-rot-${sid}`}
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: diameter,
              height: diameter,
              transform: [{ rotate: `${-(180 - leftDeg)}deg` }],
            }}
          >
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

function MobileConcentricRings({ meter, theme }: { meter: MobileMeterModel; theme: any }) {
  const trackColor = mobileTrackColor(theme);
  const outerInset = (MOBILE_RING_OUTER_DIAMETER - MOBILE_RING_INNER_DIAMETER) / 2;
  return (
    <View
      testID={`host-resource-rings-${meter.serverId}`}
      style={{ position: "relative", width: MOBILE_RING_OUTER_DIAMETER, height: MOBILE_RING_OUTER_DIAMETER, flexShrink: 0 }}
    >
      <MobileRingArc
        sid={meter.serverId}
        kind="cpu"
        diameter={MOBILE_RING_OUTER_DIAMETER}
        stroke={MOBILE_RING_STROKE_WIDTH}
        percent={meter.cpuPercent}
        color={mobileUsageColor(theme, meter.cpuPercent, "graphic")}
        trackColor={trackColor}
      />
      <View style={{ position: "absolute", left: outerInset, top: outerInset, width: MOBILE_RING_INNER_DIAMETER, height: MOBILE_RING_INNER_DIAMETER }}>
        <MobileRingArc
          sid={meter.serverId}
          kind="mem"
          diameter={MOBILE_RING_INNER_DIAMETER}
          stroke={MOBILE_RING_STROKE_WIDTH}
          percent={meter.memPercent}
          color={mobileUsageColor(theme, meter.memPercent, "graphic")}
          trackColor={trackColor}
        />
      </View>
    </View>
  );
}

function MobileMeterItem({ meter, theme, styleVariant }: { meter: MobileMeterModel; theme: any; styleVariant: MobileResourceBarStyle }) {
  return (
    <View
      testID={`host-resource-chip-${meter.serverId}`}
      style={{
        flexGrow: 1,
        flexShrink: 1,
        flexBasis: 0,
        minWidth: 0,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 5,
      }}
    >
      <Text
        testID={`host-resource-chip-name-${meter.serverId}`}
        numberOfLines={1}
        style={{
          flexShrink: 0,
          fontSize: MOBILE_METER_ALIAS_FONT_SIZE,
          lineHeight: 18,
          fontWeight: "400",
          color: mobileUsageColor(theme, meter.peakPercent, "alias"),
        }}
      >
        {meter.shortName}
      </Text>
      {styleVariant === "rings"
        ? <MobileConcentricRings meter={meter} theme={theme} />
        : <MobileDualColumnBars meter={meter} theme={theme} />}
      <MobileMeterValues meter={meter} theme={theme} />
    </View>
  );
}

interface MobileDrawerBadge {
  readonly text: string;
  readonly color: string;
  readonly backgroundColor: string;
}

interface MobileDrawerCardModel {
  readonly serverId: string;
  readonly label: string;
  readonly cpuPercent: number | null;
  readonly memPercent: number | null;
  readonly cpuSubText: string;
  readonly memSubText: string;
  readonly dotColor: string;
  readonly badge: MobileDrawerBadge | null;
}

function mobileCpuCardSubText(snapshot: HostResourcesSnapshot): string {
  if (snapshot.cpuReady !== true) return GPU_SAMPLING_TEXT;
  const total = formatCoresTotal(snapshot.cpuCores);
  if (!hasCpuUsedCores(snapshot)) return `已用 — / 共 ${total} 核`;
  return `${Math.max(0, snapshot.cpuUsedCores as number).toFixed(1)} / ${total} 核`;
}

function mobileMemCardSubText(snapshot: HostResourcesSnapshot): string {
  const used = Number.isFinite(snapshot.usedMemMB) ? (Math.max(0, snapshot.usedMemMB) / 1024).toFixed(1) : "—";
  const total = Number.isFinite(snapshot.totalMemMB) ? (Math.max(0, snapshot.totalMemMB) / 1024).toFixed(1) : "—";
  return `${used} / ${total} GB`;
}

function mobileCardFromResourceView(view: HostResourcesView, schedulerHost: OrchestratorHostView | undefined, theme: any): MobileDrawerCardModel {
  const colors = theme.colors;
  const snapshot = view.status === "ready" && view.snapshot ? view.snapshot : null;
  const cpuPercent = snapshot ? readyCpuPercent(snapshot) : null;
  const memPercent = snapshot ? readyMemPercent(snapshot) : null;
  let badge: MobileDrawerBadge | null = null;
  if (schedulerHost) {
    badge = {
      text: schedulerHost.statusText,
      color: statusToneColor(theme, schedulerHost.statusTone),
      backgroundColor: mobileToneBackground(theme, schedulerHost.statusTone),
    };
  } else if (snapshot) {
    const capacity = capacityBadge(theme, snapshot.capacityState);
    badge = { text: capacity.label, color: capacity.color, backgroundColor: colors.surface2 };
  } else {
    const info = notReadyInfo(theme, view.status);
    badge = { text: info.label, color: info.color, backgroundColor: colors.surface2 };
  }
  const dotColor = schedulerHost
    ? statusToneColor(theme, schedulerHost.statusTone)
    : snapshot
      ? badge.color
      : colors.foregroundMuted;
  return {
    serverId: view.serverId,
    label: view.label,
    cpuPercent,
    memPercent,
    cpuSubText: snapshot ? mobileCpuCardSubText(snapshot) : notReadyLabel(view.status),
    memSubText: snapshot ? mobileMemCardSubText(snapshot) : notReadyLabel(view.status),
    dotColor,
    badge,
  };
}

function mobileCardFromSchedulerHost(host: OrchestratorHostView, theme: any): MobileDrawerCardModel {
  const cpuKnown = host.online && host.cpuReady && typeof host.cpuPercent === "number";
  const cpuPercent = cpuKnown ? clampPercent(host.cpuPercent as number) : null;
  const memKnown = host.online && typeof host.memPercent === "number";
  const memPercent = memKnown ? clampPercent(host.memPercent as number) : null;
  const cpuUsedKnown = typeof host.cpuUsedCores === "number" && Number.isFinite(host.cpuUsedCores) && host.cpuUsedCores >= 0;
  const memUsed = typeof host.memUsedGB === "number" && Number.isFinite(host.memUsedGB) ? host.memUsedGB : null;
  const memTotal = typeof host.memTotalGB === "number" && Number.isFinite(host.memTotalGB) ? host.memTotalGB : null;
  const cpuSubText = !host.online
    ? host.statusText
    : !cpuKnown
      ? GPU_SAMPLING_TEXT
      : cpuUsedKnown
        ? `${(host.cpuUsedCores as number).toFixed(1)} / ${formatCoresTotal(typeof host.cpuCores === "number" ? host.cpuCores : 0)} 核`
        : `已用 — / 共 ${formatCoresTotal(typeof host.cpuCores === "number" ? host.cpuCores : 0)} 核`;
  return {
    serverId: host.serverId,
    label: host.label,
    cpuPercent,
    memPercent,
    cpuSubText,
    memSubText: !host.online ? host.statusText : memKnown ? `${memUsed !== null ? memUsed.toFixed(1) : "—"} / ${memTotal !== null ? memTotal.toFixed(1) : "—"} GB` : GPU_SAMPLING_TEXT,
    dotColor: statusToneColor(theme, host.statusTone),
    badge: {
      text: host.statusText,
      color: statusToneColor(theme, host.statusTone),
      backgroundColor: mobileToneBackground(theme, host.statusTone),
    },
  };
}

function MobileDrawerMetricColumn({
  kind,
  serverId,
  percent,
  subText,
  theme,
}: {
  kind: "cpu" | "mem";
  serverId: string;
  percent: number | null;
  subText: string;
  theme: any;
}) {
  const colors = theme.colors;
  const prefix = kind === "cpu" ? "cpu" : "mem";
  const fillWidth = (percent === null ? "0%" : `${percent}%`) as `${number}%`;
  return (
    <View testID={`host-resource-${prefix}-col-${serverId}`} style={{ flex: 1, minWidth: 0, gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between" }}>
        <Text style={{ fontSize: 11, lineHeight: 15, color: colors.foregroundMuted }}>{kind === "cpu" ? "CPU" : "内存"}</Text>
        <Text
          testID={`host-resource-${prefix}-percent-${serverId}`}
          style={{
            fontSize: 12.5,
            lineHeight: 17,
            fontWeight: "600",
            fontVariant: ["tabular-nums"],
            color: mobileUsageColor(theme, percent, "number"),
          }}
        >
          {percent === null ? "—" : `${percent}%`}
        </Text>
      </View>
      <View
        testID={`host-resource-${prefix}-bar-${serverId}`}
        style={{ height: 4, borderRadius: 999, backgroundColor: colors.surface2, overflow: "hidden" }}
      >
        <View
          testID={`host-resource-${prefix}-fill-${serverId}`}
          style={{
            width: fillWidth,
            height: 4,
            borderRadius: 999,
            backgroundColor: mobileUsageColor(theme, percent, "graphic"),
          }}
        />
      </View>
      <Text
        testID={`host-resource-${prefix}-sub-${serverId}`}
        numberOfLines={1}
        ellipsizeMode="tail"
        style={{ fontSize: 10.5, lineHeight: 15, color: colors.foregroundMuted }}
      >
        {subText}
      </Text>
    </View>
  );
}

function MobileDrawerHostCard({ model, theme }: { model: MobileDrawerCardModel; theme: any }) {
  const colors = theme.colors;
  return (
    <View
      testID={`host-resource-detail-${model.serverId}`}
      style={{
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
          <View
            testID={`host-resource-dot-${model.serverId}`}
            style={{ width: 7, height: 7, borderRadius: 999, backgroundColor: model.dotColor, flexShrink: 0 }}
          />
          <Text
            testID={`host-resource-detail-name-${model.serverId}`}
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, fontSize: 13, lineHeight: 18, fontWeight: "600", color: colors.foreground }}
          >
            {model.label}
          </Text>
        </View>
        {model.badge ? (
          <View
            testID={`host-resource-status-badge-${model.serverId}`}
            style={{
              flexShrink: 0,
              maxWidth: "64%",
              paddingHorizontal: 8,
              paddingVertical: 2,
              borderRadius: 999,
              backgroundColor: model.badge.backgroundColor,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text numberOfLines={1} ellipsizeMode="tail" style={{ fontSize: 11, lineHeight: 15, fontWeight: "500", color: model.badge.color }}>
              {model.badge.text}
            </Text>
          </View>
        ) : null}
      </View>
      <View testID={`host-resource-cols-${model.serverId}`} style={{ flexDirection: "row", gap: 12 }}>
        <MobileDrawerMetricColumn kind="cpu" serverId={model.serverId} percent={model.cpuPercent} subText={model.cpuSubText} theme={theme} />
        <MobileDrawerMetricColumn kind="mem" serverId={model.serverId} percent={model.memPercent} subText={model.memSubText} theme={theme} />
      </View>
    </View>
  );
}

function MobileDrawerDoorbellRow({
  bell,
  theme,
  pending,
  onCancel,
}: {
  bell: OrchestratorDoorbellView;
  theme: any;
  pending: boolean;
  onCancel: (controllerAgentId: string, waitKey: string) => void;
}) {
  const colors = theme.colors;
  const title = bell.label || bell.waitKey;
  return (
    <View
      testID={`host-resource-doorbell-${bell.waitKey}`}
      style={{
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 10,
        paddingHorizontal: 10,
        paddingVertical: 8,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
      }}
    >
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ fontSize: 12, lineHeight: 16, fontWeight: "600", color: colors.foreground }}>{title}</Text>
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ fontSize: 11, lineHeight: 15, color: colors.foregroundMuted }}>
          {`${bell.filterSummary}${bell.controllerTitle ? ` · ${bell.controllerTitle}` : ""}`}
        </Text>
      </View>
      <Pressable
        testID={`host-resource-doorbell-cancel-${bell.waitKey}`}
        accessibilityRole="button"
        accessibilityLabel={`取消等待 ${title}`}
        disabled={pending}
        accessibilityState={{ disabled: pending }}
        hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
        onPress={() => { if (!pending) onCancel(bell.controllerAgentId, bell.waitKey); }}
        style={{
          flexShrink: 0,
          height: 24,
          paddingHorizontal: 9,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          alignItems: "center",
          justifyContent: "center",
          opacity: pending ? 0.6 : 1,
        }}
      >
        <Text style={{ fontSize: 11, lineHeight: 15, color: colors.foreground }}>取消</Text>
      </Pressable>
    </View>
  );
}

function MobileHostResourceDrawer({
  resources,
  theme,
  styleVariant,
  onClose,
}: {
  resources: ReturnType<typeof useHostResources>;
  theme: any;
  styleVariant: MobileResourceBarStyle;
  onClose: () => void;
}) {
  const colors = theme.colors;
  const view = resources.orchestratorView;
  const paused = view?.doorbellPaused === true;
  const pauseLabel = paused ? "恢复唤醒" : "暂停唤醒";
  const pending = resources.orchestratorControlPending;
  const schedulerHosts = useMemo(() => {
    const map = new Map<string, OrchestratorHostView>();
    for (const host of view?.hosts ?? []) map.set(host.serverId, host);
    return map;
  }, [view]);
  const doorbells = view?.doorbells ?? [];
  // Single-source refresh: opening the drawer or a completed resource poll refreshes the one
  // authoritative get-orchestrator-view; old/erroring endpoints simply keep view null (fallback cards).
  useEffect(() => {
    void resources.refreshOrchestratorView();
  }, [resources.lastUpdatedAt]);

  const cards: MobileDrawerCardModel[] = resources.hosts.length > 0
    ? resources.hosts.map((hostView) => mobileCardFromResourceView(hostView, schedulerHosts.get(hostView.serverId), theme))
    : (view?.hosts ?? []).map((host) => mobileCardFromSchedulerHost(host, theme));

  return (
    <Modal visible transparent animationType="none" onRequestClose={onClose}>
      <View
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: "rgba(15, 23, 42, 0.42)",
          justifyContent: "flex-end",
        }}
      >
        <Pressable
          testID="host-resource-backdrop"
          accessibilityRole="button"
          accessibilityLabel="关闭资源面板"
          onPress={onClose}
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0 }}
        />
        <View
          testID="host-resource-drawer"
          style={{
            width: "100%",
            maxHeight: "88%",
            zIndex: 1,
            backgroundColor: colors.surface1,
            borderTopLeftRadius: 20,
            borderTopRightRadius: 20,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            paddingHorizontal: 14,
            paddingTop: 10,
            paddingBottom: 20,
            gap: 10,
          }}
        >
          <View
            testID="host-resource-grabber"
            style={{ alignSelf: "center", width: 36, height: 4, borderRadius: 999, backgroundColor: colors.border, marginBottom: 2 }}
          />
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text
              testID="host-resource-drawer-title"
              style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, fontSize: 15, lineHeight: 20, fontWeight: "700", color: colors.foreground }}
            >
              主机资源与调度
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
              {view ? (
                <Pressable
                  testID="host-resource-pause-toggle"
                  accessibilityRole="button"
                  accessibilityLabel={pauseLabel}
                  disabled={pending}
                  accessibilityState={{ disabled: pending }}
                  hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                  onPress={() => { if (!pending) void resources.setSchedulerPaused(!paused); }}
                  style={{
                    height: 28,
                    paddingHorizontal: 10,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface0,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 5,
                    opacity: pending ? 0.6 : 1,
                  }}
                >
                  <Icon name={paused ? "Play" : "Pause"} size={14} color={colors.foreground} />
                  <Text style={{ fontSize: 12, lineHeight: 16, fontWeight: "500", color: colors.foreground }}>{pauseLabel}</Text>
                </Pressable>
              ) : null}
              <Pressable
                testID="host-resource-close"
                accessibilityRole="button"
                accessibilityLabel="关闭"
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                onPress={onClose}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 999,
                  backgroundColor: colors.surface2,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ fontSize: 14, lineHeight: 18, fontWeight: "600", color: colors.foregroundMuted }}>✕</Text>
              </Pressable>
            </View>
          </View>

          <NativeScrollView
            testID="host-resource-drawer-scroll"
            style={{ flexGrow: 0, flexShrink: 1 }}
            contentContainerStyle={{ gap: 10 }}
          >
            {view ? (
              <View
                testID="host-resource-scheduler-banner"
                style={{ backgroundColor: colors.surface2, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 }}
              >
                <Text testID="host-resource-scheduler-summary" style={{ fontSize: 12, lineHeight: 17, fontWeight: "600", color: colors.foreground }}>
                  {view.summaryLine}
                </Text>
              </View>
            ) : null}
            {view && doorbells.length > 0 ? (
              <View testID="host-resource-doorbells" style={{ gap: 6 }}>
                {doorbells.map((bell) => (
                  <MobileDrawerDoorbellRow
                    key={`${bell.controllerAgentId}\u0000${bell.waitKey}`}
                    bell={bell}
                    theme={theme}
                    pending={pending}
                    onCancel={(controllerAgentId, waitKey) => { void resources.cancelDoorbell(controllerAgentId, waitKey); }}
                  />
                ))}
              </View>
            ) : null}
            <View testID="host-resource-cards" style={{ gap: 8 }}>
              {cards.length === 0 ? (
                <Text style={{ fontSize: 12, lineHeight: 16, color: colors.foregroundMuted }}>暂无已配置主机</Text>
              ) : cards.map((model) => <MobileDrawerHostCard key={model.serverId} model={model} theme={theme} />)}
            </View>
          </NativeScrollView>

          <View testID="host-resource-footer" style={{ gap: 8, paddingTop: 2 }}>
            <View
              testID="host-resource-style-group"
              accessibilityRole="radiogroup"
              accessibilityLabel="顶栏样式"
              style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}
            >
              <Text numberOfLines={1} style={{ flexShrink: 0, fontSize: 11, lineHeight: 15, fontWeight: "500", color: colors.foregroundMuted }}>
                顶栏样式
              </Text>
              <View
                style={{
                  flex: 1,
                  minWidth: 0,
                  flexDirection: "row",
                  gap: 2,
                  padding: 2,
                  borderRadius: 8,
                  backgroundColor: colors.surface2,
                }}
              >
                {MOBILE_RESOURCE_BAR_STYLE_OPTIONS.map((option) => {
                  const selected = option.value === styleVariant;
                  return (
                    <Pressable
                      key={option.value}
                      testID={`host-resource-style-${option.value}`}
                      accessibilityRole="radio"
                      accessibilityLabel={option.label}
                      accessibilityState={{ checked: selected }}
                      aria-checked={selected}
                      onPress={() => { setMobileResourceBarStyle(option.value); }}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        height: 36,
                        minHeight: 36,
                        paddingHorizontal: 4,
                        borderRadius: 6,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: selected ? colors.surface0 : "transparent",
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{ fontSize: 12, lineHeight: 16, fontWeight: selected ? "600" : "500", color: selected ? colors.foreground : colors.foregroundMuted }}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <View
                testID="host-resource-interval-group"
                style={{ flex: 1, minWidth: 0, flexDirection: "row", backgroundColor: colors.surface2, borderRadius: 8, padding: 2 }}
              >
                {resources.intervalOptions.map((seconds) => {
                  const selected = resources.intervalSec === seconds;
                  return (
                    <Pressable
                      key={seconds}
                      testID={`host-resource-interval-${seconds}`}
                      accessibilityRole="button"
                      accessibilityLabel={`刷新周期 ${seconds} 秒`}
                      accessibilityState={{ selected }}
                      aria-selected={selected}
                      onPress={() => { resources.setIntervalSec(seconds); }}
                      style={{
                        flex: 1,
                        height: 30,
                        borderRadius: 6,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: selected ? colors.surface0 : "transparent",
                      }}
                    >
                      <Text style={{ fontSize: 12, lineHeight: 16, fontWeight: selected ? "600" : "500", color: selected ? colors.foreground : colors.foregroundMuted }}>
                        {`${seconds}s`}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Pressable
                testID="host-resource-refresh"
                accessibilityRole="button"
                accessibilityLabel="手动刷新"
                onPress={() => { void resources.refreshNow(); void resources.refreshOrchestratorView(); }}
                style={{
                  flexShrink: 0,
                  height: 34,
                  paddingHorizontal: 14,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ fontSize: 12.5, lineHeight: 17, fontWeight: "600", color: colors.foreground }}>
                  {resources.refreshing ? "刷新中…" : "手动刷新"}
                </Text>
              </Pressable>
            </View>
          </View>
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
    if (resources.hosts.length === 0) setDrawerOpen(false);
  }, [resources.hosts.length]);

  if (resources.hosts.length === 0) return null;
  const colors = theme.colors;
  const shortNames = shortHostNames(resources.hosts.map((host) => host.label));
  const meters = resources.hosts.map((view, index) => mobileMeterModel(view, shortNames[index] ?? "?"));
  // RWS v0.13.2 information architecture: four hosts in equal flex:1 columns with a 6px gap;
  // a fifth+ host never squeezes the row — the tail folds into one compact +K badge.
  const visibleMeters = meters.slice(0, 4);
  const hiddenCount = Math.max(0, meters.length - visibleMeters.length);
  const hostSummarySemantics = resources.hosts.map((view) => hostFullLabel(view)).join("；");
  const summaryLabel = `主机资源用量，${resources.onlineCount} 台在线，共 ${resources.hosts.length} 台主机，点击查看详情${hostSummarySemantics ? `；${hostSummarySemantics}` : ""}`;

  return (
    <View
      testID="host-resource-bar"
      style={{ backgroundColor: colors.surface2, borderBottomWidth: 1, borderBottomColor: colors.border }}
    >
      <Pressable
        testID="host-resource-summary"
        accessibilityRole="button"
        accessibilityLabel={summaryLabel}
        hitSlop={{ top: 4, bottom: 4, left: 0, right: 0 }}
        onPress={() => { setDrawerOpen(true); }}
        style={{
          minHeight: 36,
          paddingHorizontal: 16,
          paddingVertical: 6,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View
          testID="host-resource-summary-row"
          style={{ width: "100%", minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          {visibleMeters.map((meter) => (
            <MobileMeterItem key={meter.serverId} meter={meter} theme={theme} styleVariant={styleVariant} />
          ))}
          {hiddenCount > 0 ? (
            <View
              testID="host-resource-overflow-badge"
              style={{
                height: 18,
                paddingHorizontal: 5,
                borderWidth: 1,
                borderColor: colors.border,
                borderRadius: 999,
                backgroundColor: colors.surface1,
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <Text style={{ fontSize: 10, lineHeight: 14, fontWeight: "600", color: colors.foregroundMuted }}>{`+${hiddenCount}`}</Text>
            </View>
          ) : null}
        </View>
      </Pressable>
      {drawerOpen ? (
        <MobileHostResourceDrawer
          resources={resources}
          theme={theme}
          styleVariant={styleVariant}
          onClose={() => { setDrawerOpen(false); }}
        />
      ) : null}
    </View>
  );
}

/**
 * Generic sidebar top slot contribution (id cross-host-orchestrator:mobile-resource-bar, order 10).
 * Self-gates to mobile/narrow layouts; wide PC returns null so the PC addSidebarFooterItem bar is
 * never duplicated. All data comes from CHO's existing single host-resources runtime/RPC pool.
 */
export function MobileHostResourceBarSlot({ theme, layout }: SidebarTopSlotProps) {
  const dimensions = useWindowDimensions();
  const viewportWidth = typeof dimensions?.width === "number" ? dimensions.width : null;
  const visible = shouldRenderMobileHostResourceBar({
    platformOS: Platform.OS,
    layoutPlatform: layout?.platform ?? null,
    compact: layout?.compact ?? false,
    viewportWidth,
  });
  if (!visible) return null;
  return <MobileHostResourceBarConnected theme={theme} />;
}
