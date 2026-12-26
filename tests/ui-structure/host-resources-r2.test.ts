/**
 * R144 r2 review fixes — runtime UI/contract regressions for M-03 (honest CPU sampling state +
 * independent peaks), M-04 (green / yellow / red three-tier thresholds), M-06 (directory-driven
 * serverId rebind) and suggestion 2 (real native Platform.OS guard mutation kill via poisoned DOM).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { act } from "react-test-renderer";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { AppState, Platform } from "../../scripts/ui-structure/rn-mock.tsx";
import { HostResourcesSidebarItem, HostResourcesDetailPopover } from "../../client/host-resources.tsx";
import { useHostResources } from "../../client/use-host-resources.ts";
import { registerHostResourcesExecutor, getHostResourcesPoolEntries } from "../../client/host-resources-pool.ts";
import { resetSharedHostResourcesRuntime, getSharedHostResourcesRuntime } from "../../client/host-resources-store.ts";
import * as web from "../../client/web.ts";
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
const props: any = { theme, host, layout, currentScreen: null, openScreen: () => {}, openPopover: () => {} };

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
    memUsageRatio: 17367 / 32768,
    memPercent: 53,
    containerCapped: false,
    capacityState: "open",
    sampledAt: 1_000,
    ...overrides,
  } as HostResourcesSnapshot;
}

const unavailableCpu = {
  cpuReady: false,
  cpuUsageRatio: null,
  cpuUsedCores: null,
  cpuPercent: null,
};

function resetR144Globals() {
  resetSharedHostResourcesRuntime(globalThis as any);
  delete (globalThis as any)[Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-pool.v1")];
  resetHarness();
  AppState.__reset();
}

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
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

test("R148 M-03 UI: cpuReady:false shows — placeholders in summary and rows (never fake 0%), keeps valid memory values and honest 采样中… detail", async () => {
  resetR144Globals();
  harness.hosts = [
    { serverId: "srv-sampling", label: "采样中主机", status: "online" },
    { serverId: "srv-cpu", label: "正常主机", status: "online" },
  ];
  registerHostResourcesExecutor(async () => snapshot("srv-sampling", {
    ...unavailableCpu,
    totalMemMB: 16384,
    usedMemMB: 14418,
    availMemMB: 1966,
    memUsageRatio: 14418 / 16384,
    memPercent: 88,
    capacityState: "unknown",
  }), globalThis as any).setServerId("srv-sampling");
  registerHostResourcesExecutor(async () => snapshot("srv-cpu", {
    cpuPercent: 72, cpuUsageRatio: 0.72, cpuUsedCores: 5.8,
    totalMemMB: 32768, usedMemMB: 13107, availMemMB: 19661, memUsageRatio: 0.4, memPercent: 40,
  }), globalThis as any).setServerId("srv-cpu");

  const renderer = await renderStructure(h(HostResourcesSidebarItem, props));
  await settle();
  assertCleanStructure(renderer.toJSON());
  // R148: default collapsed one-line Style A summary; CPU sampling shows — while valid memory stays visible.
  const summary = nodesByTestID(renderer, "host-resources-summary")[0];
  const summaryText = textOf(summary.children).replace(/\s+/g, " ").trim();
  assert.ok(summaryText.includes("—/88"), `sampling host chip must show —/88: ${summaryText}`);
  assert.ok(summaryText.includes("72/40"), `ready host chip shows real values: ${summaryText}`);
  assert.equal(/(^|[^\d])0%/.test(textOf(renderer.toJSON())), false, `must never display 0% for an unready CPU: ${textOf(renderer.toJSON())}`);
  assert.equal(textOf(renderer.toJSON()).includes("0/"), false, `must never display a fake 0 numerator: ${textOf(renderer.toJSON())}`);
  const summaryLabel = String(summary.props.accessibilityLabel);
  assert.ok(summaryLabel.includes("采样中主机 CPU 采样中…，内存 88%，14.1/16G"), `summary accessibility label keeps honest sampling wording and exact memory: ${summaryLabel}`);
  assert.equal(/CPU\s*0%|0\.0核|0\.0\/\d/.test(summaryLabel), false, `summary accessibility label must not announce fake 0% / 0.0核: ${summaryLabel}`);

  // Whole summary row expands the inline details (no chevron button).
  await act(async () => { summary.props.onPress(); });
  const body = textOf(renderer.toJSON()).replace(/\s+/g, " ");
  assert.ok(body.includes("采样中主机 CPU — 内存 88%"), `expanded row must show full name, CPU — and valid memory percentage: ${body}`);
  assert.ok(body.includes("正常主机 CPU 72% 5.8/8核 内存 40% 12.8/32G"), `ready host row shows real percentages (+ exact values on the default wide bar): ${body}`);
  assert.equal(/(^|[^\d])0%/.test(body), false, `must never display 0% for an unready CPU: ${body}`);
  assert.equal(/(^|[^\d.])0\.0\//.test(body), false, `must never display 0.0 used cores for an unready CPU: ${body}`);
  assert.equal(/(^|[^\d.])0\.0核/.test(body), false, `must never display 0.0核 for an unready CPU: ${body}`);
  assert.ok(body.includes("14.1/16G"), `wide row shows exact memory used/total for the sampling host: ${body}`);

  const row = nodesByTestID(renderer, "host-resources-row-srv-sampling")[0];
  const label = String(row.props.accessibilityLabel);
  assert.ok(label.includes("采样中"), `row accessibility label must announce sampling: ${label}`);
  assert.equal(/CPU\s*0%|0\.0核|0\.0\/\d/.test(label), false, `row accessibility label must not announce fake 0% / 0.0核: ${label}`);
  assert.ok(label.includes("内存 88%"), "row accessibility label keeps valid memory info");
  assert.ok(label.includes("14.1/16G"), "row accessibility label keeps exact memory used/total while CPU is sampling");
  const rowCpu = nodesByTestID(renderer, "host-resources-row-cpu-srv-sampling")[0];
  const rowMem = nodesByTestID(renderer, "host-resources-row-mem-srv-sampling")[0];
  assert.equal(textOf(rowCpu.children).trim(), "CPU —");
  assert.equal(textOf(rowMem.children).trim(), "内存 88%");
  assert.equal(flattenStyle(rowCpu.props.style).color, theme.colors.foregroundMuted, "unavailable CPU placeholder uses muted color, not red/green");
  assert.equal(flattenStyle(rowMem.props.style).color, theme.colors.statusDanger, "valid 88% memory still uses soft red");

  // Detail popover uses 采样中… for CPU and never shows 0% / 0.0 核.
  const detailRenderer = await renderStructure(h(HostResourcesDetailPopover, { theme, host, layout, close: () => {}, openScreen: () => {} } as any));
  await settle();
  const detailBody = textOf(detailRenderer.toJSON());
  assert.ok(detailBody.includes("跨主机实时资源"));
  assert.ok(detailBody.includes("采样中…"), `detail CPU should show 采样中…: ${detailBody}`);
  assert.ok(detailBody.includes("88% · 已用 14.1 GB / 共 16.0 GB"));
  assert.equal(/(^|[^\d])0% ·/.test(detailBody), false, `detail must not show a fake 0% CPU value: ${detailBody}`);
  assert.equal(detailBody.includes("已用 0.0 核"), false, `detail must not show fake 0.0 used cores: ${detailBody}`);
  await unmountStructure(detailRenderer);
  await unmountStructure(renderer);

  // Only CPU-sampling hosts: summary still shows — for CPU and the valid memory ratio; no CPU 0%.
  resetR144Globals();
  harness.hosts = [{ serverId: "srv-sampling", label: "采样中主机", status: "online" }];
  registerHostResourcesExecutor(async () => snapshot("srv-sampling", {
    ...unavailableCpu,
    totalMemMB: 16384,
    usedMemMB: 14418,
    availMemMB: 1966,
    memUsageRatio: 14418 / 16384,
    memPercent: 88,
    capacityState: "unknown",
  }), globalThis as any).setServerId("srv-sampling");
  const onlySampling = await renderStructure(h(HostResourcesSidebarItem, props));
  await settle();
  const onlySummaryText = textOf(onlySampling.toJSON()).replace(/\s+/g, " ").trim();
  assert.ok(onlySummaryText.includes("—/88"), `collapsed summary must show —/88: ${onlySummaryText}`);
  assert.equal(/(^|[^\d])0%/.test(onlySummaryText), false, `no fabricated 0% CPU when CPU is unready: ${onlySummaryText}`);
  const onlyCollapsedNode = nodesByTestID(onlySampling, "host-resources-summary")[0];
  const onlyLabel = String(onlyCollapsedNode.props.accessibilityLabel);
  assert.ok(onlyLabel.includes("CPU 采样中…") && onlyLabel.includes("内存 88%"), `summary aria keeps honest sampling semantics: ${onlyLabel}`);
  assert.equal(/CPU\s*0%/.test(onlyLabel), false);
  await unmountStructure(onlySampling);
});

test("R148 M-04: CPU/memory percentages use theme foreground normally (<65%), warning amber (65–84%) and soft red (>=85%) from theme.colors", async () => {
  resetR144Globals();
  // R148-r2 X-01: nine hosts no longer all fit in the one-line summary at 304px, so put one
  // representative per tier first (0 normal / 65 warning / 88 danger) and let the budget keep the
  // original-order prefix + "+K"; expanded rows below still cover every single value.
  const values = [0, 65, 88, 32, 72, 100, 64, 84, 85];
  harness.hosts = values.map((pct) => ({ serverId: `srv-${pct}`, label: `host-${pct}`, status: "online" }));
  for (const pct of values) {
    registerHostResourcesExecutor(async () => snapshot(`srv-${pct}`, {
      cpuUsageRatio: pct / 100,
      cpuUsedCores: Math.round(8 * pct / 100 * 10) / 10,
      cpuPercent: pct,
      memUsageRatio: pct / 100,
      memPercent: pct,
      usedMemMB: Math.round(32768 * pct / 100),
      availMemMB: 32768 - Math.round(32768 * pct / 100),
    }), globalThis as any).setServerId(`srv-${pct}`);
  }
  const renderer = await renderStructure(h(HostResourcesSidebarItem, props));
  await settle();
  const expectedColor = (pct: number) => pct >= 85 ? theme.colors.statusDanger : pct >= 65 ? theme.colors.statusWarning : theme.colors.foreground;
  // Collapsed Style A summary: per-metric color tiers, normal follows foreground (never green).
  const summaryTiers = new Set<string>();
  let summaryChipCount = 0;
  for (const pct of values) {
    const cpuNode = nodesByTestID(renderer, `host-resources-summary-cpu-srv-${pct}`)[0];
    const memNode = nodesByTestID(renderer, `host-resources-summary-mem-srv-${pct}`)[0];
    if (!cpuNode || !memNode) continue;
    summaryChipCount += 1;
    for (const metric of ["cpu", "mem"]) {
      const node = nodesByTestID(renderer, `host-resources-summary-${metric}-srv-${pct}`)[0];
      assert.ok(node, `summary ${metric} span for ${pct}% exists`);
      assert.equal(textOf(node.children).trim(), String(pct), `${metric} ${pct}% keeps its real value (including genuine 0%)`);
      assert.equal(flattenStyle(node.props.style).color, expectedColor(pct), `summary ${metric} ${pct}% color must be ${expectedColor(pct)}`);
    }
    summaryTiers.add(pct >= 85 ? "danger" : pct >= 65 ? "warning" : "normal");
  }
  assert.ok(summaryChipCount >= 1 && summaryChipCount < values.length, `nine hosts at 304px must be truncated by the summary budget (shown ${summaryChipCount})`);
  assert.deepEqual([...summaryTiers].sort(), ["danger", "normal", "warning"], "visible summary prefix still exercises all three color tiers");
  const overflowBadge = nodesByTestID(renderer, "host-resources-summary-overflow")[0];
  assert.ok(overflowBadge, "hidden hosts are represented by the compact +K badge");
  assert.equal(textOf(overflowBadge.children).trim(), `+${values.length - summaryChipCount}`);
  // Whole summary row expands: inline rows use the same semantic tiers.
  await act(async () => { nodesByTestID(renderer, "host-resources-summary")[0].props.onPress(); });
  for (const pct of values) {
    const row = nodesByTestID(renderer, `host-resources-row-srv-${pct}`)[0];
    assert.ok(row, `expanded row for ${pct}% exists`);
    const cpu = nodesByTestID(renderer, `host-resources-row-cpu-srv-${pct}`)[0];
    const mem = nodesByTestID(renderer, `host-resources-row-mem-srv-${pct}`)[0];
    assert.equal(textOf(cpu.children).trim(), `CPU ${pct}%`);
    assert.equal(textOf(mem.children).trim(), `内存 ${pct}%`);
    assert.equal(flattenStyle(cpu.props.style).color, expectedColor(pct), `row CPU ${pct}% color must be ${expectedColor(pct)}`);
    assert.equal(flattenStyle(mem.props.style).color, expectedColor(pct), `row memory ${pct}% color must be ${expectedColor(pct)}`);
    if (pct < 65) {
      assert.equal(flattenStyle(cpu.props.style).color, theme.colors.foreground, "normal tier follows theme foreground, never semantic green");
      assert.notEqual(flattenStyle(cpu.props.style).color, theme.colors.statusSuccess);
    }
  }
  await unmountStructure(renderer);
});

test("R144-r2 M-06: index.client subscribes to host directory observation and rebinds serverId as soon as the directory recovers; cleanup releases observation", async () => {
  resetR144Globals();
  const directory: any = { self: undefined, hosts: [] };
  let observer: any = null;
  let unsubscribed = 0;
  let released = 0;
  const client: any = {
    rpc: async () => snapshot("srv-recovered"),
    paseo: { hosts: {
      list: async () => directory,
      observe: () => ({
        ready: Promise.resolve({ ...directory, subscriptionId: "sub-1" }),
        subscribe: (obs: any) => { observer = obs; return () => { unsubscribed += 1; }; },
        release: async () => { released += 1; },
      }),
    } },
    addSettingsScreen: () => () => {},
    addSidebarHeaderItem: () => () => {},
    addSidebarFooterItem: () => () => {},
  };
  const cleanup = contribute(client);
  await settle(3);
  assert.equal(typeof observer?.snapshot, "function", "index.client must subscribe to client.paseo.hosts.observe() directory updates");
  let entries = getHostResourcesPoolEntries(globalThis as any);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].serverId, null, "initial directory lookup has no self id yet");

  // Directory recovers/updates: observer.snapshot triggers an immediate bounded retry -> binds.
  directory.self = { serverId: "srv-recovered", label: "恢复主机" };
  observer.snapshot({ ...directory, subscriptionId: "sub-1" });
  await settle(6);
  entries = getHostResourcesPoolEntries(globalThis as any);
  assert.equal(entries[0].serverId, "srv-recovered", "directory recovery must automatically bind the executor serverId");
  const snap = await entries[0].invoke();
  assert.equal(snap.serverId, "srv-recovered");

  await cleanup();
  assert.ok(unsubscribed >= 1, "cleanup must unsubscribe directory observation");
  assert.ok(released >= 1, "cleanup must release the owned directory subscription");
  assert.deepEqual(getHostResourcesPoolEntries(globalThis as any), []);
});

test("R144-r2 suggest-2: with Platform.OS='ios' and poisoned window/localStorage/document getters, web/store/hook paths never touch DOM and delete-any-guard mutations fail loudly", async () => {
  resetR144Globals();
  const originalOS = Platform.OS;
  const poisoned: string[] = [];
  const keys = ["window", "localStorage", "document"];
  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      get() {
        poisoned.push(key);
        throw new Error(`native guard violated: ${key} was accessed while Platform.OS !== 'web'`);
      },
    });
  }
  try {
    Platform.OS = "ios";
    assert.equal(web.readHostResourcesWebPreferences(), null);
    web.writeHostResourcesWebPreferences({ collapsed: true, intervalSec: 5 });
    assert.equal(web.hostResourcesWebStorage.read(), null);
    web.hostResourcesWebStorage.write({ collapsed: false, intervalSec: 15 });
    assert.equal(web.isWebDocumentVisible(), true);
    const unsubscribe = web.subscribeWebVisibility(() => { throw new Error("native visibility listener must never fire or subscribe to DOM"); });
    unsubscribe();
    assert.deepEqual(poisoned, [], "every client/web.ts export must guard on Platform.OS === 'web' before any DOM access");

    // Run the real store/hook path under native as well: shared runtime + polling still work
    // purely in memory and never probe DOM globals.
    harness.hosts = [{ serverId: "srv-native", label: "原生主机", status: "online" }];
    let calls = 0;
    registerHostResourcesExecutor(async () => { calls += 1; return snapshot("srv-native"); }, globalThis as any).setServerId("srv-native");
    function NativeHarness() {
      const state = useHostResources();
      return h("View", { testID: "native-hook-state" }, h("Text", null, `${state.onlineCount}:${state.collapsed}:${state.intervalSec}:${state.foreground}`));
    }
    const renderer = await renderStructure(h(NativeHarness));
    await settle();
    assert.equal(calls, 1, "native foreground poll works without DOM");
    let body = textOf(renderer.toJSON());
    assert.ok(body.includes("1:true:10:true"), `native hook initial state defaults collapsed: ${body}`);
    await act(async () => { getSharedHostResourcesRuntime().setCollapsed(false); getSharedHostResourcesRuntime().setIntervalSec(15); });
    await settle(2);
    body = textOf(renderer.toJSON());
    assert.ok(body.includes("1:false:15:true"), `native hook shared preference updates: ${body}`);
    await act(async () => { await getSharedHostResourcesRuntime().refresh(); });
    await settle(2);
    assert.ok(calls >= 2);
    await unmountStructure(renderer);
    assert.equal(getSharedHostResourcesRuntime().getState().foreground, false);
    assert.deepEqual(poisoned, [], "no store/web/hook path may touch window/localStorage/document on native");
  } finally {
    Platform.OS = originalOS;
    for (const key of keys) {
      try { delete (globalThis as any)[key]; } catch { /* ignore */ }
    }
    resetR144Globals();
  }
});
