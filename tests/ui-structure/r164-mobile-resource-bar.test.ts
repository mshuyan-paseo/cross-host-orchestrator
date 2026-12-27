/**
 * R188 — runtime structure/interaction contracts for the mobile collapsed strip and the
 * redesigned unified host list drawer. The old R164 usage-gradient expectations are superseded
 * by scheduler-verdict colours, shape-coded dots and the single quiet list.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { act } from "react-test-renderer";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { AppState } from "../../scripts/ui-structure/rn-mock.tsx";
import * as HostResourcesModule from "../../client/host-resources.tsx";
import { registerHostResourcesExecutor } from "../../client/host-resources-pool.ts";
import { resetSharedHostResourcesRuntime, getSharedHostResourcesRuntime } from "../../client/host-resources-store.ts";

const lightTheme: any = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", surface3: "#e4e4e7",
    border: "#e4e4e7", foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A",
    accentForeground: "#ffffff", statusSuccess: "#20744A", statusWarning: "#d4a44a", statusDanger: "#b04138",
  },
  fontSize: { sm: 12, base: 14, lg: 16, xl: 18, "2xl": 20, "3xl": 24, "4xl": 30, content: 14, code: 12 },
};
const darkTheme: any = {
  colors: {
    ...lightTheme.colors, surface0: "#0b0b0e", surface1: "#131318", surface2: "#1b1b22", surface3: "#2a2a33",
    foreground: "#f4f4f5", foregroundMuted: "#a1a1aa", border: "#27272a", statusWarning: "#fbbf24", statusDanger: "#f87171",
  },
  fontSize: lightTheme.fontSize,
};

const HOST_LIST = [
  { serverId: "srv-green", label: "公司-pc" },
  { serverId: "srv-small", label: "公司-笔记本" },
  { serverId: "srv-wait", label: "家里-pc" },
  { serverId: "srv-red", label: "公司-pc-cage" },
];

function snapshot(serverId: string, cpuAvg: number, short: number, cores: number, availMB: number, runningCount: number): any {
  const totalMemMB = 32768;
  const usedMemMB = totalMemMB - availMB;
  return {
    serverId, hostname: `${serverId}-host`, platform: "win32", cpuCores: cores,
    cpuUsageRatio: short, cpuUsedCores: Number((short * cores).toFixed(1)), cpuPercent: Math.round(short * 100), cpuReady: true,
    cpuAvg60s: cpuAvg, cpuAvg60sSpanMs: 60_000,
    totalMemMB, availMemMB: availMB, usedMemMB, memUsageRatio: usedMemMB / totalMemMB, memPercent: Math.round((usedMemMB / totalMemMB) * 100),
    containerCapped: false, capacityState: "open", hostRole: "interactive", runningCount, dshRunningCount: 0, sampledAt: Date.now(),
  };
}

// R196 real judge conclusions: 20% used (80% rem) → 可承接, 65% used (35% rem) → 仅小任务, 75% used (25% rem) → 稍后再派, 86% used (14% rem) → 不可承接.
const SNAPSHOTS: Record<string, any> = {
  "srv-green": snapshot("srv-green", 0.20, 0.20, 16, 24576, 1),
  "srv-small": snapshot("srv-small", 0.65, 0.65, 8, 22528, 0),
  "srv-wait": snapshot("srv-wait", 0.75, 0.75, 8, 24576, 0),
  "srv-red": snapshot("srv-red", 0.86, 0.86, 8, 22528, 0),
};

function resetGlobals() {
  resetSharedHostResourcesRuntime(globalThis as any);
  delete (globalThis as any)[Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-pool.v1")];
  delete (globalThis as any)[Symbol.for("paseo.plugin.cross-host-orchestrator.mobile-resource-bar-style.runtime.v1")];
  resetHarness();
  AppState.__reset();
}

async function settle(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
  }
}

function textOf(node: any): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (Array.isArray(node.children)) return node.children.map(textOf).join("");
  if (node.props && node.props.children !== undefined) return textOf(node.props.children);
  return "";
}

function flattenStyle(style: any): Record<string, any> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  return style && typeof style === "object" ? style : {};
}

function nodesByTestID(renderer: any, testID: string) {
  return renderer.root.findAll((node: any) => typeof node.type === "string" && node.props?.testID === testID);
}

function nodeByTestID(renderer: any, testID: string) {
  const nodes = nodesByTestID(renderer, testID);
  assert.equal(nodes.length, 1, `expected exactly one node with testID ${testID}, got ${nodes.length}`);
  return nodes[0];
}

function controllerView(paused: boolean): any {
  return {
    version: 1, role: "controller", generatedAt: new Date().toISOString(), doorbellPaused: paused,
    summaryLine: paused ? "自动唤醒已暂停 · 共 1 个会话在跑" : "当前无任务被主机资源卡住 · 1 个会话在跑",
    hosts: [], doorbells: [],
  };
}

function registerHosts(options: { withView?: boolean } = {}) {
  harness.hosts = HOST_LIST.map((entry) => ({ ...entry, status: "online" }));
  const state = { paused: false, controls: [] as any[] };
  for (const entry of HOST_LIST) {
    const registration = registerHostResourcesExecutor(async () => SNAPSHOTS[entry.serverId], globalThis as any, options.withView ? {
      invokeView: async () => controllerView(state.paused),
      invokeControl: async (input: any) => {
        state.controls.push(input);
        if (input?.action === "set_paused") state.paused = input.paused === true;
        return controllerView(state.paused);
      },
    } : undefined);
    registration.setServerId(entry.serverId);
  }
  return state;
}

function mobileSlot(theme: any = lightTheme) {
  return h(HostResourcesModule.MobileHostResourceBarSlot as any, { theme, layout: { compact: true, platform: "web" }, hosts: harness.hosts } as any);
}

test("R188 mobile slot: wide desktop renders null; compact strip shows shape-coded verdict dots, neutral/triggered numbers and accessible conclusions", async () => {
  resetGlobals();
  registerHosts();
  const wide = await renderStructure(h(HostResourcesModule.MobileHostResourceBarSlot as any, { theme: lightTheme, layout: { compact: false, platform: "web" }, hosts: harness.hosts } as any));
  try {
    await settle();
    assert.equal(wide.toJSON(), null, "wide desktop renders zero mobile bars");
  } finally { await unmountStructure(wide); }

  resetGlobals();
  registerHosts();
  const renderer = await renderStructure(mobileSlot(lightTheme));
  try {
    await settle();
    assertCleanStructure(renderer.toJSON());
    const bar = nodeByTestID(renderer, "host-resource-bar");
    assert.equal(textOf(bar).includes("优先派"), false);
    const summary = nodeByTestID(renderer, "host-resource-summary");
    const aria = String(summary.props.accessibilityLabel);
    assert.ok(aria.includes("公司-pc，结论：可承接"));
    assert.ok(aria.includes("公司-笔记本，结论：仅小任务"));
    assert.ok(aria.includes("家里-pc，结论：稍后再派"));
    assert.ok(aria.includes("公司-pc-cage，结论：不可承接"));
    assert.equal(summary.props.title, aria, "hover title carries the same conclusion text");
    assertCleanStructure(renderer.toJSON());

    // R196: CPU shows floored remaining percent from the real 60s average (used 20/65/75/86 -> 80/35/25/14);
    // memory shows floored physical remaining percent (24576/32768=75, 22528/32768=68.75->68).
    assert.equal(textOf(nodeByTestID(renderer, "host-resource-value-cpu-srv-green")), "80");
    assert.equal(textOf(nodeByTestID(renderer, "host-resource-value-mem-srv-green")), "75");
    assert.equal(textOf(nodeByTestID(renderer, "host-resource-value-cpu-srv-small")), "35");
    assert.equal(textOf(nodeByTestID(renderer, "host-resource-value-mem-srv-small")), "68");
    assert.equal(textOf(nodeByTestID(renderer, "host-resource-value-cpu-srv-wait")), "25");
    assert.equal(textOf(nodeByTestID(renderer, "host-resource-value-mem-srv-wait")), "75");
    assert.equal(textOf(nodeByTestID(renderer, "host-resource-value-cpu-srv-red")), "14");
    assert.equal(textOf(nodeByTestID(renderer, "host-resource-value-mem-srv-red")), "68");

    // Green dot is solid success; all numbers/meters stay neutral.
    const greenDot = flattenStyle(nodeByTestID(renderer, "host-resource-chip-dot-srv-green").props.style);
    assert.equal(greenDot.backgroundColor, "#20744A");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-value-cpu-srv-green").props.style).color, "#1a1a1e");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-meter-cpu-fill-srv-green").props.style).backgroundColor, "#a1a1aa");
    // 仅小任务: half-filled hollow warning circle; only triggered CPU turns warning, memory stays neutral.
    const smallDot = flattenStyle(nodeByTestID(renderer, "host-resource-chip-dot-srv-small").props.style);
    assert.equal(smallDot.backgroundColor, "transparent");
    assert.equal(smallDot.borderColor, "#b45309");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-value-cpu-srv-small").props.style).color, "#b45309");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-value-mem-srv-small").props.style).color, "#1a1a1e");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-meter-cpu-fill-srv-small").props.style).backgroundColor, "#b45309");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-meter-mem-fill-srv-small").props.style).backgroundColor, "#a1a1aa");
    // 稍后再派: hollow warning circle; CPU warning, memory neutral.
    const waitDot = flattenStyle(nodeByTestID(renderer, "host-resource-chip-dot-srv-wait").props.style);
    assert.equal(waitDot.backgroundColor, "transparent");
    assert.equal(waitDot.borderColor, "#b45309");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-value-cpu-srv-wait").props.style).color, "#b45309");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-value-mem-srv-wait").props.style).color, "#1a1a1e");
    // 不可承接: solid danger rounded square; CPU danger, memory neutral.
    const redDot = flattenStyle(nodeByTestID(renderer, "host-resource-chip-dot-srv-red").props.style);
    assert.equal(redDot.backgroundColor, "#b04138");
    assert.equal(redDot.borderRadius, 1.5);
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-value-cpu-srv-red").props.style).color, "#b04138");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-value-mem-srv-red").props.style).color, "#1a1a1e");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-meter-cpu-fill-srv-red").props.style).backgroundColor, "#b04138");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-meter-mem-fill-srv-red").props.style).backgroundColor, "#a1a1aa");
    // Old 65/85 gradient never appears: moderate memory 31%/38% and high CPU colour rules are verdict-only.
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-chip-name-srv-green").props.style).color, lightTheme.colors.foreground);
  } finally { await unmountStructure(renderer); }
});

test("R188 mobile drawer: one tap opens the unified list, vector icon actions, settings expand/collapse, interval and style switch work live", async () => {
  resetGlobals();
  const state = registerHosts({ withView: true });
  const renderer = await renderStructure(mobileSlot(lightTheme));
  try {
    await settle();
    await act(async () => { nodeByTestID(renderer, "host-resource-summary").props.onPress(); });
    await settle();
    assertCleanStructure(renderer.toJSON());
    const drawer = nodeByTestID(renderer, "host-resource-drawer");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-title")), "主机");
    assert.equal(nodesByTestID(renderer, "host-capacity-panel").length, 1, "single unified panel");
    assert.equal(nodesByTestID(renderer, "host-capacity-columns").length, 1, "column header only once");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-col-cpu")), "剩余 CPU");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-col-mem")), "剩余内存");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-col-sessions")), "会话");
    const drawerText = textOf(drawer);
    for (const forbidden of ["优先派", "推荐顺序", "排名", "台可承接"]) assert.equal(drawerText.includes(forbidden), false, `forbidden copy ${forbidden}`);
    for (const id of ["srv-green", "srv-small", "srv-wait", "srv-red"]) nodeByTestID(renderer, `host-capacity-row-${id}`);
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-verdict-srv-green")), "可承接");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-verdict-srv-small")), "仅小任务");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-verdict-srv-wait")), "稍后再派");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-verdict-srv-red")), "不可承接");
    // Expanded row height 56px; conclusion dot precedes the conclusion text as one group.
    const rowSmall = nodeByTestID(renderer, "host-capacity-row-srv-small");
    assert.equal(flattenStyle(rowSmall.props.style).minHeight, 56);
    const group = nodeByTestID(renderer, "host-capacity-verdict-group-srv-small");
    assert.equal(group.props.children[0].props.testID, "host-capacity-dot-srv-small");
    assert.equal(group.props.children[1].props.testID, "host-capacity-verdict-srv-small");
    // Conclusion colours: green text ordinary foreground; warning/danger text shares dot colour.
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-verdict-srv-green").props.style).color, lightTheme.colors.foreground);
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-dot-srv-green").props.style).backgroundColor, "#20744A");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-verdict-srv-small").props.style).color, "#b45309");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-verdict-srv-red").props.style).color, "#b04138");
    // Only the triggered CPU number/bar coloured; memory neutral; 2px bars.
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-cpu-value-srv-small").props.style).color, "#b45309");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-mem-value-srv-small").props.style).color, lightTheme.colors.foreground);
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-cpu-fill-srv-small").props.style).backgroundColor, "#b45309");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-mem-fill-srv-small").props.style).backgroundColor, "#a1a1aa");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-capacity-cpu-bar-srv-small").props.style).height, 2);
    const smallCpuFill = parseFloat(String(flattenStyle(nodeByTestID(renderer, "host-capacity-cpu-fill-srv-small").props.style).width));
    assert.ok(Math.abs(smallCpuFill - 35) < 0.01, `R196 CPU solid bar total equals true remaining (35%): ${smallCpuFill}%`);
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-cpu-value-srv-small")), "35");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-mem-value-srv-small")), (22528 / 1024).toFixed(1));
    // Mobile header actions: vector icons, readable names/titles, 44px hit areas.
    for (const [key, label, icon] of [["refresh", "立即刷新", "RefreshCw"], ["pause-toggle", "暂停唤醒", "Pause"], ["settings-toggle", "设置", "Settings"]] as const) {
      const button = nodeByTestID(renderer, `host-resource-${key}`);
      assert.equal(button.props.accessibilityLabel, label);
      assert.equal(button.props.title, label);
      const style = flattenStyle(button.props.style);
      assert.equal(style.width, 44);
      assert.equal(style.height, 44);
      const iconNode = button.findAll((node: any) => node.type === "Icon")[0];
      assert.equal(iconNode.props.name, icon);
    }
    // Settings inline row is absent by default; opens below title; interval default 10 selected.
    assert.equal(nodesByTestID(renderer, "host-resource-settings-row").length, 0);
    await act(async () => { nodeByTestID(renderer, "host-resource-settings-toggle").props.onPress(); });
    await settle();
    nodeByTestID(renderer, "host-resource-settings-row");
    for (const seconds of [5, 10, 15, 30]) nodeByTestID(renderer, `host-resource-interval-${seconds}`);
    assert.equal(nodeByTestID(renderer, "host-resource-interval-10").props.accessibilityState.selected, true);
    await act(async () => { nodeByTestID(renderer, "host-resource-interval-15").props.onPress(); });
    await settle();
    assert.equal(getSharedHostResourcesRuntime().getState().intervalSec, 15, "interval switch writes the single shared runtime preference");
    assert.equal(nodeByTestID(renderer, "host-resource-interval-15").props.accessibilityState.selected, true);
    // Style quick switch updates the mounted collapsed strip to concentric rings without remount.
    await act(async () => { nodeByTestID(renderer, "host-resource-style-rings").props.onPress(); });
    await settle();
    nodeByTestID(renderer, "host-resource-rings-srv-green");
    assert.equal(nodesByTestID(renderer, "host-resource-bars-srv-green").length, 0);
    await act(async () => { nodeByTestID(renderer, "host-resource-style-bars").props.onPress(); });
    await settle();
    nodeByTestID(renderer, "host-resource-bars-srv-green");
    // Settings collapses again.
    await act(async () => { nodeByTestID(renderer, "host-resource-settings-toggle").props.onPress(); });
    await settle();
    assert.equal(nodesByTestID(renderer, "host-resource-settings-row").length, 0);
    // Pause/resume: label flips, Play accent, control called.
    await act(async () => { nodeByTestID(renderer, "host-resource-pause-toggle").props.onPress(); });
    await settle();
    assert.deepEqual(state.controls.at(-1), { action: "set_paused", paused: true });
    const resumed = nodeByTestID(renderer, "host-resource-pause-toggle");
    assert.equal(resumed.props.accessibilityLabel, "恢复唤醒");
    assert.equal(resumed.findAll((node: any) => node.type === "Icon")[0].props.name, "Play");
    assert.equal(resumed.findAll((node: any) => node.type === "Icon")[0].props.color, lightTheme.colors.accent);
    assert.equal(textOf(resumed), "", "icon-only buttons carry no text");
    // Mobile row tap expands one supplemental line at most.
    assert.equal(nodesByTestID(renderer, "host-capacity-supplement-srv-small").length, 0);
    await act(async () => { nodeByTestID(renderer, "host-capacity-row-srv-small").props.onPress(); });
    await settle();
    const supp = nodeByTestID(renderer, "host-capacity-supplement-srv-small");
    assert.ok(textOf(supp).includes("CPU 仅剩 35%"));
    assert.equal(flattenStyle(supp.props.style).fontSize, 12);
    await act(async () => { nodeByTestID(renderer, "host-capacity-row-srv-wait").props.onPress(); });
    await settle();
    assert.equal(nodesByTestID(renderer, "host-capacity-supplement-srv-small").length, 0);
    nodeByTestID(renderer, "host-capacity-supplement-srv-wait");
    assertCleanStructure(renderer.toJSON());
  } finally { await unmountStructure(renderer); }
});

test("R188 dark: neutral numbers/rails follow the dark foreground, warning/danger only on triggers, reservation is a quiet gray segment", async () => {
  resetGlobals();
  registerHosts();
  const renderer = await renderStructure(mobileSlot(darkTheme));
  try {
    await settle();
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-value-cpu-srv-green").props.style).color, "#f4f4f5");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-meter-cpu-fill-srv-green").props.style).backgroundColor, "#71717a");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-chip-dot-srv-green").props.style).backgroundColor, "#4ade80");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-value-cpu-srv-small").props.style).color, "#f59e0b");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-meter-cpu-fill-srv-small").props.style).backgroundColor, "#f59e0b");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-value-mem-srv-small").props.style).color, "#f4f4f5");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-chip-dot-srv-red").props.style).backgroundColor, "#ff7b72");
    assert.equal(flattenStyle(nodeByTestID(renderer, "host-resource-value-cpu-srv-red").props.style).color, "#ff7b72");
    const model = await import("../../client/capacity-view-model.ts");
    assert.equal(model.capacityReservationColor(true), "#52525b");
    assert.equal(model.capacityReservationColor(false), "#d4d4d8");
  } finally { await unmountStructure(renderer); }
});

test("R188 settings↔mobile preference: settings-page radio and drawer quick switch stay one live device preference", async () => {
  resetGlobals();
  registerHosts({ withView: true });
  const renderer = await renderStructure(mobileSlot(lightTheme));
  try {
    await settle();
    await act(async () => { nodeByTestID(renderer, "host-resource-summary").props.onPress(); });
    await settle();
    await act(async () => { nodeByTestID(renderer, "host-resource-settings-toggle").props.onPress(); });
    await settle();
    await act(async () => { nodeByTestID(renderer, "host-resource-style-rings").props.onPress(); });
    await settle();
    const storage = await import("../../client/mobile-resource-bar-style.ts");
    assert.equal(storage.getMobileResourceBarStyle(), "rings");
    await act(async () => { nodeByTestID(renderer, "host-resource-style-bars").props.onPress(); });
    await settle();
    assert.equal(storage.getMobileResourceBarStyle(), "bars");
  } finally { await unmountStructure(renderer); }
});
