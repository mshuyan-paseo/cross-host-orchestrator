import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import type { HostResourceCapacityState, HostResourcesSnapshot } from "../shared/host-resources.ts";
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
  shortHostNames,
  type HostSummaryChipModel,
} from "./host-resources-format.ts";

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

/** Detail popover progress bars keep the semantic green / amber / red tiers. */
function severityColor(theme: PluginTheme, percent: number): string {
  if (percent >= 85) return theme.colors.statusDanger;
  if (percent >= 65) return theme.colors.statusWarning;
  return theme.colors.statusSuccess;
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

export function HostResourcesSidebarItem({ theme, openPopover }: PluginSidebarItemProps) {
  const resources = useHostResources();
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const onLayout = useCallback((event: { nativeEvent?: { layout?: { width?: number } } }) => {
    const width = Number(event?.nativeEvent?.layout?.width);
    if (Number.isFinite(width) && width > 0) {
      setMeasuredWidth((previous) => (previous !== null && Math.abs(previous - width) < 0.5 ? previous : width));
    }
  }, []);
  const effectiveWidth = measuredWidth !== null ? measuredWidth : PC_DEFAULT_MEASURED_WIDTH;
  const showExactValues = effectiveWidth >= PC_WIDE_USED_VALUES_MIN_WIDTH;
  const rowFont = effectiveWidth < 260 ? 10.5 : 11;
  const shortNames = useMemo(() => shortHostNames(resources.hosts.map((host) => host.label)), [resources.hosts]);
  const hosts = resources.hosts;
  // R148-r2 X-01/X-03: build deterministic chip models from each host's real CPU/memory text and
  // let the pure budget planner choose density and, only when necessary, a prefix + compact +K
  // badge. All hosts remain fully rendered in the expanded area regardless of summary truncation.
  const summaryChips: HostSummaryChipModel[] = hosts.map((view, index) => {
    const snapshot = view.status === "ready" && view.snapshot ? view.snapshot : null;
    const cpuPercent = snapshot ? readyCpuPercent(snapshot) : null;
    const memPercent = snapshot ? readyMemPercent(snapshot) : null;
    return {
      shortName: shortNames[index] ?? view.label.slice(0, 1),
      cpuText: formatMetricPercent(cpuPercent),
      memText: formatMetricPercent(memPercent),
    };
  });
  const summaryLayout = planHostSummaryLayout(summaryChips, effectiveWidth);
  const summaryFont = summaryLayout.fontSize;
  const summaryDot = summaryLayout.dotSize;
  const hiddenSummaryCount = summaryLayout.hiddenCount;
  const collapsed = resources.collapsed;
  const intervalSec = resources.intervalSec;
  const onlineCount = resources.onlineCount;
  const hostSummarySemantics = hosts.map((view) => hostFullLabel(view)).join("；");
  const hiddenSemantics = hiddenSummaryCount > 0 ? `，另有 ${hiddenSummaryCount} 台见展开明细` : "";
  const summaryLabel = `多机资源，${onlineCount} 台在线，共 ${hosts.length} 台主机，每${intervalSec}秒刷新，${collapsed ? "已收起，点击展开" : "已展开，点击收起"}${hiddenSemantics}${hostSummarySemantics ? `；${hostSummarySemantics}` : ""}`;
  const openDetail = () => { openPopover(HostResourcesDetailPopover); };
  return (
    <View
      testID="host-resources-bar"
      onLayout={onLayout as any}
      style={{
        width: "100%",
        alignSelf: "stretch",
        backgroundColor: "transparent",
        borderWidth: 0,
        paddingHorizontal: 0,
        paddingVertical: 0,
      }}
    >
      <Pressable
        testID="host-resources-summary"
        accessibilityRole="button"
        accessibilityLabel={summaryLabel}
        accessibilityState={{ expanded: collapsed === false }}
        aria-expanded={collapsed === false}
        onPress={() => { resources.setCollapsed(!collapsed); }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          width: "100%",
          minHeight: 24,
          paddingHorizontal: 0,
          paddingVertical: 4,
          margin: 0,
          backgroundColor: "transparent",
        }}
      >
        {hosts.length === 0 ? (
          <Text style={{ fontSize: summaryFont, color: theme.colors.foregroundMuted }}>—</Text>
        ) : hosts.slice(0, summaryLayout.shownCount).map((view, index) => (
          <SummaryHostChip
            key={view.serverId}
            view={view}
            theme={theme}
            shortName={summaryLayout.shown[index]?.shortName ?? summaryChips[index]?.shortName ?? view.label.slice(0, 1)}
            fontSize={summaryFont}
            dotSize={summaryDot}
          />
        ))}
        {summaryLayout.overflowText ? (
          <Text
            testID="host-resources-summary-overflow"
            style={[{ flexShrink: 0, fontSize: summaryFont, fontWeight: "600", color: theme.colors.accent, marginLeft: 1 }, NUMERIC]}
          >
            {summaryLayout.overflowText}
          </Text>
        ) : null}
      </Pressable>
      {!collapsed ? (
        <Pressable
          testID="host-resources-detail-area"
          accessibilityRole="button"
          accessibilityLabel={`跨主机实时资源明细，${onlineCount} 台在线，点击任意位置打开详情弹层`}
          onPress={openDetail}
          style={{
            width: "100%",
            backgroundColor: "transparent",
            borderWidth: 0,
            paddingHorizontal: 0,
            paddingTop: 1,
            paddingBottom: 2,
            margin: 0,
          }}
        >
          {hosts.map((view) => (
            <ExpandedHostRow
              key={view.serverId}
              view={view}
              theme={theme}
              fontSize={rowFont}
              showExactValues={showExactValues}
            />
          ))}
        </Pressable>
      ) : null}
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

/* ------------------------------------------------------------------------------------------- */
/* R151 — thin rendering of the server's single-source orchestrator view + scheduler control.   */
/* ------------------------------------------------------------------------------------------- */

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

function OrchestratorStatusBar({ resources, theme, fonts }: { resources: ReturnType<typeof useHostResources>; theme: PluginTheme; fonts: FontScale }) {
  const view = resources.orchestratorView;
  if (!view) return null;
  const paused = view.doorbellPaused;
  const pending = resources.orchestratorControlPending;
  const label = paused ? "恢复唤醒" : "暂停唤醒";
  return (
    <View
      testID="host-resources-orchestrator-bar"
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        backgroundColor: theme.colors.surface1,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 7,
      }}
    >
      <Text
        testID="host-resources-orchestrator-summary"
        style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, marginRight: 8, fontSize: fonts.sm, fontWeight: "600", color: theme.colors.foreground }}
      >
        {view.summaryLine}
      </Text>
      <Pressable
        testID="host-resources-pause-toggle"
        accessibilityRole="button"
        accessibilityLabel={label}
        disabled={pending}
        onPress={() => { void resources.setSchedulerPaused(!paused); }}
        style={{
          flexShrink: 0,
          minHeight: 32,
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: paused ? theme.colors.accent : theme.colors.border,
          backgroundColor: "transparent",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 4,
          opacity: pending ? 0.6 : 1,
        }}
      >
        <Icon
          name={paused ? "Play" : "Pause"}
          size={fonts.sm + 2}
          color={paused ? theme.colors.accent : theme.colors.foreground}
        />
        <Text style={{ fontSize: fonts.sm, fontWeight: "600", color: paused ? theme.colors.accent : theme.colors.foreground }}>{label}</Text>
      </Pressable>
    </View>
  );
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
        paddingVertical: 8,
        marginBottom: 10,
      }}
    >
      <Text style={{ fontSize: fonts.sm, fontWeight: "700", color: theme.colors.foregroundMuted, marginBottom: 4 }}>等待空位</Text>
      {doorbells.map((bell) => (
        <View
          key={`${bell.controllerAgentId}:${bell.waitKey}`}
          testID={`host-resources-doorbell-${bell.waitKey}`}
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 3 }}
        >
          <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, marginRight: 8 }}>
            <Text numberOfLines={1} style={{ fontSize: fonts.sm, fontWeight: "600", color: theme.colors.foreground }}>{bell.label || bell.waitKey}</Text>
            <Text numberOfLines={1} style={{ fontSize: fonts.sm, color: theme.colors.foregroundMuted }}>{bell.filterSummary}{bell.controllerTitle ? ` · ${bell.controllerTitle}` : ""}</Text>
          </View>
          <Pressable
            testID={`host-resources-doorbell-cancel-${bell.waitKey}`}
            accessibilityRole="button"
            accessibilityLabel={`取消等待 ${bell.label || bell.waitKey}`}
            disabled={pending}
            onPress={() => { void resources.cancelDoorbell(bell.controllerAgentId, bell.waitKey); }}
            style={{
              flexShrink: 0,
              minHeight: 32,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              alignItems: "center",
              justifyContent: "center",
              opacity: pending ? 0.6 : 1,
            }}
          >
            <Text style={{ fontSize: fonts.sm, fontWeight: "600", color: theme.colors.foreground }}>取消</Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
}

