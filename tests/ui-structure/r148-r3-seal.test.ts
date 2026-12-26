/**
 * R148 r3 final-seal closures:
 *  1. S-02 — explicit web aria-expanded / aria-selected props (real RNW 0.21.2 Pressable does not
 *     synthesize them from accessibilityState) while keeping accessibilityState for native hosts.
 *  2. W-01 — known cpuReady:true + cpuPercent:50 with cpuUsedCores:null renders the same 50%
 *     percentage, 50% fill bar and severity color in the popover as in the expanded row; only the
 *     missing used-core slot is an honest dash. cpuReady:false stays 采样中 / 0% muted.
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
    cpuCores: 16,
    cpuUsageRatio: 0.5,
    cpuUsedCores: 4.0,
    cpuPercent: 50,
    cpuReady: true,
    totalMemMB: 32768,
    availMemMB: 19661,
    usedMemMB: 13107,
    memUsageRatio: 13107 / 32768,
    memPercent: 40,
    containerCapped: false,
    capacityState: "cruise",
    sampledAt: 1_000,
    ...overrides,
  };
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

test("R148-r3 S-02 web: summary row exposes explicit aria-expanded and interval buttons expose exclusive explicit aria-selected while retaining accessibilityState for native hosts", async () => {
  resetR148Globals();
  harness.hosts = [{ serverId: "srv-a", label: "公司-笔记本", status: "online" }];
  registerHostResourcesExecutor(async () => snapshot("srv-a"), globalThis as any).setServerId("srv-a");
  const renderer = await renderStructure(h(HostResourcesSidebarItem, barProps()));
  await settle();
  assertCleanStructure(renderer.toJSON());
  const summary = () => nodesByTestID(renderer, "host-resources-summary")[0];
  // Native accessibilityState remains intact (React Native hosts read this).
  assert.strictEqual(summary().props.accessibilityState?.expanded, false, "native accessibilityState.expanded=false retained");
  // Explicit RNW web prop must be a real boolean attribute source, not synthesized from state.
  assert.strictEqual(summary().props["aria-expanded"], false, "summary Pressable must pass explicit aria-expanded={false}");
  await act(async () => { summary().props.onPress(); });
  assert.strictEqual(summary().props.accessibilityState?.expanded, true, "native accessibilityState.expanded=true retained when expanded");
  assert.strictEqual(summary().props["aria-expanded"], true, "summary Pressable must pass explicit aria-expanded={true} when expanded");
  await act(async () => { summary().props.onPress(); });
  assert.strictEqual(summary().props.accessibilityState?.expanded, false);
  assert.strictEqual(summary().props["aria-expanded"], false);
  await unmountStructure(renderer);

  const popoverRenderer = await renderStructure(h(HostResourcesDetailPopover, { theme, host, layout, close: () => {}, openScreen: () => {} } as any));
  await settle();
  const interval = (seconds: number) => nodesByTestID(popoverRenderer, `host-resources-interval-${seconds}`)[0];
  for (const seconds of [5, 10, 15, 30]) {
    assert.strictEqual(interval(seconds).props.accessibilityState?.selected, seconds === 10, `native accessibilityState.selected retained (${seconds}s)`);
    assert.strictEqual(interval(seconds).props["aria-selected"], seconds === 10, `interval ${seconds}s must pass explicit boolean aria-selected`);
  }
  await act(async () => { interval(5).props.onPress(); });
  for (const seconds of [5, 10, 15, 30]) {
    assert.strictEqual(interval(seconds).props.accessibilityState?.selected, seconds === 5, `native selected state after clicking 5s (${seconds}s)`);
    assert.strictEqual(interval(seconds).props["aria-selected"], seconds === 5, `explicit aria-selected after clicking 5s (${seconds}s)`);
  }
  await unmountStructure(popoverRenderer);
});

test("R148-r3 W-01 UI: known cpuReady:true cpuPercent:50 with cpuUsedCores:null shows unified 50% percentage, 50% fill bar and severity color in the popover matching the expanded row", async () => {
  resetR148Globals();
  harness.hosts = [{ serverId: "srv-w50", label: "公司-pc", status: "online" }];
  registerHostResourcesExecutor(async () => snapshot("srv-w50", {
    cpuCores: 16,
    cpuReady: true,
    cpuUsageRatio: 0.5,
    cpuUsedCores: null,
    cpuPercent: 50,
    memPercent: 40,
    memUsageRatio: 13107 / 32768,
    usedMemMB: 13107,
    availMemMB: 19661,
    totalMemMB: 32768,
  }), globalThis as any).setServerId("srv-w50");
  const renderer = await renderStructure(h(HostResourcesSidebarItem, barProps()));
  await settle();
  const summary = nodesByTestID(renderer, "host-resources-summary")[0];
  assert.ok(String(summary.props.accessibilityLabel).includes("公司-pc CPU 50%，内存 40%，12.8/32G"), `summary aria keeps known 50%: ${summary.props.accessibilityLabel}`);
  assert.equal(String(summary.props.accessibilityLabel).includes("0.0/16核"), false);
  await act(async () => { summary.props.onPress(); });
  const row = nodesByTestID(renderer, "host-resources-row-srv-w50")[0];
  const rowText = textOf(row.children).replace(/\s+/g, " ").trim();
  assert.equal(rowText, "公司-pc CPU 50% 内存 40% 12.8/32G", `expanded row already shows known 50% with honest memory exact: ${rowText}`);
  assert.equal(rowText.includes("采样中"), false);
  assert.equal(rowText.includes("0.0/16核"), false);
  assert.equal(nodesByTestID(renderer, "host-resources-row-cpu-exact-srv-w50").length, 0);
  assert.equal(String(row.props.accessibilityLabel).includes("CPU 50%"), true);
  assert.equal(String(row.props.accessibilityLabel).includes("0.0/16核"), false);
  await unmountStructure(renderer);

  const detailRenderer = await renderStructure(h(HostResourcesDetailPopover, { theme, host, layout, close: () => {}, openScreen: () => {} } as any));
  await settle();
  const detailBody = textOf(detailRenderer.toJSON());
  assert.ok(detailBody.includes("跨主机实时资源"));
  assert.ok(detailBody.includes("50% · 已用 — / 共 16 核"), `popover keeps known 50% and shows — only in the missing used-core slot: ${detailBody}`);
  assert.ok(detailBody.includes("40% · 已用 12.8 GB / 共 32.0 GB"), "memory exact value stays intact");
  assert.equal(detailBody.includes("采样中…"), false, `known 50% must never be mislabeled as 采样中…: ${detailBody}`);
  assert.equal(/(^|[^\d])0% ·/.test(detailBody), false);
  assert.equal(detailBody.includes("已用 0.0 核"), false);
  const cpuBar = flattenStyle(nodesByTestID(detailRenderer, "host-resources-detail-bar-cpu")[0].props.style);
  assert.equal(cpuBar.width, "50%", "known 50% fills the CPU bar to 50%, never 0px");
  // R164 c-26: normal-band progress bars use the neutral gray intensity ramp, never semantic green.
  assert.equal(cpuBar.backgroundColor, "#35363b", "50% CPU uses the light neutral graphic ramp (0% #9ca3af → 64% #18181b)");
  const memBar = flattenStyle(nodesByTestID(detailRenderer, "host-resources-detail-bar-mem")[0].props.style);
  assert.equal(memBar.width, "40%");
  assert.equal(memBar.backgroundColor, "#4a4c53", "40% memory uses the light neutral graphic ramp");
  await unmountStructure(detailRenderer);
});

test("R148-r3 W-01 honesty: cpuReady:false stays 采样中 with 0% muted fill in the popover and — in the row, never a fabricated 0% or 0.0 core value", async () => {
  resetR148Globals();
  harness.hosts = [{ serverId: "srv-wsampling", label: "采样机", status: "online" }];
  registerHostResourcesExecutor(async () => snapshot("srv-wsampling", {
    cpuCores: 16,
    cpuReady: false,
    cpuUsageRatio: null,
    cpuUsedCores: null,
    cpuPercent: null,
    totalMemMB: 16384,
    availMemMB: 1966,
    usedMemMB: 14418,
    memUsageRatio: 14418 / 16384,
    memPercent: 88,
    capacityState: "unknown",
  }), globalThis as any).setServerId("srv-wsampling");
  const renderer = await renderStructure(h(HostResourcesSidebarItem, barProps()));
  await settle();
  const summary = nodesByTestID(renderer, "host-resources-summary")[0];
  assert.ok(String(summary.props.accessibilityLabel).includes("采样机 CPU 采样中…，内存 88%，14.1/16G"));
  assert.equal(/CPU\s*0%/.test(String(summary.props.accessibilityLabel)), false);
  await act(async () => { summary.props.onPress(); });
  const row = nodesByTestID(renderer, "host-resources-row-srv-wsampling")[0];
  const rowText = textOf(row.children).replace(/\s+/g, " ").trim();
  assert.equal(rowText, "采样机 CPU — 内存 88% 14.1/16G", `cpuReady:false row stays honest — placeholder: ${rowText}`);
  assert.equal(rowText.includes("采样中"), false);
  assert.equal(rowText.includes("CPU 0%"), false);
  assert.equal(rowText.includes("0.0/"), false);
  await unmountStructure(renderer);
  const detailRenderer = await renderStructure(h(HostResourcesDetailPopover, { theme, host, layout, close: () => {}, openScreen: () => {} } as any));
  await settle();
  const detailBody = textOf(detailRenderer.toJSON());
  assert.ok(detailBody.includes("采样中…"), `cpuReady:false popover stays 采样中…: ${detailBody}`);
  assert.ok(detailBody.includes("88% · 已用 14.1 GB / 共 16.0 GB"));
  assert.equal(detailBody.includes("0% ·"), false);
  assert.equal(detailBody.includes("已用 0.0 核"), false);
  const cpuBar = flattenStyle(nodesByTestID(detailRenderer, "host-resources-detail-bar-cpu")[0].props.style);
  assert.equal(cpuBar.width, "0%", "cpuReady:false fills 0%");
  assert.equal(cpuBar.backgroundColor, theme.colors.foregroundMuted, "cpuReady:false uses the unavailable muted fill");
  const memBar = flattenStyle(nodesByTestID(detailRenderer, "host-resources-detail-bar-mem")[0].props.style);
  assert.equal(memBar.width, "88%");
  assert.equal(memBar.backgroundColor, "#cf2424", "88% memory uses the light danger red ramp (85% #dc2626 → 100% #991b1b)");
  await unmountStructure(detailRenderer);
});
