/**
 * R188 — desktop popover structure contract (supersedes the R168 2×2 bordered-card pane).
 * One quiet list panel, title actions with readable names/titles, fixed columns and row order.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { act } from "react-test-renderer";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { AppState } from "../../scripts/ui-structure/rn-mock.tsx";
import { HostResourcesDetailPopover } from "../../client/host-resources.tsx";
import { registerHostResourcesExecutor } from "../../client/host-resources-pool.ts";
import { resetSharedHostResourcesRuntime, getSharedHostResourcesRuntime } from "../../client/host-resources-store.ts";

const theme: any = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", surface3: "#e4e4e7",
    border: "#e4e4e7", foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A",
    accentForeground: "#ffffff", statusSuccess: "#20744A", statusWarning: "#d4a44a", statusDanger: "#b04138",
  },
  fontSize: { sm: 12, base: 14, lg: 16, xl: 18, "2xl": 20, "3xl": 24, "4xl": 30, content: 14, code: 12 },
};
const layout = { compact: false, platform: "web" as const };
const host = { id: "srv-green", label: "公司-pc" };
const HOSTS = [
  { serverId: "srv-green", label: "公司-pc" },
  { serverId: "srv-small", label: "公司-笔记本" },
  { serverId: "srv-wait", label: "家里-pc" },
  { serverId: "srv-red", label: "公司-pc-cage" },
  { serverId: "srv-long", label: "公司-华东区域-超长名称-高性能计算节点-0007" },
];

function snapshot(serverId: string, cpuAvg: number, short: number, cores: number, availMB: number, runningCount: number, totalMemMB = 32768): any {
  const usedMemMB = totalMemMB - availMB;
  return {
    serverId, hostname: `${serverId}-host`, platform: "win32", cpuCores: cores,
    cpuUsageRatio: short, cpuUsedCores: Number((short * cores).toFixed(1)), cpuPercent: Math.round(short * 100), cpuReady: true,
    cpuAvg60s: cpuAvg, cpuAvg60sSpanMs: 60_000,
    totalMemMB, availMemMB: availMB, usedMemMB, memUsageRatio: usedMemMB / totalMemMB, memPercent: Math.round((usedMemMB / totalMemMB) * 100),
    containerCapped: false, capacityState: "open", hostRole: "interactive", runningCount, dshRunningCount: 0, sampledAt: Date.now(),
  };
}
const SNAPSHOTS: Record<string, any> = {
  "srv-green": snapshot("srv-green", 0.20, 0.20, 16, 24576, 1),
  "srv-small": snapshot("srv-small", 0.47, 0.47, 8, 22528, 0),
  "srv-wait": snapshot("srv-wait", 0.57, 0.57, 8, 24576, 0),
  "srv-red": snapshot("srv-red", 0.72, 0.72, 8, 22528, 0),
  "srv-long": snapshot("srv-long", 1.0, 1.0, 16, 134656, 128, 262144),
};

function flattenStyle(style: any): Record<string, any> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  return style && typeof style === "object" ? style : {};
}
function textOf(node: any): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (Array.isArray(node.children)) return node.children.map(textOf).join("");
  if (node.props && node.props.children !== undefined) return textOf(node.props.children);
  return "";
}
function nodesByTestID(renderer: any, testID: string) {
  return renderer.root.findAll((node: any) => typeof node.type === "string" && node.props?.testID === testID);
}
function nodeByTestID(renderer: any, testID: string) {
  const nodes = nodesByTestID(renderer, testID);
  assert.equal(nodes.length, 1, `expected exactly one node with testID ${testID}, got ${nodes.length}`);
  return nodes[0];
}
async function settle(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
}
function controllerView(paused: boolean): any {
  return { version: 1, role: "controller", generatedAt: new Date().toISOString(), doorbellPaused: paused, summaryLine: "当前无任务被主机资源卡住 · 1 个会话在跑", hosts: [], doorbells: [] };
}

test("R188 PC popover (replaces 2×2 cards): one unified list with fixed desktop columns/row height, quiet title actions and inline settings", async () => {
  resetSharedHostResourcesRuntime(globalThis as any);
  delete (globalThis as any)[Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-pool.v1")];
  resetHarness();
  AppState.__reset();
  harness.hosts = HOSTS.map((entry) => ({ ...entry, status: "online" }));
  let paused = false;
  const controls: any[] = [];
  for (const entry of HOSTS) {
    registerHostResourcesExecutor(async () => SNAPSHOTS[entry.serverId], globalThis as any, {
      invokeView: async () => controllerView(paused),
      invokeControl: async (input: any) => { controls.push(input); if (input?.action === "set_paused") paused = input.paused === true; return controllerView(paused); },
    }).setServerId(entry.serverId);
  }
  const renderer = await renderStructure(h(HostResourcesDetailPopover as any, { theme, host, layout, close: () => {}, openScreen: () => {} }));
  try {
    await settle();
    assertCleanStructure(renderer.toJSON());
    assert.equal(nodesByTestID(renderer, "host-capacity-panel").length, 1, "one panel");
    assert.equal(nodesByTestID(renderer, "host-resources-popover").length, 1);
    // Old bordered-card / 2×2 grid DOM contracts are gone.
    assert.equal(renderer.root.findAll((node: any) => typeof node.props?.testID === "string" && /^host-resources-pc-card-|^host-resources-detail-host-/.test(node.props.testID)).length, 0);
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-title")), "主机");
    const panelText = textOf(nodeByTestID(renderer, "host-capacity-panel"));
    for (const forbidden of ["优先派", "推荐顺序", "排名", "台可承接", "还能接"]) assert.equal(panelText.includes(forbidden), false, `forbidden copy ${forbidden}`);
    // Title actions: icon-only vector buttons with readable names and hover titles.
    for (const [key, label, icon] of [["refresh", "立即刷新", "RefreshCw"], ["pause-toggle", "暂停唤醒", "Pause"], ["settings-toggle", "设置", "Settings"]] as const) {
      const button = nodeByTestID(renderer, `host-resources-${key}`);
      assert.equal(button.props.accessibilityLabel, label);
      assert.equal(button.props.title, label);
      assert.equal(textOf(button), "", "icon-only button has no visible text");
      assert.equal(button.findAll((node: any) => node.type === "Icon")[0].props.name, icon);
    }
    // Column header appears once with the three metric labels.
    assert.equal(nodesByTestID(renderer, "host-capacity-columns").length, 1);
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-col-cpu")), "剩余 CPU");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-col-mem")), "剩余内存");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-col-sessions")), "会话");
    // Fixed row order (never sorted by load) and real-judge conclusions.
    const rows = HOSTS.map((entry) => nodeByTestID(renderer, `host-capacity-row-${entry.serverId}`));
    assert.deepEqual(rows.map((row) => row.props.testID), HOSTS.map((entry) => `host-capacity-row-${entry.serverId}`));
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-verdict-srv-green")), "可承接");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-verdict-srv-small")), "仅小任务");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-verdict-srv-wait")), "稍后再派");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-verdict-srv-red")), "不可承接");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-verdict-srv-long")), "不可承接");
    // Desktop geometry: row 48px; name 96, CPU 88, memory 96, sessions 30, column gap 20.
    const rowStyle = flattenStyle(rows[0].props.style);
    assert.equal(rowStyle.height, 48);
    assert.equal(rowStyle.gap, 20);
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-name-srv-green").props.style).width, 96);
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-cpu-col-srv-green").props.style).width, 88);
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-mem-col-srv-green").props.style).width, 96);
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-sessions-srv-green").props.style).width, 30);
    // R190 extreme row values: used 100% CPU -> 0% remaining (empty battery), 128.5GB net available
    // memory remaining, 128 sessions, long name ellipsized.
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-cpu-value-srv-long")), "0");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-mem-value-srv-long")), "128.5");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-sessions-srv-long")), "128");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-name-srv-long").props.style).overflow, "hidden");
    assert.equal(nodeByTestID(renderer, "host-capacity-name-srv-long").props.numberOfLines, 1);
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-cpu-fill-srv-long").props.style).width, "0%");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-cpu-value-srv-green")), "80");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-mem-value-srv-green")), "21.0");
    // Accessible hover text carries conclusion, real reason and secondary instantaneous/total values.
    const longRow = nodeByTestID(renderer, "host-capacity-row-srv-long");
    const aria = String(longRow.props.accessibilityLabel);
    assert.ok(aria.includes("结论：不可承接"));
    assert.ok(aria.includes("原因：CPU 剩余持续偏低"));
    assert.ok(aria.includes("已统计") === false && aria.includes("60 秒平均"));
    assert.ok(aria.includes("剩余可派余量"));
    assert.ok(aria.includes("CPU 剩余 0%"));
    assert.ok(aria.includes("内存剩余 128.5 GB"));
    assert.ok(aria.includes("128 个会话"));
    assert.ok(aria.includes("瞬时 CPU"));
    assert.ok(aria.includes("内存总量 256.0 GB"));
    assert.equal(longRow.props.title, aria);
    assert.equal(longRow.props["aria-expanded"], undefined, "desktop rows do not expand a supplemental line");
    // Trigger colours: only CPU on 仅小任务/稍后再派/不可承接; memory stays neutral; green text ordinary foreground.
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-verdict-srv-green").props.style).color, theme.colors.foreground);
    for (const id of ["srv-small", "srv-wait"]) {
      assert.equal(flattenStyle(nodeByTestID(renderer, `host-capacity-cpu-value-${id}`).props.style).color, "#b45309");
      assert.equal(flattenStyle(nodeByTestID(renderer, `host-capacity-mem-value-${id}`).props.style).color, theme.colors.foreground);
    }
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-cpu-value-srv-red").props.style).color, "#b04138");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-mem-value-srv-red").props.style).color, theme.colors.foreground);
    // High memory percentage never colours by an old 65/85 threshold: green all normal rows stay neutral.
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-cpu-value-srv-green").props.style).color, theme.colors.foreground);
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-mem-value-srv-green").props.style).color, theme.colors.foreground);
    // Inline settings row default collapsed; opens below title with interval+style, default 10s, closes.
    assert.equal(nodesByTestID(renderer, "host-resources-settings-row").length, 0);
    await act(async () => { nodeByTestID(renderer, "host-resources-settings-toggle").props.onPress(); });
    await settle();
    const settings = nodeByTestID(renderer, "host-resources-settings-row");
    assert.ok(textOf(settings).includes("刷新间隔"));
    assert.equal(nodeByTestID(renderer, "host-resources-interval-10").props.accessibilityState.selected, true);
    for (const seconds of [5, 10, 15, 30]) nodeByTestID(renderer, `host-resources-interval-${seconds}`);
    nodeByTestID(renderer, "host-resources-style-bars");
    nodeByTestID(renderer, "host-resources-style-rings");
    await act(async () => { nodeByTestID(renderer, "host-resources-settings-toggle").props.onPress(); });
    await settle();
    assert.equal(nodesByTestID(renderer, "host-resources-settings-row").length, 0);
    // Pause/resume updates runtime through the existing control RPC.
    await act(async () => { nodeByTestID(renderer, "host-resources-pause-toggle").props.onPress(); });
    await settle();
    assert.deepEqual(controls.at(-1), { action: "set_paused", paused: true });
    assert.equal(getSharedHostResourcesRuntime().getState().orchestratorView?.doorbellPaused, true);
    assert.equal(nodeByTestID(renderer, "host-resources-pause-toggle").props.accessibilityLabel, "恢复唤醒");
    assertCleanStructure(renderer.toJSON());
  } finally { await unmountStructure(renderer); }
});
