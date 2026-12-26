import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import type { HostResourceCapacityState, HostResourcesSnapshot } from "../shared/host-resources.ts";
import type { HostResourcesHostStatus, HostResourcesView } from "./host-resources-store.ts";
import { useHostResources } from "./use-host-resources.ts";

/**
 * R144 scheme A — multi-host CPU / memory monitor UI (React Native cross-platform).
 *
 * r2 state fixes + r3 layout fixes:
 *  - PC sidebar widths 240–320px measure their own card width via onLayout and stay STRICTLY
 *    single-line: compact header wording (full Chinese semantics in accessibilityLabel/tooltip),
 *    compact host rows <=30px (micro C/M labels below measured card 316px — including 281–315px
 *    and default 320px sidebar — compact used values only from 316px measured with headroom) and a
 *    strictly single-row collapsed bar <=44px with micro/wide compact peak wording. Full Chinese
 *    peak/metrics always remain in accessibilityLabel/tooltip and the detail popover. Mobile 390px
 *    keeps its verified single-line full rows and bottom sheet.
 *  - CPU metrics are nullable: when cpuReady is false (or a value is null), rows/accessibility
 *    labels/details say 采样中… and never fabricate 0% / 0.0核; collapsed peaks are independent so
 *    a valid memory peak still shows while CPU is sampling.
 *  - Semantic three-tier colors from theme.colors: <65% statusSuccess green, 65–84% statusWarning
 *    yellow/amber, >=85% statusDanger red.
 *  - Every color comes from theme.colors, typography from theme.fontSize with numeric fallbacks,
 *    numeric spans use tabular-nums. No DOM/HTML/className/onClick. Detail body follows the Paseo
 *    0.22.4 popover contract: root View flex:1/minHeight:0 + Header + single host ScrollView flex:1.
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
const NARROW_CARD_WIDTH = 340;
/** Micro wording for header/collapsed formatting at the validated ultra-narrow widths (240–280px). */
const PC_MICRO_FORMAT_MAX_WIDTH = 264;
/**
 * r4 X-04: continuous real-Edge sweep 240..360px under 100%/100% worst-case load (longest host
 * name `公司-pc-cage` + `16.0/16核` / `64.0/64G`) shows row used values only fit without host-name
 * clamping from measured card width 314px; keep a 2px safety margin and enable row used values
 * only from 316px (sidebar >=332px). Header/collapsed micro-vs-wide wording keeps its own r3
 * validated threshold (<=264px micro, 304px wide: `每10s` / `峰值 x%/y%`), decoupled from showUsed.
 * Below 316px rows show compact C/M percentages while exact values stay in accessibilityLabel/details.
 */
const PC_USED_VALUES_MIN_WIDTH = 316;
const GPU_SAMPLING_TEXT = "采样中…";

