/**
 * R148 r2 independent-review closures — runtime UI structure contracts for X-01 (summary budget),
 * X-02 (long-name ellipsis inside expanded rows), W-01 (null cpuUsedCores never fabricates exact
 * used cores) and S-02 (explicit boolean accessibilityState on summary toggle + interval buttons).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { act } from "react-test-renderer";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { AppState } from "../../scripts/ui-structure/rn-mock.tsx";
import { HostResourcesSidebarItem, HostResourcesDetailPopover } from "../../client/host-resources.tsx";
import { registerHostResourcesExecutor } from "../../client/host-resources-pool.ts";
import { resetSharedHostResourcesRuntime } from "../../client/host-resources-store.ts";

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

function snapshot(serverId: string, overrides: Record<string, unknown> = {}): any {
  return {
    serverId,
    hostname: `${serverId}-host`,
    platform: "win32",
    cpuCores: 8,
    cpuUsageRatio: 0.44,
    cpuUsedCores: 3.5,
    cpuPercent: 44,
    cpuReady: true,
    totalMemMB: 32768,
    availMemMB: 10486,
    usedMemMB: 22282,
    memUsageRatio: 22282 / 32768,
    memPercent: 68,
    containerCapped: false,
    capacityState: "open",
    sampledAt: 1_000,
    ...overrides,
  };
}

function extremeSnapshot(serverId: string, overrides: Record<string, unknown> = {}): any {
  return snapshot(serverId, {
    cpuUsageRatio: 1,
    cpuUsedCores: 8.0,
    cpuPercent: 100,
    cpuReady: true,
    availMemMB: 0,
    usedMemMB: 32768,
    memUsageRatio: 1,
    memPercent: 100,
    capacityState: "full",
    ...overrides,
  });
}

function resetR148Globals() {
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

function registerHosts(hostEntries: Array<{ serverId: string; label: string }>, snapshots: Record<string, any>) {
  harness.hosts = hostEntries.map((entry) => ({ ...entry, status: "online" }));
  for (const entry of hostEntries) {
    registerHostResourcesExecutor(async () => snapshots[entry.serverId], globalThis as any).setServerId(entry.serverId);
  }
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

test("R148-r2 X-01 structure: measured narrow width budget truncates 5 extreme hosts to prefix + +K while expanded rows still list all five", async () => {
  resetR148Globals();
  const hosts = [
    { serverId: "srv-a", label: "公司-笔记本" },
    { serverId: "srv-b", label: "公司-pc" },
    { serverId: "srv-c", label: "家里-pc" },
    { serverId: "srv-d", label: "公司-pc-cage" },
    { serverId: "srv-e", label: "备用机" },
  ];
  const snapshots: Record<string, any> = Object.fromEntries(hosts.map((entry) => [
    entry.serverId,
    extremeSnapshot(entry.serverId, entry.serverId === "srv-b" || entry.serverId === "srv-d"
      ? { cpuCores: 16, cpuUsedCores: 16.0, totalMemMB: 65536, usedMemMB: 65536 }
      : {}),
  ]));
  registerHosts(hosts, snapshots);
  const renderer = await renderStructure(h(HostResourcesSidebarItem, barProps()));
  await settle();
  assertCleanStructure(renderer.toJSON());
  // Simulate a 240px sidebar whose measured bar content width is 224px.
  await act(async () => {
    nodesByTestID(renderer, "host-resources-bar")[0].props.onLayout({ nativeEvent: { layout: { width: 224 } } });
  });
  await settle(2);
  const narrowNode = nodesByTestID(renderer, "host-resources-summary")[0];
  const chips = narrowNode.findAll((n: any) =>
    typeof n.type === "string" && typeof n.props?.testID === "string" && n.props.testID.startsWith("host-resources-summary-host-"));
  assert.equal(chips.length, 3, "bar 224px with five 100/100 hosts shows the first three chips only");
  assert.deepEqual(chips.map((chip: any) => chip.props.testID), [
    "host-resources-summary-host-srv-a",
    "host-resources-summary-host-srv-b",
    "host-resources-summary-host-srv-c",
  ], "prefix keeps original host order");
  const overflowNodes = nodesByTestID(renderer, "host-resources-summary-overflow");
  assert.equal(overflowNodes.length, 1, "truncated summary renders one compact +K badge");
  assert.equal(textOf(overflowNodes[0].children).trim(), "+2");
  assert.equal(nodesByTestID(renderer, "host-resources-summary-host-srv-d").length, 0, "truncated hosts are not rendered as chips");
  assert.equal(nodesByTestID(renderer, "host-resources-summary-host-srv-e").length, 0);
  const narrowLabel = String(narrowNode.props.accessibilityLabel);
  for (const needle of ["公司-笔记本", "公司-pc", "家里-pc", "公司-pc-cage", "备用机", "另有 2 台见展开明细"]) {
    assert.ok(narrowLabel.includes(needle), `summary accessibilityLabel still carries every host + hidden count (${needle}): ${narrowLabel}`);
  }
  const narrowText = textOf(narrowNode.children).replace(/\s+/g, " ");
  for (const forbidden of ["多机资源", "主机资源", "在线", "详情", "▎", "▾", "▴"]) {
    assert.equal(narrowText.includes(forbidden), false, `visible summary must stay clean of ${forbidden}: ${narrowText}`);
  }
  // Whole summary row still expands; the expanded area lists all five hosts completely.
  await act(async () => { nodesByTestID(renderer, "host-resources-summary")[0].props.onPress(); });
  const rows = ["srv-a", "srv-b", "srv-c", "srv-d", "srv-e"].map((id) => nodesByTestID(renderer, `host-resources-row-${id}`));
  for (const row of rows) assert.equal(row.length, 1, "expanded area renders every host even when its summary chip is hidden behind +K");
  const expandedText = textOf(renderer.toJSON()).replace(/\s+/g, " ");
  for (const needle of ["公司-笔记本", "公司-pc", "家里-pc", "公司-pc-cage", "备用机", "CPU 100%", "内存 100%"]) {
    assert.ok(expandedText.includes(needle), `expanded rows still show all five hosts + percentages: ${needle}`);
  }
  // Wide measured bar: all five extreme chips fit via compact density, no +K badge.
  await act(async () => {
    nodesByTestID(renderer, "host-resources-bar")[0].props.onLayout({ nativeEvent: { layout: { width: 344 } } });
  });
  await settle(2);
  const wideChips = nodesByTestID(renderer, "host-resources-summary").flatMap((node: any) =>
    node.findAll((n: any) => typeof n.type === "string" && typeof n.props?.testID === "string" && n.props.testID.startsWith("host-resources-summary-host-")));
  assert.equal(wideChips.length, 5, "wide bar shows all five chips when the budget fits them");
  assert.equal(nodesByTestID(renderer, "host-resources-summary-overflow").length, 0);
  await unmountStructure(renderer);
});

test("R148-r2 X-02 structure: long host name in expanded row shrinks with single-line tail ellipsis inside hidden-overflow parent while right metric columns stay flexShrink:0", async () => {
  resetR148Globals();
  const longLabel = "research-workstation-alpha-lab-001";
  registerHosts([{ serverId: "srv-long", label: longLabel }], { "srv-long": snapshot("srv-long") });
  const renderer = await renderStructure(h(HostResourcesSidebarItem, barProps()));
  await settle();
  assert.equal(nodesByTestID(renderer, "host-resources-row-srv-long").length, 0, "default collapsed");
  await act(async () => { nodesByTestID(renderer, "host-resources-summary")[0].props.onPress(); });
  const row = nodesByTestID(renderer, "host-resources-row-srv-long")[0];
  assert.ok(row, "expanded row exists");
  const rowStyle = flattenStyle(row.props.style);
  assert.equal(rowStyle.minWidth, 0, "expanded row parent minWidth:0");
  assert.equal(rowStyle.overflow, "hidden", "expanded row parent clips any residual overflow");
  assert.ok(String(row.props.accessibilityLabel).includes(longLabel), "full long host name stays readable in row accessibilityLabel");
  for (const needle of ["CPU 44%", "3.5/8核", "内存 68%", "21.8/32G"]) {
    assert.ok(String(row.props.accessibilityLabel).includes(needle), `row aria keeps exact metrics: ${needle}`);
  }
  const name = nodesByTestID(renderer, "host-resources-row-name-srv-long")[0];
  const nameStyle = flattenStyle(name.props.style);
  assert.equal(name.props.numberOfLines, 1, "expanded host name is single-line");
  assert.equal(name.props.ellipsizeMode, "tail", "expanded host name ellipsizes at the tail");
  assert.equal(nameStyle.flexShrink, 1, "expanded host name can shrink");
  assert.equal(nameStyle.minWidth, 0, "expanded host name has minWidth:0 so flexbox can shrink it");
  assert.equal(textOf(name.children), longLabel, "name text node keeps the full original label (clipped only visually)");
  for (const metricTestID of [
    "host-resources-row-cpu-srv-long",
    "host-resources-row-cpu-exact-srv-long",
    "host-resources-row-mem-srv-long",
    "host-resources-row-mem-exact-srv-long",
  ]) {
    const metric = nodesByTestID(renderer, metricTestID)[0];
    assert.ok(metric, `${metricTestID} exists`);
    assert.equal(flattenStyle(metric.props.style).flexShrink, 0, `${metricTestID} stays flexShrink:0`);
  }
  await unmountStructure(renderer);
});

test("R148-r2 W-01 structure: cpuReady:true with cpuUsedCores:null shows CPU percentage only, never a fabricated 0.0/16核 exact value, while memory exact stays visible", async () => {
  resetR148Globals();
  const hostEntry = { serverId: "srv-w01", label: "公司-pc" };
  const snapshots = {
    "srv-w01": snapshot("srv-w01", {
      cpuCores: 16,
      cpuUsageRatio: 0.72,
      cpuUsedCores: null,
      cpuPercent: 72,
      cpuReady: true,
      totalMemMB: 65536,
      availMemMB: 23593,
      usedMemMB: 41943,
      memUsageRatio: 41943 / 65536,
      memPercent: 64,
      capacityState: "cruise",
    }),
  };
  registerHosts([hostEntry], snapshots);
  const renderer = await renderStructure(h(HostResourcesSidebarItem, barProps()));
  await settle();
  // Structure double fallback width is 304px (wide, >=302) — the fake exact column used to appear here.
  const summary = nodesByTestID(renderer, "host-resources-summary")[0];
  assert.ok(String(summary.props.accessibilityLabel).includes("公司-pc CPU 72%，内存 64%，41.0/64G"), "summary aria keeps honest percentage/memory semantics");
  assert.equal(String(summary.props.accessibilityLabel).includes("0.0/16核"), false, "summary aria never fabricates 0.0/16核");
  await act(async () => { summary.props.onPress(); });
  const row = nodesByTestID(renderer, "host-resources-row-srv-w01")[0];
  const rowText = textOf(row.children).replace(/\s+/g, " ").trim();
  assert.equal(rowText, "公司-pc CPU 72% 内存 64% 41.0/64G", `wide row degrades to CPU percentage while memory keeps exact value: ${rowText}`);
  assert.equal(rowText.includes("0.0/"), false);
  assert.equal(nodesByTestID(renderer, "host-resources-row-cpu-exact-srv-w01").length, 0, "no CPU exact column when cpuUsedCores is null");
  assert.equal(textOf(nodesByTestID(renderer, "host-resources-row-mem-exact-srv-w01")[0].children).trim(), "41.0/64G");
  assert.equal(nodesByTestID(renderer, "host-resources-row-cpu-srv-w01").length, 1);
  const rowLabel = String(row.props.accessibilityLabel);
  assert.ok(rowLabel.includes("CPU 72%") && rowLabel.includes("内存 64%，41.0/64G"), `row aria keeps honest metrics: ${rowLabel}`);
  assert.equal(rowLabel.includes("0.0/16核"), false, `row aria never fabricates 0.0/16核: ${rowLabel}`);
  await unmountStructure(renderer);
  // R148-r3 W-01: the popover now matches the expanded row — the known 72% stays a real
  // percentage with a 72% amber fill bar; only the missing used-core slot becomes an honest dash.
  const detailRenderer = await renderStructure(h(HostResourcesDetailPopover, { theme, host, layout, close: () => {}, openScreen: () => {} } as any));
  await settle();
  const detailBody = textOf(detailRenderer.toJSON());
  assert.ok(detailBody.includes("跨主机实时资源"));
  assert.ok(detailBody.includes("72% · 已用 — / 共 16 核"), `detail keeps the known 72% and marks only the missing used cores with an honest —: ${detailBody}`);
  assert.equal(detailBody.includes("采样中…"), false, `known 72% must never be mislabeled as 采样中…: ${detailBody}`);
  assert.ok(detailBody.includes("64% · 已用 41.0 GB / 共 64.0 GB"));
  const detailCpuBar = flattenStyle(nodesByTestID(detailRenderer, "host-resources-detail-bar-cpu")[0].props.style);
  assert.equal(detailCpuBar.width, "72%", "detail CPU fill bar uses the known 72% instead of 0px");
  // R164 c-26: detail/drawer progress bars use the single mixed usage-intensity gradient.
  assert.equal(detailCpuBar.backgroundColor, "#c25e0a", "72% detail fill uses the warning amber ramp (65% #d97706 → 84% #9a3412)");
  assert.equal(detailBody.includes("已用 0.0 核"), false);
  assert.equal(detailBody.includes("0% ·"), false);
  await unmountStructure(detailRenderer);
});

test("R148-r2 S-02: summary toggle exposes boolean accessibilityState.expanded and every refresh-interval button exposes exclusive boolean accessibilityState.selected", async () => {
  resetR148Globals();
  registerHosts([{ serverId: "srv-a", label: "公司-笔记本" }], { "srv-a": snapshot("srv-a") });
  const renderer = await renderStructure(h(HostResourcesSidebarItem, barProps()));
  await settle();
  const summary = () => nodesByTestID(renderer, "host-resources-summary")[0];
  assert.strictEqual(summary().props.accessibilityState?.expanded, false, "collapsed summary accessibilityState.expanded is boolean false");
  await act(async () => { summary().props.onPress(); });
  assert.strictEqual(summary().props.accessibilityState?.expanded, true, "expanded summary accessibilityState.expanded is boolean true");
  await act(async () => { summary().props.onPress(); });
  assert.strictEqual(summary().props.accessibilityState?.expanded, false, "collapsed again accessibilityState.expanded is boolean false");
  await unmountStructure(renderer);

  const popoverRenderer = await renderStructure(h(HostResourcesDetailPopover, { theme, host, layout, close: () => {}, openScreen: () => {} } as any));
  await settle();
  const selectedState = (seconds: number) => nodesByTestID(popoverRenderer, `host-resources-interval-${seconds}`)[0].props.accessibilityState?.selected;
  for (const seconds of [5, 10, 15, 30]) {
    assert.strictEqual(typeof selectedState(seconds), "boolean", `interval ${seconds}s exposes a boolean selected state`);
    assert.strictEqual(selectedState(seconds), seconds === 10, `only default 10s interval starts selected (${seconds}s)`);
  }
  await act(async () => { nodesByTestID(popoverRenderer, "host-resources-interval-5")[0].props.onPress(); });
  for (const seconds of [5, 10, 15, 30]) {
    assert.strictEqual(typeof selectedState(seconds), "boolean", `interval ${seconds}s keeps boolean selected state after switch`);
    assert.strictEqual(selectedState(seconds), seconds === 5, `after clicking 5s only 5s is selected (${seconds}s)`);
  }
  await unmountStructure(popoverRenderer);
});
