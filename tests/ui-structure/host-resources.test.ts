/**
 * R144 UI runtime structure + shared-state contracts for the multi-host resource monitor.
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

test("R144 sidebar item: expanded multi-host overview shows all four hosts, threshold colors, tabular numbers and shared collapse/expand across host instances", async () => {
  resetR144Globals();
  fourHosts();
  const opened: unknown[] = [];
  const props: any = {
    theme,
    host,
    layout,
    currentScreen: null,
    openScreen: () => {},
    openPopover: (content: unknown) => opened.push(content),
  };
  const renderer = await renderStructure(
    h(Fragment, null,
      h(HostResourcesSidebarItem, { ...props, host: { id: "srv-a", label: "公司-笔记本" } }),
      h(HostResourcesSidebarItem, { ...props, host: { id: "srv-b", label: "公司-pc" } }),
    ),
  );
  await settle();
  assertCleanStructure(renderer.toJSON());
  const cards = nodesByTestID(renderer, "host-resources-card");
  assert.equal(cards.length, 2, "both host bundle instances render the shared monitor");
  const body = textOf(renderer.toJSON());
  // r3 PC compact visual labels; full Chinese semantics remain in accessibilityLabel/tooltip/detail.
  assert.match(body, /主机资源/);
  assert.match(body, /3 在线/);
  assert.match(body, /每10s/);
  assert.match(body, /详情/);
  assert.match(body, /▴/);
  assert.ok(String(nodesByTestID(renderer, "host-resources-title")[0].props.accessibilityLabel).includes("多机资源，3 台在线，每10秒自动刷新"));
  assert.equal(nodesByTestID(renderer, "host-resources-header-refresh")[0].props.accessibilityLabel, "每10秒自动刷新");
  assert.equal(nodesByTestID(renderer, "host-resources-row-srv-a").length, 2);
  assert.equal(nodesByTestID(renderer, "host-resources-row-srv-d").length, 2);
  for (const needle of ["公司-笔记本", "公司-pc", "家里-pc", "公司-pc-cage", "C32%", "M53%", "离线"]) {
    assert.ok(body.includes(needle), `expanded overview must include ${needle}`);
  }
  // r4 X-04: default 320px card width304 <316 stays compact; exact values remain in aria-label/detail.
  const laptopA11y = String(nodesByTestID(renderer, "host-resources-row-srv-a")[0].props.accessibilityLabel);
  for (const needle of ["CPU 32%", "2.6/8核", "内存 53%", "17.0/32G"]) {
    assert.ok(laptopA11y.includes(needle), `compact row accessibilityLabel must preserve ${needle}: ${laptopA11y}`);
  }
  // r2 M-04 threshold colors come from theme.colors: semantic green normal <65%, yellow 65–84%, red >=85%.
  const normalBar = nodesByTestID(renderer, "host-resources-row-srv-a")[0].findAll((n: any) => n.props?.testID === "host-resources-row-cpu-fill")[0];
  const warnBar = nodesByTestID(renderer, "host-resources-row-srv-b")[0].findAll((n: any) => n.props?.testID === "host-resources-row-cpu-fill")[0];
  const dangerBar = nodesByTestID(renderer, "host-resources-row-srv-c")[0].findAll((n: any) => n.props?.testID === "host-resources-row-mem-fill")[0];
  assert.equal(flattenStyle(normalBar.props.style).backgroundColor, theme.colors.statusSuccess);
  assert.equal(flattenStyle(warnBar.props.style).backgroundColor, theme.colors.statusWarning);
  assert.equal(flattenStyle(dangerBar.props.style).backgroundColor, theme.colors.statusDanger);
  // All numeric spans use tabular figures.
  const numericTexts = renderer.root.findAll((n: any) => n.type === "Text" && /(?:\d+%|\d+\.\d+\/\d)/.test(textOf(n.children)));
  assert.ok(numericTexts.length > 0);
  for (const node of numericTexts) {
    const style = flattenStyle(node.props.style);
    assert.deepEqual(style.fontVariant, ["tabular-nums"], `numeric text needs tabular-nums: ${textOf(node.children)}`);
  }

  // Clicking collapse on one host instance collapses the shared state for every host instance.
  await act(async () => { nodesByTestID(renderer, "host-resources-collapse")[0].props.onPress(); });
  assert.equal(nodesByTestID(renderer, "host-resources-card").length, 0);
  assert.equal(nodesByTestID(renderer, "host-resources-collapsed").length, 2);
  const collapsed = textOf(renderer.toJSON());
  assert.match(collapsed, /主机资源/);
  assert.match(collapsed, /3 在线/);
  assert.match(collapsed, /峰值 72%\/88%/);
  assert.match(collapsed, /10s/);
  assert.match(collapsed, /▾/);
  // Full Chinese peak wording is never lost: it stays in the collapsed accessible name/tooltip.
  assert.ok(String(nodesByTestID(renderer, "host-resources-collapsed")[0].props.accessibilityLabel).includes("多机资源，3 在线，峰值 CPU 72% · 内存 88%，每10秒刷新，点击展开"));

  // Clicking the one-line collapsed row expands it again.
  await act(async () => { nodesByTestID(renderer, "host-resources-collapsed")[0].props.onPress(); });
  assert.equal(nodesByTestID(renderer, "host-resources-card").length, 2);
  assert.equal(nodesByTestID(renderer, "host-resources-row-srv-a").length, 2);
  assert.ok(nodesByTestID(renderer, "host-resources-detail")[0].props.onPress instanceof Function);
  await unmountStructure(renderer);
  const runtime = getSharedHostResourcesRuntime();
  assert.equal(runtime.getState().foreground, false, "unmount releases foreground polling");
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

test("R144 index.client: desktop/web registers sidebar FOOTER item, iOS/Android register HEADER item; executor binds serverId and cleanup unregisters", async () => {
  resetR144Globals();
  const { Platform } = await import("../../scripts/ui-structure/rn-mock.tsx");
  const originalOS = Platform.OS;
  const registrations: any = { header: [], footer: [], settings: [], cleaned: [] };
  const client: any = {
    rpc: async () => snapshot("srv-a"),
    paseo: { hosts: { list: async () => ({ self: { serverId: "srv-a", label: "A" }, hosts: [] }) } },
    addSettingsScreen: (c: any) => { registrations.settings.push(c); return () => registrations.cleaned.push("settings"); },
    addSidebarHeaderItem: (c: any) => { registrations.header.push(c); return () => registrations.cleaned.push("header"); },
    addSidebarFooterItem: (c: any) => { registrations.footer.push(c); return () => registrations.cleaned.push("footer"); },
  };
  try {
    Platform.OS = "web";
    const cleanupWeb = contribute(client);
    await settle(2);
    assert.equal(registrations.settings.length, 1, "settings screen remains registered");
    assert.equal(registrations.footer.length, 1, "desktop web registers footer item");
    assert.equal(registrations.header.length, 0);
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
    registrations.header.length = 0;
    registrations.footer.length = 0;
    registrations.settings.length = 0;
    Platform.OS = "ios";
    const cleanupIos = contribute(client);
    await settle(2);
    assert.equal(registrations.header.length, 1, "mobile iOS registers header item");
    assert.equal(registrations.footer.length, 0);
    assert.equal(registrations.header[0].id, "host-resources");
    await cleanupIos();
    registrations.header.length = 0;
    registrations.footer.length = 0;
    Platform.OS = "android";
    const cleanupAndroid = contribute(client);
    assert.equal(registrations.header.length, 1, "mobile Android registers header item");
    assert.equal(registrations.footer.length, 0);
    await cleanupAndroid();
  } finally {
    Platform.OS = originalOS;
  }
});