function severityColor(theme: PluginTheme, percent: number): string {
  if (percent >= 85) return theme.colors.statusDanger;
  if (percent >= 65) return theme.colors.statusWarning;
  return theme.colors.statusSuccess;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function isCpuAvailable(snapshot: HostResourcesSnapshot): boolean {
  return snapshot.cpuReady === true && snapshot.cpuPercent !== null && snapshot.cpuUsedCores !== null;
}

function formatCoresTotal(cores: number): string {
  if (!Number.isFinite(cores) || cores <= 0) return "—";
  return Math.abs(cores - Math.round(cores)) < 0.05 ? String(Math.round(cores)) : cores.toFixed(1).replace(/\.0$/, "");
}

function formatMemoryTotalG(totalMemMB: number): string {
  const gb = Math.max(0, totalMemMB) / 1024;
  return Math.abs(gb - Math.round(gb)) < 0.05 ? `${Math.round(gb)}G` : `${gb.toFixed(1)}G`;
}

function formatUsedG(usedMemMB: number): string {
  return (Math.max(0, usedMemMB) / 1024).toFixed(1);
}

interface BadgeInfo {
  label: string;
  color: string;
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
  switch (status) {
    case "offline":
      return { label: "离线", color: theme.colors.foregroundMuted };
    case "unavailable":
      return { label: "未就绪", color: theme.colors.foregroundMuted };
    case "timeout":
    case "error":
      return { label: "暂不可用", color: theme.colors.statusWarning };
    default:
      return { label: "采样中", color: theme.colors.foregroundMuted };
  }
}

function viewBadge(theme: PluginTheme, view: HostResourcesView): BadgeInfo {
  if (view.status === "ready" && view.snapshot) return capacityBadge(theme, view.snapshot.capacityState);
  return notReadyInfo(theme, view.status);
}

function rowCpuUsed(snapshot: HostResourcesSnapshot): string {
  return `${(snapshot.cpuUsedCores as number).toFixed(1)}/${formatCoresTotal(snapshot.cpuCores)}核`;
}

function rowMemUsed(snapshot: HostResourcesSnapshot): string {
  return `${formatUsedG(snapshot.usedMemMB)}/${formatMemoryTotalG(snapshot.totalMemMB)}`;
}

function detailCpuValue(snapshot: HostResourcesSnapshot): string {
  if (!isCpuAvailable(snapshot)) return GPU_SAMPLING_TEXT;
  return `${clampPercent(snapshot.cpuPercent as number)}% · 已用 ${(snapshot.cpuUsedCores as number).toFixed(1)} 核 / 共 ${formatCoresTotal(snapshot.cpuCores)} 核`;
}

function detailMemValue(snapshot: HostResourcesSnapshot): string {
  return `${clampPercent(snapshot.memPercent)}% · 已用 ${formatUsedG(snapshot.usedMemMB)} GB / 共 ${(Math.max(0, snapshot.totalMemMB) / 1024).toFixed(1)} GB`;
}

function peakSummaryText(peakCpuPercent: number | null, peakMemPercent: number | null): string {
  if (peakCpuPercent !== null && peakMemPercent !== null) return `峰值 CPU ${peakCpuPercent}% · 内存 ${peakMemPercent}%`;
  if (peakCpuPercent !== null) return `峰值 CPU ${peakCpuPercent}%`;
  if (peakMemPercent !== null) return `内存峰值 ${peakMemPercent}%`;
  return "等待首次采样";
}

/**
 * r3 Y-01: visible compact peak for the strict single-line PC collapsed bar. The full Chinese
 * wording always stays in peakSummaryText() for accessibilityLabel/tooltip and the detail view.
 */
function peakSummaryCompact(peakCpuPercent: number | null, peakMemPercent: number | null, micro: boolean): string {
  if (peakCpuPercent !== null && peakMemPercent !== null) {
    return micro ? `C ${peakCpuPercent}% M ${peakMemPercent}%` : `峰值 ${peakCpuPercent}%/${peakMemPercent}%`;
  }
  if (peakCpuPercent !== null) return micro ? `C ${peakCpuPercent}%` : `峰值 CPU ${peakCpuPercent}%`;
  if (peakMemPercent !== null) return micro ? `M ${peakMemPercent}%` : `内存峰值 ${peakMemPercent}%`;
  return micro ? "—" : "等待首次采样";
}

function HostRow({
  view,
  theme,
  fonts,
  pcCompact,
  pcUltra,
  showUsed,
  onPress,
}: {
  view: HostResourcesView;
  theme: PluginTheme;
  fonts: FontScale;
  pcCompact: boolean;
  pcUltra: boolean;
  showUsed: boolean;
  onPress: () => void;
}) {
  const ready = view.status === "ready" && Boolean(view.snapshot);
  const snapshot = ready ? (view.snapshot as HostResourcesSnapshot) : null;
  const cpuReady = snapshot ? isCpuAvailable(snapshot) : false;
  const cpuPercent = snapshot && cpuReady ? clampPercent(snapshot.cpuPercent as number) : null;
  const memPercent = snapshot ? clampPercent(snapshot.memPercent) : 0;
  const stateInfo = notReadyInfo(theme, view.status);
  const label = snapshot
    ? cpuReady && cpuPercent !== null
      ? `${view.label}，CPU ${cpuPercent}%，${rowCpuUsed(snapshot)}，内存 ${memPercent}%，${rowMemUsed(snapshot)}`
      : `${view.label}，CPU ${GPU_SAMPLING_TEXT}，内存 ${memPercent}%，${rowMemUsed(snapshot)}`
    : `${view.label}，${stateInfo.label}`;
  const dotColor = ready && snapshot
    ? severityColor(theme, cpuReady && cpuPercent !== null ? Math.max(cpuPercent, memPercent) : memPercent)
    : theme.colors.foregroundMuted;

  // r3 Y-01 + r4 X-04: strict single-line PC rows at every measured width (240–360px+ sweep).
  // Micro widths (measured card <316px) show compact C/M percentages only; compact used/total values
  // appear only from measured 316px with safety margin. Full Chinese metrics and exact values remain
  // in accessibilityLabel and the detail popover at every width.
  if (pcCompact) {
    const metricFont = Math.max(10, fonts.sm - 1);
    const barWidth = pcUltra ? 12 : 14;
    return (
      <Pressable
        testID={`host-resources-row-${view.serverId}`}
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={onPress}
        style={{ flexDirection: "row", alignItems: "center", minHeight: 22, paddingVertical: 1 }}
      >
        <View style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, marginRight: 3, backgroundColor: dotColor }} />
        <Text
          testID={`host-resources-row-name-${view.serverId}`}
          numberOfLines={1}
          style={{
            flexGrow: 1,
            flexShrink: 1,
            minWidth: 0,
            marginRight: 3,
            fontSize: metricFont,
            fontWeight: "500",
            color: ready ? theme.colors.foreground : theme.colors.foregroundMuted,
          }}
        >
          {view.label}
        </Text>
        {snapshot ? (
          <>
            {cpuReady && cpuPercent !== null ? (
              <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, marginRight: 5 }}>
                <View style={{ width: barWidth, height: 4, borderRadius: 2, overflow: "hidden", backgroundColor: theme.colors.border, marginRight: 2, flexShrink: 0 }}>
                  <View testID="host-resources-row-cpu-fill" style={{ height: 4, width: `${cpuPercent}%`, borderRadius: 2, backgroundColor: severityColor(theme, cpuPercent) }} />
                </View>
                <Text style={[{ flexShrink: 0, fontSize: metricFont, color: theme.colors.foreground }, NUMERIC]}>{`C${cpuPercent}%`}</Text>
                {showUsed ? (
                  <Text style={[{ flexShrink: 0, fontSize: metricFont, color: theme.colors.foregroundMuted, marginLeft: 2 }, NUMERIC]}>{rowCpuUsed(snapshot)}</Text>
                ) : null}
              </View>
            ) : (
              <Text style={{ flexShrink: 0, fontSize: metricFont, color: theme.colors.foregroundMuted, marginRight: 5 }}>{`C ${GPU_SAMPLING_TEXT}`}</Text>
            )}
            <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
              <View style={{ width: barWidth, height: 4, borderRadius: 2, overflow: "hidden", backgroundColor: theme.colors.border, marginRight: 2, flexShrink: 0 }}>
                <View testID="host-resources-row-mem-fill" style={{ height: 4, width: `${memPercent}%`, borderRadius: 2, backgroundColor: severityColor(theme, memPercent) }} />
              </View>
              <Text style={[{ flexShrink: 0, fontSize: metricFont, color: theme.colors.foreground }, NUMERIC]}>{`M${memPercent}%`}</Text>
              {showUsed ? (
                <Text style={[{ flexShrink: 0, fontSize: metricFont, color: theme.colors.foregroundMuted, marginLeft: 2 }, NUMERIC]}>{rowMemUsed(snapshot)}</Text>
              ) : null}
            </View>
          </>
        ) : (
          <Text numberOfLines={1} style={[{ flexShrink: 0, fontSize: metricFont, color: stateInfo.color }, NUMERIC]}>{stateInfo.label}</Text>
        )}
      </Pressable>
    );
  }

  // Verified mobile/wide single-line compact row (390px native layout keeps its familiar shape).
  return (
    <Pressable
      testID={`host-resources-row-${view.serverId}`}
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={{ flexDirection: "row", alignItems: "center", minHeight: 22, paddingVertical: 1 }}
    >
      <View style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, marginRight: 4, backgroundColor: dotColor }} />
      <Text
        testID={`host-resources-row-name-${view.serverId}`}
        numberOfLines={1}
        style={{
          flexGrow: 1,
          flexShrink: 1,
          minWidth: 0,
          marginRight: 4,
          fontSize: fonts.sm,
          fontWeight: "500",
          color: ready ? theme.colors.foreground : theme.colors.foregroundMuted,
        }}
      >
        {view.label}
      </Text>
      {snapshot ? (
        <>
          <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, marginRight: 6 }}>
            {cpuReady && cpuPercent !== null ? (
              <>
                <View style={{ width: 22, height: 4, borderRadius: 2, overflow: "hidden", backgroundColor: theme.colors.border, marginRight: 3 }}>
                  <View testID="host-resources-row-cpu-fill" style={{ height: 4, width: `${cpuPercent}%`, borderRadius: 2, backgroundColor: severityColor(theme, cpuPercent) }} />
                </View>
                <Text style={[{ fontSize: fonts.sm, color: theme.colors.foreground, marginRight: 3 }, NUMERIC]}>{`${cpuPercent}%`}</Text>
                <Text style={[{ fontSize: fonts.sm, color: theme.colors.foregroundMuted }, NUMERIC]}>{rowCpuUsed(snapshot)}</Text>
              </>
            ) : (
              <Text style={{ fontSize: fonts.sm, color: theme.colors.foregroundMuted }}>{`CPU ${GPU_SAMPLING_TEXT}`}</Text>
            )}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
            <View style={{ width: 22, height: 4, borderRadius: 2, overflow: "hidden", backgroundColor: theme.colors.border, marginRight: 3 }}>
              <View testID="host-resources-row-mem-fill" style={{ height: 4, width: `${memPercent}%`, borderRadius: 2, backgroundColor: severityColor(theme, memPercent) }} />
            </View>
            <Text style={[{ fontSize: fonts.sm, color: theme.colors.foreground, marginRight: 3 }, NUMERIC]}>{`${memPercent}%`}</Text>
            <Text style={[{ fontSize: fonts.sm, color: theme.colors.foregroundMuted }, NUMERIC]}>{rowMemUsed(snapshot)}</Text>
          </View>
        </>
      ) : (
        <Text numberOfLines={1} style={[{ fontSize: fonts.sm, color: stateInfo.color, flexShrink: 0 }, NUMERIC]}>{stateInfo.label}</Text>
      )}
    </Pressable>
  );
}