function OrchestratorHostCard({ host, theme, fonts }: { host: OrchestratorHostView; theme: PluginTheme; fonts: FontScale }) {
  const color = statusToneColor(theme, host.statusTone);
  const cpuKnown = host.online && host.cpuReady && typeof host.cpuPercent === "number";
  const cpuPercent = cpuKnown ? clampPercent(host.cpuPercent as number) : 0;
  const cpuUsedKnown = typeof host.cpuUsedCores === "number" && Number.isFinite(host.cpuUsedCores) && host.cpuUsedCores >= 0;
  const cpuValue = !host.online
    ? host.statusText
    : cpuKnown
      ? `${cpuPercent}% · 已用 ${cpuUsedKnown ? `${(host.cpuUsedCores as number).toFixed(1)} 核` : "—"} / 共 ${formatCoresTotal(typeof host.cpuCores === "number" ? host.cpuCores : 0)} 核`
      : GPU_SAMPLING_TEXT;
  const memKnown = host.online && typeof host.memPercent === "number";
  const memPercent = memKnown ? clampPercent(host.memPercent as number) : 0;
  const memUsed = typeof host.memUsedGB === "number" && Number.isFinite(host.memUsedGB) ? host.memUsedGB : null;
  const memTotal = typeof host.memTotalGB === "number" && Number.isFinite(host.memTotalGB) ? host.memTotalGB : null;
  const memValue = memKnown
    ? `${memPercent}% · 已用 ${memUsed !== null ? `${memUsed.toFixed(1)} GB` : "—"} / 共 ${memTotal !== null ? `${memTotal.toFixed(1)} GB` : "—"}`
    : GPU_SAMPLING_TEXT;
  return (
    <View
      testID={`host-resources-detail-host-${host.serverId}`}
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
          {host.label}
        </Text>
        <View style={{ borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, backgroundColor: theme.colors.surface2, flexShrink: 0 }}>
          <Text testID={`host-resources-status-${host.serverId}`} style={[{ fontSize: fonts.sm, fontWeight: "600", color }, NUMERIC]}>{host.statusText}</Text>
        </View>
      </View>
      {host.online ? (
        <>
          <DetailMetric
            label="CPU"
            value={cpuValue}
            fillPercent={cpuKnown ? cpuPercent : 0}
            barTestID="host-resources-detail-bar-cpu"
            trackColor={theme.colors.border}
            fillColor={cpuKnown ? severityColor(theme, cpuPercent) : theme.colors.foregroundMuted}
            theme={theme}
            fonts={fonts}
          />
          <DetailMetric
            label="内存"
            value={memValue}
            fillPercent={memKnown ? memPercent : 0}
            barTestID="host-resources-detail-bar-mem"
            trackColor={theme.colors.border}
            fillColor={memKnown ? severityColor(theme, memPercent) : theme.colors.foregroundMuted}
            theme={theme}
            fonts={fonts}
          />
        </>
      ) : (
        <Text style={{ fontSize: fonts.sm, color: theme.colors.foregroundMuted, marginTop: 4 }}>{`${host.statusText} · 等待主机重新连接`}</Text>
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
  const view = resources.orchestratorView;
  // R151: opening the popover (or any background poll completing) refreshes the single-source
  // get-orchestrator-view; old/erroring endpoints simply leave view null and keep the fallback.
  useEffect(() => {
    void resources.refreshOrchestratorView();
  }, [resources.lastUpdatedAt]);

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
                accessibilityState={{ selected: active === true }}
                aria-selected={active === true}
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
            onPress={() => { void resources.refreshNow(); void resources.refreshOrchestratorView(); }}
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
      {view ? (
        <View style={{ flexShrink: 0, paddingHorizontal: compact ? 10 : 12, paddingTop: 8, paddingBottom: 2 }}>
          <OrchestratorStatusBar resources={resources} theme={theme} fonts={fonts} />
        </View>
      ) : null}
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: compact ? 10 : 12, paddingTop: 10, paddingBottom: 20 }}
      >
        {view ? (
          <>
            <OrchestratorWaitingBlock resources={resources} doorbells={view.doorbells} theme={theme} fonts={fonts} />
            {view.hosts.length === 0 ? (
              <Text style={{ fontSize: fonts.sm, color: theme.colors.foregroundMuted }}>暂无已配置主机</Text>
            ) : (
              view.hosts.map((host) => (
                <OrchestratorHostCard key={host.serverId} host={host} theme={theme} fonts={fonts} />
              ))
            )}
          </>
        ) : resources.hosts.length === 0 ? (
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
