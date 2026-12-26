import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import type { HostResourceCapacityState, HostResourcesSnapshot } from "../shared/host-resources.ts";
import type { HostResourcesHostStatus, HostResourcesView } from "./host-resources-store.ts";
import { useHostResources } from "./use-host-resources.ts";

/**
 * R144 scheme A — multi-host CPU / memory monitor UI (React Native cross-platform).
 * Sidebar compact overview (expanded / collapsed) + detail popover/bottom sheet.
 * No DOM/HTML, no CSS strings, every color from theme.colors, typography from theme.fontSize,
 * numeric spans use tabular figures. The detail body follows the Paseo 0.22.4 popover/sheet
 * contract: root View flex:1/minHeight:0 + fixed Header + single host ScrollView flex:1.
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

function severityColor(theme: PluginTheme, percent: number): string {
  if (percent >= 85) return theme.colors.statusDanger;
  if (percent >= 70) return theme.colors.statusWarning;
  return theme.colors.foregroundMuted;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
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
  return `${snapshot.cpuUsedCores.toFixed(1)}/${formatCoresTotal(snapshot.cpuCores)}核`;
}

function rowMemUsed(snapshot: HostResourcesSnapshot): string {
  return `${formatUsedG(snapshot.usedMemMB)}/${formatMemoryTotalG(snapshot.totalMemMB)}`;
}

function detailCpuValue(snapshot: HostResourcesSnapshot): string {
  if (!snapshot.cpuReady) return `采样中… · 共 ${formatCoresTotal(snapshot.cpuCores)} 核`;
  return `${clampPercent(snapshot.cpuPercent)}% · 已用 ${snapshot.cpuUsedCores.toFixed(1)} 核 / 共 ${formatCoresTotal(snapshot.cpuCores)} 核`;
}

function detailMemValue(snapshot: HostResourcesSnapshot): string {
  return `${clampPercent(snapshot.memPercent)}% · 已用 ${formatUsedG(snapshot.usedMemMB)} GB / 共 ${(Math.max(0, snapshot.totalMemMB) / 1024).toFixed(1)} GB`;
}

function HostRow({
  view,
  theme,
  fonts,
  onPress,
}: {
  view: HostResourcesView;
  theme: PluginTheme;
  fonts: FontScale;
  onPress: () => void;
}) {
  const ready = view.status === "ready" && Boolean(view.snapshot);
  const snapshot = ready ? (view.snapshot as HostResourcesSnapshot) : null;
  const cpuPercent = snapshot ? clampPercent(snapshot.cpuPercent) : 0;
  const memPercent = snapshot ? clampPercent(snapshot.memPercent) : 0;
  const stateInfo = notReadyInfo(theme, view.status);
  const label = snapshot
    ? `${view.label}，CPU ${cpuPercent}%，${rowCpuUsed(snapshot)}，内存 ${memPercent}%，${rowMemUsed(snapshot)}`
    : `${view.label}，${stateInfo.label}`;
  return (
    <Pressable
      testID={`host-resources-row-${view.serverId}`}
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: 22,
        paddingVertical: 1,
      }}
    >
      <View
        style={{
          width: 6,
          height: 6,
          borderRadius: 3,
          flexShrink: 0,
          marginRight: 4,
          backgroundColor: ready ? severityColor(theme, Math.max(cpuPercent, memPercent)) : theme.colors.foregroundMuted,
        }}
      />
      <Text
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
            <View style={{ width: 22, height: 4, borderRadius: 2, overflow: "hidden", backgroundColor: theme.colors.border, marginRight: 3 }}>
              <View
                testID="host-resources-row-cpu-fill"
                style={{ height: 4, width: `${cpuPercent}%`, borderRadius: 2, backgroundColor: severityColor(theme, cpuPercent) }}
              />
            </View>
            <Text style={[{ fontSize: fonts.sm, color: theme.colors.foreground, marginRight: 3 }, NUMERIC]}>{`${cpuPercent}%`}</Text>
            <Text style={[{ fontSize: fonts.sm, color: theme.colors.foregroundMuted }, NUMERIC]}>{rowCpuUsed(snapshot)}</Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
            <View style={{ width: 22, height: 4, borderRadius: 2, overflow: "hidden", backgroundColor: theme.colors.border, marginRight: 3 }}>
              <View
                testID="host-resources-row-mem-fill"
                style={{ height: 4, width: `${memPercent}%`, borderRadius: 2, backgroundColor: severityColor(theme, memPercent) }}
              />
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
  const openDetail = () => { openPopover(HostResourcesDetailPopover); };
  const badgeText = `${resources.onlineCount} 在线`;
  const hasPeak = resources.peakCpuPercent !== null && resources.peakMemPercent !== null;
  const peakText = hasPeak
    ? `峰值 CPU ${resources.peakCpuPercent}% · 内存 ${resources.peakMemPercent}%`
    : "峰值 CPU — · 内存 —";

  if (resources.collapsed) {
    return (
      <Pressable
        testID="host-resources-collapsed"
        accessibilityRole="button"
        accessibilityLabel={`多机资源，${badgeText}，${peakText}，每${resources.intervalSec}秒刷新，点击展开`}
        accessibilityState={{ expanded: false }}
        onPress={() => { resources.setCollapsed(false); }}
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
        <Text numberOfLines={1} style={{ flexShrink: 0, fontSize: fonts.base, fontWeight: "600", color: theme.colors.foreground, marginRight: 6 }}>多机资源</Text>
        <View style={{ borderRadius: 999, paddingHorizontal: 6, paddingVertical: 1, backgroundColor: theme.colors.surface1, marginRight: 6 }}>
          <Text style={[{ fontSize: fonts.sm, fontWeight: "600", color: theme.colors.accent }, NUMERIC]}>{badgeText}</Text>
        </View>
        <Text numberOfLines={1} style={[{ flexGrow: 1, flexShrink: 1, minWidth: 0, fontSize: fonts.sm, color: theme.colors.foregroundMuted, marginRight: 6 }, NUMERIC]}>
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
      style={{
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        paddingHorizontal: compact ? 8 : 9,
        paddingVertical: 7,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 5 }}>
        <Pressable
          testID="host-resources-title"
          accessibilityRole="button"
          accessibilityLabel="查看跨主机实时资源详情"
          onPress={openDetail}
          style={{ flexDirection: "row", alignItems: "center", flexGrow: 1, flexShrink: 1, minWidth: 0, minHeight: 32 }}
        >
          <Text numberOfLines={1} style={{ fontSize: fonts.base, fontWeight: "600", color: theme.colors.foreground, marginRight: 6 }}>多机资源</Text>
          <View style={{ borderRadius: 999, paddingHorizontal: 6, paddingVertical: 1, backgroundColor: theme.colors.surface1, marginRight: 6 }}>
            <Text style={[{ fontSize: fonts.sm, fontWeight: "600", color: theme.colors.accent }, NUMERIC]}>{badgeText}</Text>
          </View>
          <Text numberOfLines={1} style={[{ flexShrink: 1, minWidth: 0, fontSize: fonts.sm, color: theme.colors.foregroundMuted }, NUMERIC]}>
            {`每${resources.intervalSec}s刷新`}
          </Text>
        </Pressable>
        <Pressable
          testID="host-resources-detail"
          accessibilityRole="button"
          accessibilityLabel="详情"
          onPress={openDetail}
          style={{ minWidth: 34, minHeight: 32, paddingHorizontal: 4, alignItems: "center", justifyContent: "center" }}
        >
          <Text style={{ fontSize: fonts.sm, fontWeight: "600", color: theme.colors.accent }}>详情</Text>
        </Pressable>
        <Pressable
          testID="host-resources-collapse"
          accessibilityRole="button"
          accessibilityLabel="收起多机资源"
          accessibilityState={{ expanded: true }}
          onPress={() => { resources.setCollapsed(true); }}
          style={{ minWidth: 30, minHeight: 32, alignItems: "center", justifyContent: "center" }}
        >
          <Text style={{ fontSize: fonts.base, color: theme.colors.foregroundMuted }}>▴</Text>
        </Pressable>
      </View>
      {resources.hosts.map((view) => (
        <HostRow key={view.serverId} view={view} theme={theme} fonts={fonts} onPress={openDetail} />
      ))}
    </View>
  );
}

function DetailMetric({
  label,
  value,
  percent,
  fillPercent,
  barTestID,
  trackColor,
  fillColor,
  theme,
  fonts,
}: {
  label: string;
  value: string;
  percent: number;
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
  const cpuPercent = snapshot ? clampPercent(snapshot.cpuPercent) : 0;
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
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: ready ? 4 : 4 }}>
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
            percent={cpuPercent}
            fillPercent={snapshot.cpuReady ? cpuPercent : 0}
            barTestID="host-resources-detail-bar-cpu"
            trackColor={theme.colors.border}
            fillColor={snapshot.cpuReady ? severityColor(theme, cpuPercent) : theme.colors.foregroundMuted}
            theme={theme}
            fonts={fonts}
          />
          <DetailMetric
            label="内存"
            value={detailMemValue(snapshot)}
            percent={memPercent}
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