export function HostResourcesSidebarItem({ theme, layout, openPopover }: PluginSidebarItemProps) {
  const resources = useHostResources();
  const fonts = useMemo(() => fontScale(theme), [theme]);
  const compact = Boolean(layout?.compact);
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const onLayout = useCallback((event: { nativeEvent?: { layout?: { width?: number } } }) => {
    const width = Number(event?.nativeEvent?.layout?.width);
    if (Number.isFinite(width) && width > 0) {
      setMeasuredWidth((previous) => (previous !== null && Math.abs(previous - width) < 0.5 ? previous : width));
    }
  }, []);
  // r3: before the first layout callback, desktop assumes the default 320px card (outer 304px) and
  // mobile assumes its verified 390px form; once measured, every PC card below 340px uses the
  // strict single-line compact layout (micro <=264px measured: sidebar 240/260/280; 320px measured 304).
  const effectiveWidth = measuredWidth !== null ? measuredWidth : compact ? 374 : 304;
  // All desktop (non-compact layout) cards use the strict single-line PC layout; mobile compact
  // layout keeps its verified full single-line rows unless it actually measures below 340px.
  const pcCompact = !compact || effectiveWidth < NARROW_CARD_WIDTH;
  const pcUltra = pcCompact && effectiveWidth <= PC_MICRO_FORMAT_MAX_WIDTH;
  // Row used/total values only with headroom; decoupled from header/collapsed micro formatting.
  const pcShowUsed = pcCompact && effectiveWidth >= PC_USED_VALUES_MIN_WIDTH;
  const openDetail = () => { openPopover(HostResourcesDetailPopover); };
  const badgeText = `${resources.onlineCount} 在线`;
  const peakText = peakSummaryText(resources.peakCpuPercent, resources.peakMemPercent);
  const peakDisplay = pcCompact ? peakSummaryCompact(resources.peakCpuPercent, resources.peakMemPercent, pcUltra) : peakText;
  const compactFont = Math.max(10, fonts.sm - 1);
  const headerFullLabel = `多机资源，${resources.onlineCount} 台在线，每${resources.intervalSec}秒自动刷新，查看跨主机实时资源详情`;

  if (resources.collapsed) {
    if (pcCompact) {
      // Strict single visual row at every PC width 240–320px: short title, compact online badge,
      // compact peak text (full Chinese peak lives in accessibilityLabel), interval and chevron.
      return (
        <Pressable
          testID="host-resources-collapsed"
          accessibilityRole="button"
          accessibilityLabel={`多机资源，${badgeText}，${peakText}，每${resources.intervalSec}秒刷新，点击展开`}
          accessibilityState={{ expanded: false }}
          onPress={() => { resources.setCollapsed(false); }}
          onLayout={onLayout as any}
          style={{
            flexDirection: "row",
            alignItems: "center",
            minHeight: 36,
            paddingHorizontal: 7,
            paddingVertical: 6,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text testID="host-resources-collapsed-title" numberOfLines={1} style={[{ flexShrink: 0, fontSize: compactFont, fontWeight: "600", color: theme.colors.foreground, marginRight: 3 }, NUMERIC]}>主机资源</Text>
          <View style={{ borderRadius: 999, paddingHorizontal: 3, paddingVertical: 1, backgroundColor: theme.colors.surface1, marginRight: 3, flexShrink: 0 }}>
            <Text numberOfLines={1} style={[{ fontSize: compactFont, fontWeight: "600", color: theme.colors.accent }, NUMERIC]}>{badgeText}</Text>
          </View>
          <Text testID="host-resources-collapsed-peak" numberOfLines={1} style={[{ flexShrink: 0, fontSize: compactFont, color: theme.colors.foregroundMuted, marginRight: 3 }, NUMERIC]}>
            {peakDisplay}
          </Text>
          <View style={{ flexGrow: 1, minWidth: 2 }} />
          <Text numberOfLines={1} style={[{ flexShrink: 0, fontSize: compactFont, color: theme.colors.foregroundMuted, marginRight: 3 }, NUMERIC]}>{`${resources.intervalSec}s`}</Text>
          <Text numberOfLines={1} style={{ flexShrink: 0, fontSize: compactFont, color: theme.colors.foregroundMuted }}>▾</Text>
        </Pressable>
      );
    }
    return (
      <Pressable
        testID="host-resources-collapsed"
        accessibilityRole="button"
        accessibilityLabel={`多机资源，${badgeText}，${peakText}，每${resources.intervalSec}秒刷新，点击展开`}
        accessibilityState={{ expanded: false }}
        onPress={() => { resources.setCollapsed(false); }}
        onLayout={onLayout as any}
        style={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: compact ? 40 : 36,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
        }}
      >
        <Text testID="host-resources-collapsed-title" numberOfLines={1} style={{ flexShrink: 0, fontSize: fonts.base, fontWeight: "600", color: theme.colors.foreground, marginRight: 6 }}>多机资源</Text>
        <View style={{ borderRadius: 999, paddingHorizontal: 6, paddingVertical: 1, backgroundColor: theme.colors.surface1, marginRight: 6, flexShrink: 0 }}>
          <Text style={[{ fontSize: fonts.sm, fontWeight: "600", color: theme.colors.accent }, NUMERIC]}>{badgeText}</Text>
        </View>
        <Text testID="host-resources-collapsed-peak" numberOfLines={1} style={[{ flexGrow: 1, flexShrink: 1, minWidth: 0, fontSize: fonts.sm, color: theme.colors.foregroundMuted, marginRight: 6 }, NUMERIC]}>
          {peakText}
        </Text>
        <Text numberOfLines={1} style={[{ flexShrink: 0, fontSize: fonts.sm, color: theme.colors.foregroundMuted, marginRight: 5 }, NUMERIC]}>{`${resources.intervalSec}s`}</Text>
        <Text style={{ flexShrink: 0, fontSize: fonts.sm, color: theme.colors.foregroundMuted }}>▾</Text>
      </Pressable>
    );
  }

  return (
    <View
      testID="host-resources-card"
      onLayout={onLayout as any}
      style={{
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        paddingHorizontal: pcCompact ? 7 : compact ? 8 : 9,
        paddingVertical: 7,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", marginBottom: pcCompact ? 4 : 5 }}>
        <Pressable
          testID="host-resources-title"
          accessibilityRole="button"
          accessibilityLabel={pcCompact ? headerFullLabel : "查看跨主机实时资源详情"}
          onPress={openDetail}
          style={{ flexDirection: "row", alignItems: "center", flexGrow: 1, flexShrink: 1, minWidth: 0, minHeight: 32 }}
        >
          <Text testID="host-resources-header-title" numberOfLines={1} style={[{ flexShrink: 0, fontSize: pcCompact ? compactFont : fonts.base, fontWeight: "600", color: theme.colors.foreground, marginRight: pcCompact ? 3 : 6 }, NUMERIC]}>{pcCompact ? "主机资源" : "多机资源"}</Text>
          <View style={{ borderRadius: 999, paddingHorizontal: pcCompact ? 3 : 6, paddingVertical: 1, backgroundColor: theme.colors.surface1, marginRight: pcCompact ? 3 : 6, flexShrink: 0 }}>
            <Text testID="host-resources-header-badge" numberOfLines={1} style={[{ fontSize: pcCompact ? compactFont : fonts.sm, fontWeight: "600", color: theme.colors.accent }, NUMERIC]}>{badgeText}</Text>
          </View>
          <Text
            testID="host-resources-header-refresh"
            accessibilityLabel={`每${resources.intervalSec}秒自动刷新`}
            numberOfLines={1}
            style={[{ flexShrink: 0, fontSize: pcCompact ? compactFont : fonts.sm, color: theme.colors.foregroundMuted }, NUMERIC]}
          >
            {pcCompact ? (pcUltra ? `${resources.intervalSec}s` : `每${resources.intervalSec}s`) : `每${resources.intervalSec}s刷新`}
          </Text>
        </Pressable>
        <Pressable
          testID="host-resources-detail"
          accessibilityRole="button"
          accessibilityLabel="详情"
          onPress={openDetail}
          style={{ minWidth: pcCompact ? 30 : 34, minHeight: 32, paddingHorizontal: pcCompact ? 2 : 4, alignItems: "center", justifyContent: "center", flexShrink: 0 }}
        >
          <Text numberOfLines={1} style={{ fontSize: pcCompact ? compactFont : fonts.sm, fontWeight: "600", color: theme.colors.accent }}>详情</Text>
        </Pressable>
        <Pressable
          testID="host-resources-collapse"
          accessibilityRole="button"
          accessibilityLabel="收起多机资源"
          accessibilityState={{ expanded: true }}
          onPress={() => { resources.setCollapsed(true); }}
          style={{ minWidth: pcCompact ? 26 : 30, minHeight: 32, alignItems: "center", justifyContent: "center", flexShrink: 0 }}
        >
          <Text numberOfLines={1} style={{ fontSize: pcCompact ? compactFont : fonts.base, color: theme.colors.foregroundMuted }}>▴</Text>
        </Pressable>
      </View>
      {resources.hosts.map((view) => (
        <HostRow key={view.serverId} view={view} theme={theme} fonts={fonts} pcCompact={pcCompact} pcUltra={pcUltra} showUsed={pcShowUsed} onPress={openDetail} />
      ))}
    </View>
  );
}

function DetailMetric({
  label,
  value,
  fillPercent,
  barTestID,
  trackColor,
  fillColor,
  theme,
  fonts,
}: {
  label: string;
  value: string;
  fillPercent: number;
  barTestID: string;
  trackColor: string;
  fillColor: string;
  theme: PluginTheme;
  fonts: FontScale;
}) {
  return (
    <View style={{ marginTop: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
        <Text style={{ fontSize: fonts.sm, fontWeight: "600", color: theme.colors.foregroundMuted, marginRight: 8 }}>{label}</Text>
        <Text style={[{ fontSize: fonts.sm, color: theme.colors.foreground, flexShrink: 1, textAlign: "right" }, NUMERIC]}>{value}</Text>
      </View>
      <View style={{ height: 7, borderRadius: 3.5, overflow: "hidden", backgroundColor: trackColor }}>
        <View testID={barTestID} style={{ height: 7, width: `${clampPercent(fillPercent)}%`, borderRadius: 3.5, backgroundColor: fillColor }} />
      </View>
    </View>
  );
}

function DetailHostCard({ view, theme, fonts }: { view: HostResourcesView; theme: PluginTheme; fonts: FontScale }) {
  const badge = viewBadge(theme, view);
  const ready = view.status === "ready" && Boolean(view.snapshot);
  const snapshot = ready ? (view.snapshot as HostResourcesSnapshot) : null;
  const stateInfo = notReadyInfo(theme, view.status);
  const cpuReady = snapshot ? isCpuAvailable(snapshot) : false;
  const cpuPercent = snapshot && cpuReady ? clampPercent(snapshot.cpuPercent as number) : 0;
  const memPercent = snapshot ? clampPercent(snapshot.memPercent) : 0;
  return (
    <View
      testID={`host-resources-detail-host-${view.serverId}`}
      style={{
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        paddingHorizontal: 12,
        paddingVertical: 15,
        marginBottom: 12,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
        <Text numberOfLines={1} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, fontSize: fonts.base, fontWeight: "600", color: theme.colors.foreground, marginRight: 8 }}>
          {view.label}
        </Text>
        <View style={{ borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, backgroundColor: theme.colors.surface2, flexShrink: 0 }}>
          <Text style={[{ fontSize: fonts.sm, fontWeight: "600", color: badge.color }, NUMERIC]}>{badge.label}</Text>
        </View>
      </View>
      {snapshot ? (
        <>
          <DetailMetric
            label="CPU"
            value={detailCpuValue(snapshot)}
            fillPercent={cpuReady ? cpuPercent : 0}
            barTestID="host-resources-detail-bar-cpu"
            trackColor={theme.colors.border}
            fillColor={cpuReady ? severityColor(theme, cpuPercent) : theme.colors.foregroundMuted}
            theme={theme}
            fonts={fonts}
          />
          <DetailMetric
            label="内存"
            value={detailMemValue(snapshot)}
            fillPercent={memPercent}
            barTestID="host-resources-detail-bar-mem"
            trackColor={theme.colors.border}
            fillColor={severityColor(theme, memPercent)}
            theme={theme}
            fonts={fonts}
          />
        </>
      ) : (
        <Text style={{ fontSize: fonts.sm, color: theme.colors.foregroundMuted, marginTop: 4 }}>{`${stateInfo.label} · ${view.status === "offline" ? "等待主机重新连接" : "将在下次刷新时重试"}`}</Text>
      )}
    </View>
  );
}

export function HostResourcesDetailPopover({ theme, layout }: PluginPopoverProps) {
  const resources = useHostResources();
  const fonts = useMemo(() => fontScale(theme), [theme]);
  const compact = Boolean(layout?.compact);
  const updatedText = resources.lastUpdatedAt !== null ? "刚刚更新" : "等待首次更新";
  const subtitle = `每 ${resources.intervalSec}s 自动刷新 · ${updatedText} · 纯内存只读采集`;

  return (
    <View testID="host-resources-popover" style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          flexShrink: 0,
          paddingHorizontal: compact ? 12 : 14,
          paddingTop: compact ? 6 : 12,
          paddingBottom: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        }}
      >
        <Text style={{ fontSize: fonts.base, fontWeight: "700", color: theme.colors.foreground }}>跨主机实时资源</Text>
        <Text style={[{ fontSize: fonts.sm, color: theme.colors.foregroundMuted, marginTop: 3 }, NUMERIC]}>{subtitle}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", marginTop: 8 }}>
          {resources.intervalOptions.map((seconds) => {
            const active = resources.intervalSec === seconds;
            return (
              <Pressable
                key={seconds}
                testID={`host-resources-interval-${seconds}`}
                accessibilityRole="button"
                accessibilityLabel={`刷新间隔 ${seconds}s`}
                accessibilityState={{ selected: active }}
                onPress={() => { resources.setIntervalSec(seconds); }}
                style={{
                  minHeight: 36,
                  minWidth: 40,
                  paddingHorizontal: 9,
                  paddingVertical: 6,
                  borderRadius: 8,
                  borderWidth: 1,
                  marginRight: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
                }}
              >
                <Text style={[{ fontSize: fonts.sm, fontWeight: "600", color: active ? theme.colors.accentForeground : theme.colors.foreground }, NUMERIC]}>{`${seconds}s`}</Text>
              </Pressable>
            );
          })}
          <Pressable
            testID="host-resources-refresh"
            accessibilityRole="button"
            accessibilityLabel="立即刷新"
            onPress={() => { void resources.refreshNow(); }}
            style={{
              minHeight: 36,
              paddingHorizontal: 11,
              paddingVertical: 6,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              alignItems: "center",
              justifyContent: "center",
              opacity: resources.refreshing ? 0.7 : 1,
            }}
          >
            <Text style={{ fontSize: fonts.sm, fontWeight: "600", color: theme.colors.accent }}>立即刷新</Text>
          </Pressable>
        </View>
      </View>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: compact ? 10 : 12, paddingTop: 10, paddingBottom: 20 }}
      >
        {resources.hosts.length === 0 ? (
          <Text style={{ fontSize: fonts.sm, color: theme.colors.foregroundMuted }}>暂无已配置主机</Text>
        ) : (
          resources.hosts.map((view) => (
            <DetailHostCard key={view.serverId} view={view} theme={theme} fonts={fonts} />
          ))
        )}
      </ScrollView>
    </View>
  );
}
