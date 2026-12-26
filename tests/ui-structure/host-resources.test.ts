/**
 * R148 integrated resource-bar UI runtime structure + shared-state contracts.
 * Renders the REAL sidebar item / popover through the standard host doubles.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h, Fragment } from "react";
import { act } from "react-test-renderer";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { AppState } from "../../scripts/ui-structure/rn-mock.tsx";
import { HostResourcesSidebarItem, HostResourcesDetailPopover } from "../../client/host-resources.tsx";
import { useHostResources } from "../../client/use-host-resources.ts";
import { registerHostResourcesExecutor, getHostResourcesPoolEntries } from "../../client/host-resources-pool.ts";
import { resetSharedHostResourcesRuntime, getSharedHostResourcesRuntime } from "../../client/host-resources-store.ts";
import contribute from "../../index.client.tsx";
import type { HostResourcesSnapshot } from "../../shared/host-resources.ts";

const theme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#fafafa",
    surface2: "#f4f4f5",
    surface3: "#e4e4e7",
    border: "#e4e4e7",
    foreground: "#1a1a1e",
    foregroundMuted: "#71717a",
    accent: "#20744A",
    accentForeground: "#ffffff",
    statusSuccess: "#20744A",
    statusWarning: "#d4a44a",
    statusDanger: "#b04138",
  },
  fontSize: { sm: 12, base: 14, lg: 16, xl: 18, "2xl": 20, "3xl": 24, "4xl": 30, content: 14, code: 12 },
};
const darkTheme = {
  colors: {
    ...theme.colors,
    surface0: "#0b0b0e",
    surface1: "#131318",
    surface2: "#1b1b22",
    surface3: "#2a2a33",
    foreground: "#f4f4f5",
    foregroundMuted: "#a1a1aa",
    border: "#27272a",
    statusWarning: "#fbbf24",
    statusDanger: "#f87171",
  },
  fontSize: theme.fontSize,
};
const layout = { compact: false, platform: "web" as const };
const host = { id: "srv-a", label: "公司-笔记本" };

function snapshot(serverId: string, overrides: Record<string, unknown> = {}): HostResourcesSnapshot {
  return {
    serverId,
    hostname: `${serverId}-host`,
    platform: "win32",
    cpuCores: 8,
    cpuUsageRatio: 0.32,
    cpuUsedCores: 2.6,
    cpuPercent: 32,
    cpuReady: true,
    totalMemMB: 32768,
    availMemMB: 15401,
    usedMemMB: 17367,
    memUsageRatio: 0.53,
    memPercent: 53,
    containerCapped: false,
    capacityState: "open",
    sampledAt: 1_000,
    ...overrides,
  };
}

function resetR144Globals() {
  resetSharedHostResourcesRuntime(globalThis as any);
  delete (globalThis as any)[Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-pool.v1")];
  resetHarness();
  AppState.__reset();
}

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setImmediate(resolve));
    });
  }
}

function textOf(node: any): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
}

function flattenStyle(style: any): Record<string, any> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  return style && typeof style === "object" ? style : {};
}

function nodesByTestID(renderer: any, testID: string) {
  return renderer.root.findAll((node: any) => typeof node.type === "string" && node.props?.testID === testID);
}

function textByTestID(renderer: any, testID: string): string {
  const nodes = nodesByTestID(renderer, testID);
  assert.ok(nodes.length >= 1, `expected at least one node with testID ${testID}`);
  return textOf(nodes[0].children).replace(/\s+/g, " ").trim();
}

function fourHosts() {
  harness.hosts = [
    { serverId: "srv-a", label: "公司-笔记本", status: "online" },
    { serverId: "srv-b", label: "公司-pc", status: "online" },
    { serverId: "srv-c", label: "家里-pc", status: "online" },
    { serverId: "srv-d", label: "公司-pc-cage", status: "offline" },
  ];
  const reg = (serverId: string, snap: any) => registerHostResourcesExecutor(async () => snap, globalThis as any).setServerId(serverId);
  reg("srv-a", snapshot("srv-a", { cpuPercent: 32, cpuUsageRatio: 0.32, cpuUsedCores: 2.6, memPercent: 53, memUsageRatio: 0.53, usedMemMB: 17367, availMemMB: 15401 }));
  reg("srv-b", snapshot("srv-b", { cpuCores: 16, cpuPercent: 72, cpuUsageRatio: 0.72, cpuUsedCores: 11.5, memPercent: 64, memUsageRatio: 0.64, totalMemMB: 65536, usedMemMB: 41943, availMemMB: 23593, capacityState: "cruise" }));
  reg("srv-c", snapshot("srv-c", { cpuCores: 8, cpuPercent: 41, cpuUsageRatio: 0.41, cpuUsedCores: 3.3, memPercent: 88, memUsageRatio: 0.88, totalMemMB: 16384, usedMemMB: 14418, availMemMB: 1966, capacityState: "full" }));
}

function barProps(opened: unknown[] = []) {
  return {
    theme,
    host,
    layout,
    currentScreen: null,
    openScreen: () => {},
    openPopover: (content: unknown) => opened.push(content),
  } as any;
}

test("R148 Style A summary: default collapsed single row shows four hosts with short names and per-metric colors, no legacy wording/arrows, and the whole row toggles expand/collapse", async () => {
  resetR144Globals();
  fourHosts();
  const opened: unknown[] = [];
  const props = barProps(opened);
  const renderer = await renderStructure(
    h(Fragment, null,
      h(HostResourcesSidebarItem, { ...props, host: { id: "srv-a", label: "公司-笔记本" } }),
      h(HostResourcesSidebarItem, { ...props, host: { id: "srv-b", label: "公司-pc" } }),
    ),
  );
  await settle();
  assertCleanStructure(renderer.toJSON());
  assert.equal(nodesByTestID(renderer, "host-resources-bar").length, 2, "both host bundle instances render the shared bar");
  assert.equal(nodesByTestID(renderer, "host-resources-summary").length, 2);
  assert.equal(nodesByTestID(renderer, "host-resources-detail-area").length, 0, "default state is collapsed (no rows)");
  assert.equal(nodesByTestID(renderer, "host-resources-row-srv-a").length, 0);

  const collapsedText = textOf(renderer.toJSON());
  // Style A: only the four ultra-short host chips + CPU/memory ratios are visible.
  for (const chip of ["本 32/53", "公 72/64", "家 41/88", "笼 —/—"]) {
    assert.ok(collapsedText.replace(/\s+/g, " ").includes(chip), `collapsed Style A summary must show ${chip}: ${collapsedText}`);
  }
  for (const forbidden of ["多机资源", "主机资源", "在线", "▾", "▴", "详情", "插件"]) {
    assert.equal(collapsedText.includes(forbidden), false, `collapsed bar must not render legacy visible text ${forbidden}: ${collapsedText}`);
  }
  assert.equal(textByTestID(renderer, "host-resources-summary-host-srv-a"), "本 32/53");
  assert.equal(textByTestID(renderer, "host-resources-summary-host-srv-b"), "公 72/64");
  assert.equal(textByTestID(renderer, "host-resources-summary-host-srv-c"), "家 41/88");
  assert.equal(textByTestID(renderer, "host-resources-summary-host-srv-d"), "笼 —/—");

  const summary = nodesByTestID(renderer, "host-resources-summary")[0];
  assert.equal(summary.props.accessibilityRole, "button");
  assert.equal(summary.props.accessibilityState?.expanded, false);
  const summaryLabel = String(summary.props.accessibilityLabel);
  for (const needle of [
    "多机资源", "3 台在线", "共 4 台主机", "每10秒刷新", "已收起", "点击展开",
    "公司-笔记本 CPU 32%，2.6/8核，内存 53%，17.0/32G",
    "公司-pc CPU 72%，11.5/16核，内存 64%，41.0/64G",
    "家里-pc CPU 41%，3.3/8核，内存 88%，14.1/16G",
    "公司-pc-cage 离线",
  ]) {
    assert.ok(summaryLabel.includes(needle), `summary accessibilityLabel keeps full Chinese semantics (${needle}): ${summaryLabel}`);
  }
  // Same-background frameless Style A: root/summary are transparent, no card border or gray capsule.
  for (const node of [nodesByTestID(renderer, "host-resources-bar")[0], summary]) {
    const style = flattenStyle(node.props.style);
    assert.equal(style.backgroundColor, "transparent", "Style A surface must be transparent so it blends with the sidebar quota bar");
    assert.ok(!style.borderWidth || style.borderWidth === 0, "Style A must not draw a heavy card border");
    assert.equal(style.borderColor, undefined);
  }

  // Per-metric three-tier colors: normal follows theme foreground (never semantic green), >=65 amber, >=85 red.
  const colorOf = (testID: string) => flattenStyle(nodesByTestID(renderer, testID)[0].props.style).color;
  assert.equal(colorOf("host-resources-summary-cpu-srv-a"), theme.colors.foreground, "32% CPU uses theme foreground");
  assert.equal(colorOf("host-resources-summary-mem-srv-a"), theme.colors.foreground, "53% memory uses theme foreground");
  assert.equal(colorOf("host-resources-summary-cpu-srv-b"), theme.colors.statusWarning, "72% CPU uses warm amber");
  assert.equal(colorOf("host-resources-summary-mem-srv-b"), theme.colors.foreground, "64% memory stays normal foreground");
  assert.equal(colorOf("host-resources-summary-cpu-srv-c"), theme.colors.foreground, "41% CPU stays normal");
  assert.equal(colorOf("host-resources-summary-mem-srv-c"), theme.colors.statusDanger, "88% memory uses soft red");
  assert.equal(colorOf("host-resources-summary-cpu-srv-d"), theme.colors.foregroundMuted, "offline placeholder is muted, never fake 0%");
  assert.equal(colorOf("host-resources-summary-mem-srv-d"), theme.colors.foregroundMuted);

  // All numeric spans use tabular figures.
  const numericTestIds = /^host-resources-(?:summary|row)-(?:cpu|mem|cpu-exact|mem-exact)-/;
  const numericTexts = renderer.root.findAll((n: any) => n.type === "Text" && numericTestIds.test(String(n.props?.testID ?? "")));
  assert.ok(numericTexts.length >= 16);
  for (const node of numericTexts) {
    const style = flattenStyle(node.props.style);
    assert.deepEqual(style.fontVariant, ["tabular-nums"], `numeric text needs tabular-nums: ${node.props.testID}`);
  }

  // The entire top summary row is the expand/collapse hot zone (no chevron, no separate detail row).
  await act(async () => { nodesByTestID(renderer, "host-resources-summary")[0].props.onPress(); });
  assert.equal(nodesByTestID(renderer, "host-resources-detail-area").length, 2, "clicking the first host's summary expands the shared bar everywhere");
  assert.equal(nodesByTestID(renderer, "host-resources-row-srv-a").length, 2);
  assert.equal(nodesByTestID(renderer, "host-resources-row-srv-d").length, 2);
  const expandedSummary = nodesByTestID(renderer, "host-resources-summary")[0];
  assert.equal(expandedSummary.props.accessibilityState?.expanded, true);
  assert.ok(String(expandedSummary.props.accessibilityLabel).includes("已展开"));
  assert.ok(String(expandedSummary.props.accessibilityLabel).includes("点击收起"));

  const expandedText = textOf(renderer.toJSON()).replace(/\s+/g, " ");
  for (const forbidden of ["多机资源", "主机资源", "在线", "▾", "▴", "详情", "插件"]) {
    assert.equal(expandedText.includes(forbidden), false, `expanded bar must not render legacy visible text ${forbidden}`);
  }
  // Expanded area: same transparent frameless surface; full host names and CPU/memory percentages.
  const detailArea = nodesByTestID(renderer, "host-resources-detail-area")[0];
  assert.equal(flattenStyle(detailArea.props.style).backgroundColor, "transparent");
  assert.ok(!flattenStyle(detailArea.props.style).borderWidth);
  assert.equal(flattenStyle(detailArea.props.style).borderColor, undefined);
  for (const id of ["srv-a", "srv-b", "srv-c", "srv-d"]) {
    assert.equal(nodesByTestID(renderer, `host-resources-row-${id}`).length, 2, `expanded bar renders row ${id} in both instances`);
  }
  assert.equal(textByTestID(renderer, "host-resources-row-name-srv-a"), "公司-笔记本");
  assert.equal(textByTestID(renderer, "host-resources-row-name-srv-b"), "公司-pc");
  assert.equal(textByTestID(renderer, "host-resources-row-name-srv-c"), "家里-pc");
  assert.equal(textByTestID(renderer, "host-resources-row-name-srv-d"), "公司-pc-cage");
  for (const needle of [
    "公司-笔记本 CPU 32% 2.6/8核 内存 53% 17.0/32G",
    "公司-pc CPU 72% 11.5/16核 内存 64% 41.0/64G",
    "家里-pc CPU 41% 3.3/8核 内存 88% 14.1/16G",
    "公司-pc-cage CPU — 内存 —",
  ]) {
    assert.ok(expandedText.includes(needle), `expanded rows must show full host name + percentages (+ exact values when wide): ${needle} :: ${expandedText}`);
  }
  const rowColor = (testID: string) => flattenStyle(nodesByTestID(renderer, testID)[0].props.style).color;
  assert.equal(rowColor("host-resources-row-cpu-srv-a"), theme.colors.foreground);
  assert.equal(rowColor("host-resources-row-cpu-srv-b"), theme.colors.statusWarning);
  assert.equal(rowColor("host-resources-row-mem-srv-b"), theme.colors.foreground);
  assert.equal(rowColor("host-resources-row-mem-srv-c"), theme.colors.statusDanger);
  assert.equal(rowColor("host-resources-row-cpu-srv-d"), theme.colors.foregroundMuted);
  // Full Chinese row semantics remain in accessibilityLabel at every width.
  const laptopLabel = String(nodesByTestID(renderer, "host-resources-row-srv-a")[0].props.accessibilityLabel);
  for (const needle of ["公司-笔记本", "CPU 32%", "2.6/8核", "内存 53%", "17.0/32G"]) {
    assert.ok(laptopLabel.includes(needle), `row accessibilityLabel must preserve ${needle}: ${laptopLabel}`);
  }
  assert.ok(String(nodesByTestID(renderer, "host-resources-row-srv-d")[0].props.accessibilityLabel).includes("离线"));
  assert.equal(nodesByTestID(renderer, "host-resources-detail").length, 0, "standalone 详情 button row is removed");
  assert.equal(nodesByTestID(renderer, "host-resources-collapse").length, 0, "no separate collapse arrow button");

  // Clicking anywhere in the expanded area opens the detail popover (never toggles collapse).
  assert.equal(typeof detailArea.props.onPress, "function");
  await act(async () => { nodesByTestID(renderer, "host-resources-row-srv-b")[0].props.onPress?.(); });
  if (opened.length === 0) {
    // The outer expanded-area Pressable owns the press handler; in the host DOM any child click bubbles to it.
    await act(async () => { nodesByTestID(renderer, "host-resources-detail-area")[0].props.onPress(); });
  }
  assert.equal(opened.length, 1, "expanded area press opens the popover exactly once");
  assert.strictEqual(opened[0], HostResourcesDetailPopover);
  assert.equal(nodesByTestID(renderer, "host-resources-detail-area").length, 2, "opening detail keeps the bar expanded");

  // Clicking the top summary row again collapses the shared bar for every host instance.
  await act(async () => { nodesByTestID(renderer, "host-resources-summary")[0].props.onPress(); });
  assert.equal(nodesByTestID(renderer, "host-resources-detail-area").length, 0);
  assert.equal(nodesByTestID(renderer, "host-resources-row-srv-a").length, 0);
  assert.equal(textOf(renderer.toJSON()).includes("详情"), false);
  await unmountStructure(renderer);
  const runtime = getSharedHostResourcesRuntime();
  assert.equal(runtime.getState().foreground, false, "unmount releases foreground polling");
});

test("R148 Style A theme: normal percentages follow theme.colors.foreground in dark theme", async () => {
  resetR144Globals();
  harness.hosts = [{ serverId: "srv-a", label: "公司-pc", status: "online" }];
  registerHostResourcesExecutor(async () => snapshot("srv-a", { cpuPercent: 44, cpuUsageRatio: 0.44, cpuUsedCores: 3.5, memPercent: 51, memUsageRatio: 0.51 }), globalThis as any).setServerId("srv-a");
  const renderer = await renderStructure(h(HostResourcesSidebarItem, { ...barProps(), theme: darkTheme }));
  await settle();
  assertCleanStructure(renderer.toJSON());
  const colorOf = (testID: string) => flattenStyle(nodesByTestID(renderer, testID)[0].props.style).color;
  assert.equal(colorOf("host-resources-summary-cpu-srv-a"), darkTheme.colors.foreground);
  assert.equal(colorOf("host-resources-summary-mem-srv-a"), darkTheme.colors.foreground);
  assert.ok(textOf(renderer.toJSON()).includes("44/51"));
  await unmountStructure(renderer);
});

test("R144 detail popover: Header + single ScrollView flex:1 under flex:1 minHeight:0 root, all status badges, interval switch and manual refresh", async () => {
  resetR144Globals();
  fourHosts();
  // Additional hosts cover cruise/paused/controller labels deterministically.
  harness.hosts = [
    { serverId: "srv-a", label: "公司-笔记本", status: "online" },
    { serverId: "srv-b", label: "公司-pc", status: "online" },
    { serverId: "srv-c", label: "家里-pc", status: "online" },
    { serverId: "srv-e", label: "备用机", status: "online" },
    { serverId: "srv-f", label: "暂停机", status: "online" },
    { serverId: "srv-d", label: "公司-pc-cage", status: "offline" },
  ];
  let refreshCount = 0;
  const base = snapshot("srv-e", { cpuPercent: 50, cpuUsageRatio: 0.5, cpuUsedCores: 4.0, capacityState: "controller" });
  const paused = snapshot("srv-f", { cpuPercent: 20, cpuUsageRatio: 0.2, cpuUsedCores: 1.6, capacityState: "paused" });
  registerHostResourcesExecutor(async () => { refreshCount += 1; return base; }, globalThis as any).setServerId("srv-e");
  registerHostResourcesExecutor(async () => { refreshCount += 1; return paused; }, globalThis as any).setServerId("srv-f");
  const popoverProps: any = {
    theme,
    host,
    layout,
    close: () => {},
    openScreen: () => {},
  };
  const renderer = await renderStructure(h(HostResourcesDetailPopover, popoverProps));
  await settle();
  assertCleanStructure(renderer.toJSON());
  const root = nodesByTestID(renderer, "host-resources-popover")[0];
  assert.ok(root, "popover root exists");
  const rootStyle = flattenStyle(root.props.style);
  assert.equal(rootStyle.flex, 1);
  assert.equal(rootStyle.minHeight, 0);
  const scrolls = root.findAll((n: any) => n.type === "ScrollView");
  assert.equal(scrolls.length, 1, "exactly one host-provided ScrollView");
  const scrollStyle = flattenStyle(scrolls[0].props.style);
  assert.equal(scrollStyle.flex, 1);
  assert.equal(scrolls[0].findAll((n: any) => n !== scrolls[0] && n.type === "ScrollView").length, 0, "no nested ScrollView");
  const body = textOf(renderer.toJSON());
  assert.match(body, /跨主机实时资源/);
  assert.match(body, /每 10s 自动刷新 · 刚刚更新 · 纯内存只读采集/);
  for (const label of ["5s", "10s", "15s", "30s", "立即刷新"]) assert.ok(body.includes(label), `detail header must expose ${label}`);
  const detailCards = renderer.root.findAll((n: any) => typeof n.type === "string" && typeof n.props?.testID === "string" && n.props.testID.startsWith("host-resources-detail-host-"));
  assert.equal(detailCards.length, 6, "six host cards, each with a unique testID");
  for (const badge of ["可承接", "巡航中", "饱和", "暂不接单", "本机", "离线"]) {
    assert.ok(body.includes(badge), `detail badges must include ${badge}`);
  }
  assert.ok(body.includes("32% · 已用 2.6 核 / 共 8 核"));
  assert.ok(body.includes("53% · 已用 17.0 GB / 共 32.0 GB"));
  assert.ok(body.includes("41% · 已用 3.3 核 / 共 8 核"));
  assert.ok(body.includes("88% · 已用 14.1 GB / 共 16.0 GB"));
  // Each ready host exposes two progress bars; the offline host exposes none.
  assert.equal(nodesByTestID(renderer, "host-resources-detail-bar-cpu").length, 5);
  assert.equal(nodesByTestID(renderer, "host-resources-detail-bar-mem").length, 5);

  // Refresh interval switch updates the shared state/subtitle and keeps touch targets real.
  const interval5 = nodesByTestID(renderer, "host-resources-interval-5")[0];
  const intervalStyle = flattenStyle(interval5.props.style);
  assert.ok((intervalStyle.minHeight ?? 0) >= 36, "interval button has adequate touch height");
  await act(async () => { interval5.props.onPress(); });
  assert.match(textOf(renderer.toJSON()), /每 5s 自动刷新/);
  assert.equal(getSharedHostResourcesRuntime().getState().intervalSec, 5);
  assert.equal(nodesByTestID(renderer, "host-resources-interval-5")[0].props.accessibilityState?.selected, true);

  // Manual refresh performs a fresh RPC and keeps single-flight.
  const before = refreshCount;
  await act(async () => { nodesByTestID(renderer, "host-resources-refresh")[0].props.onPress(); });
  await settle();
  assert.ok(refreshCount > before, "manual refresh invokes executor again");
  assert.equal(getSharedHostResourcesRuntime().getState().intervalSec, 5);
  await unmountStructure(renderer);
});

test("R144 hook wiring: AppState background stops polling and active resumes it; unmount clears listeners/timers", async () => {
  resetR144Globals();
  harness.hosts = [{ serverId: "srv-a", label: "A", status: "online" }];
  let calls = 0;
  registerHostResourcesExecutor(async () => { calls += 1; return snapshot("srv-a"); }, globalThis as any).setServerId("srv-a");
  function Harness() {
    const state = useHostResources();
    return h("View", { testID: "hook-state" }, h("Text", null, `${state.onlineCount}:${state.foreground ? "fg" : "bg"}`));
  }
  const renderer = await renderStructure(h(Harness));
  await settle();
  assert.equal(calls, 1);
  assert.equal(AppState.__listenerCount(), 1, "hook subscribes to AppState changes");
  await act(async () => { AppState.__setState("background"); });
  await settle(2);
  assert.equal(getSharedHostResourcesRuntime().getState().foreground, false);
  const before = calls;
  await act(async () => { getSharedHostResourcesRuntime().refresh(); });
  await settle(2);
  // Manual explicit refresh may still work while hidden, but no timer keeps polling.
  assert.equal(calls, before + 1);
  const afterManual = calls;
  await act(async () => { AppState.__setState("active"); });
  await settle();
  assert.equal(calls, afterManual + 1, "returning to active refreshes immediately");
  assert.equal(getSharedHostResourcesRuntime().getState().foreground, true);
  await unmountStructure(renderer);
  assert.equal(AppState.__listenerCount(), 0, "unmount removes AppState listener");
  assert.equal(getSharedHostResourcesRuntime().getState().foreground, false);
});

test("R148 index.client: desktop/web registers sidebar FOOTER item only, iOS/Android register neither header nor footer while executor/RPC stays registered on every platform", async () => {
  resetR144Globals();
  const { Platform } = await import("../../scripts/ui-structure/rn-mock.tsx");
  const originalOS = Platform.OS;
  const registrations: any = { header: [], footer: [], settings: [], cleaned: [] };
  let headerCalls = 0;
  const client: any = {
    rpc: async () => snapshot("srv-a"),
    paseo: { hosts: { list: async () => ({ self: { serverId: "srv-a", label: "A" }, hosts: [] }) } },
    addSettingsScreen: (c: any) => { registrations.settings.push(c); return () => registrations.cleaned.push("settings"); },
    addSidebarHeaderItem: (c: any) => { headerCalls += 1; registrations.header.push(c); return () => registrations.cleaned.push("header"); },
    addSidebarFooterItem: (c: any) => { registrations.footer.push(c); return () => registrations.cleaned.push("footer"); },
  };
  try {
    Platform.OS = "web";
    const cleanupWeb = contribute(client);
    await settle(2);
    assert.equal(registrations.settings.length, 1, "settings screen remains registered");
    assert.equal(registrations.footer.length, 1, "desktop web registers footer item");
    assert.equal(registrations.header.length, 0, "desktop web never registers a header item");
    assert.equal(headerCalls, 0);
    assert.equal(registrations.footer[0].id, "host-resources");
    assert.equal(registrations.footer[0].title, "多机资源");
    assert.equal(typeof registrations.footer[0].Component, "function");
    let entries = getHostResourcesPoolEntries(globalThis as any);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].serverId, "srv-a", "self serverId resolved and bound to the executor");
    assert.equal((await entries[0].invoke()).serverId, "srv-a");
    await cleanupWeb();
    assert.deepEqual(getHostResourcesPoolEntries(globalThis as any), [], "cleanup unregisters executor");
    assert.ok(registrations.cleaned.includes("footer"));
    assert.ok(registrations.cleaned.includes("settings"));
    assert.equal(registrations.cleaned.includes("header"), false);

    for (const os of ["ios", "android"]) {
      registrations.header.length = 0;
      registrations.footer.length = 0;
      registrations.settings.length = 0;
      registrations.cleaned.length = 0;
      Platform.OS = os;
      const cleanupMobile = contribute(client);
      await settle(2);
      assert.equal(registrations.header.length, 0, `mobile ${os} must NOT call addSidebarHeaderItem (R149 owns the integrated mobile bar)`);
      assert.equal(registrations.footer.length, 0, `mobile ${os} must NOT mount the PC footer bar`);
      assert.equal(headerCalls, 0, `addSidebarHeaderItem is never invoked on ${os}`);
      assert.equal(registrations.settings.length, 1, "settings screen remains registered on mobile");
      // Backend read-only capability stays alive on mobile: executor registered + bound + invocable.
      entries = getHostResourcesPoolEntries(globalThis as any);
      assert.equal(entries.length, 1, `mobile ${os}: getHostResources executor remains registered`);
      assert.equal(entries[0].serverId, "srv-a", `mobile ${os}: executor still binds its daemon serverId`);
      const snap = await entries[0].invoke();
      assert.equal(snap.serverId, "srv-a");
      await cleanupMobile();
      assert.deepEqual(getHostResourcesPoolEntries(globalThis as any), [], `mobile ${os}: cleanup unregisters executor`);
      assert.ok(registrations.cleaned.includes("settings"));
      assert.equal(registrations.cleaned.includes("header"), false);
      assert.equal(registrations.cleaned.includes("footer"), false);
    }
  } finally {
    Platform.OS = originalOS;
  }
});
