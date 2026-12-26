/**
 * R164 — runtime structure + interaction contracts for CHO's own mobile top resource bar,
 * the "主机资源与调度" drawer quick style switch, and the settings-page radio group.
 *
 * Rendered with the repo's existing react-test-renderer/RN string-mock architecture. No
 * react-native-web or other new runtime dependency is imported.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Fragment, createElement as h } from "react";
import { act } from "react-test-renderer";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { AppState } from "../../scripts/ui-structure/rn-mock.tsx";
import * as HostResourcesModule from "../../client/host-resources.tsx";
import { CrossHostOrchestratorSettings } from "../../client/settings.tsx";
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
  { serverId: "srv-ben", label: "公司-笔记本" },
  { serverId: "srv-gong", label: "公司-pc" },
  { serverId: "srv-jia", label: "家里-pc" },
  { serverId: "srv-long", label: "公司-pc-cage" },
];

/** Four hosts covering 8/38/62/74/92% across CPU/memory and normal/warning/danger peaks. */
const GRADIENT_VALUES: Record<string, { cpu: number; mem: number }> = {
  "srv-ben": { cpu: 8, mem: 38 },
  "srv-gong": { cpu: 62, mem: 74 },
  "srv-jia": { cpu: 92, mem: 62 },
  "srv-long": { cpu: 74, mem: 38 },
};

function snapshot(serverId: string, cpuPercent: number, memPercent: number, overrides: Record<string, unknown> = {}): any {
  return {
    serverId, hostname: `${serverId}-host`, platform: "win32", cpuCores: 8,
    cpuUsageRatio: cpuPercent / 100, cpuUsedCores: Number(((cpuPercent / 100) * 8).toFixed(2)), cpuPercent, cpuReady: true,
    totalMemMB: 32768, availMemMB: Math.round(32768 * (1 - memPercent / 100)),
    usedMemMB: Math.round(32768 * (memPercent / 100)), memUsageRatio: memPercent / 100, memPercent,
    containerCapped: false, capacityState: memPercent >= 85 ? "full" : memPercent >= 65 ? "cruise" : "open", sampledAt: 1_000,
    ...overrides,
  };
}

const SNAPSHOTS: Record<string, any> = Object.fromEntries(
  HOST_LIST.map((entry) => [entry.serverId, snapshot(entry.serverId, GRADIENT_VALUES[entry.serverId].cpu, GRADIENT_VALUES[entry.serverId].mem)]),
);

function resetR164Globals() {
  resetSharedHostResourcesRuntime(globalThis as any);
  delete (globalThis as any)[Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-pool.v1")];
  delete (globalThis as any)[Symbol.for("paseo.plugin.cross-host-orchestrator.mobile-resource-bar-style.runtime.v1")];
  resetHarness();
  AppState.__reset();
}

async function loadStyle(): Promise<any> {
  return await import("../../client/mobile-resource-bar-style.ts");
}

async function settle(rounds = 10) {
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

function gradient(percent: number | null, isDark: boolean, role: "graphic" | "number" | "alias"): string {
  const theme = isDark ? darkTheme : lightTheme;
  // Expected endpoints/ramps mirrored independently from the production helper's contract.
  if (percent === null || typeof percent !== "number" || !Number.isFinite(percent)) return theme.colors.foregroundMuted;
  const p = Math.min(100, Math.max(0, percent));
  if (role === "alias") {
    if (p < 65) return theme.colors.foreground;
  }
  const mix = (from: string, to: string, t: number): string => {
    const channels = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
    const a = channels(from);
    const b = channels(to);
    return `#${a.map((value, i) => Math.round(value + (b[i] - value) * t).toString(16).padStart(2, "0")).join("")}`;
  };
  if (p < 65) {
    if (isDark) return role === "number" ? mix("#9ca3af", "#f4f4f5", p / 64) : mix("#6b7280", "#f4f4f5", p / 64);
    return role === "number" ? mix("#71717a", "#18181b", p / 64) : mix("#9ca3af", "#18181b", p / 64);
  }
  if (p < 85) {
    const t = Math.min(1, (p - 65) / 19);
    return isDark ? mix("#f59e0b", "#fb923c", t) : mix("#d97706", "#9a3412", t);
  }
  const t = Math.min(1, (p - 85) / 15);
  return isDark ? mix("#ef4444", "#ff6b6b", t) : mix("#dc2626", "#991b1b", t);
}

function registerGradientHosts(root: any = globalThis) {
  harness.hosts = HOST_LIST.map((entry) => ({ ...entry, status: "online" }));
  for (const entry of HOST_LIST) {
    registerHostResourcesExecutor(async () => SNAPSHOTS[entry.serverId], root).setServerId(entry.serverId);
  }
}

function slotProps(theme: any = lightTheme, layout: any = { compact: true, platform: "web" }) {
  return { hosts: harness.hosts, theme, layout } as any;
}

test("R164 mobile slot: wide desktop returns null, compact/narrow renders surface2 bars with gradient fills, numbers and peak aliases", async () => {
  resetR164Globals();
  const Slot = (HostResourcesModule as any).MobileHostResourceBarSlot;
  assert.equal(typeof Slot, "function", "host-resources.tsx exports MobileHostResourceBarSlot");
  const style = await loadStyle();
  registerGradientHosts();
  assert.equal(style.getMobileResourceBarStyle(globalThis), "bars");
  // Wide PC: the slot self-gates to null so it can never duplicate the PC bottom bar.
  const wide = await renderStructure(h(Slot, slotProps(lightTheme, { compact: false, platform: "web" })));
  try {
    await settle(2);
    assert.equal(wide.toJSON(), null, "wide desktop renders nothing");
  } finally {
    await unmountStructure(wide);
  }
  const renderer = await renderStructure(h(Slot, slotProps()));
  try {
    await settle();
    assertCleanStructure(renderer.toJSON());
    const root = nodeByTestID(renderer, "host-resource-bar");
    const rootStyle = flattenStyle(root.props.style);
    assert.equal(rootStyle.backgroundColor, lightTheme.colors.surface2, "surface2 same-gray top bar");
    assert.equal(rootStyle.borderBottomWidth, 1, "only a bottom hairline");
    assert.equal(rootStyle.borderBottomColor, lightTheme.colors.border);
    assert.equal(rootStyle.paddingHorizontal, 8, "R178: outer strip starts at the official 8px horizontal padding");
    const summary = nodeByTestID(renderer, "host-resource-summary");
    const summaryStyle = flattenStyle(summary.props.style);
    assert.equal(summary.props.accessibilityRole, "button");
    assert.match(String(summary.props.accessibilityLabel), /主机资源用量/);
    assert.equal(summaryStyle.minHeight, 44, "R178: mobile resource row matches the official 44px touch trigger height");
    assert.equal(summaryStyle.paddingHorizontal, 8, "R178: trigger keeps its own 8px horizontal padding inside the 8px strip");
    assert.equal(summaryStyle.paddingVertical, 4);
    assert.equal(summaryStyle.flexDirection, "row");
    assert.equal(summaryStyle.alignItems, "center");
    assert.equal(summaryStyle.justifyContent, "space-between");
    assert.deepEqual(summary.props.hitSlop, { top: 4, bottom: 4, left: 0, right: 0 }, "invisible vertical hitSlop keeps >=44px touch");
    assert.equal(summary.props["aria-expanded"], undefined, "no intermediate expanded layer");
    assert.equal(summary.props.accessibilityState?.expanded, undefined);
    // R178: four hosts are natural-width flex-start chips distributed by space-between, no dots.
    const chips = HOST_LIST.map((entry) => nodeByTestID(renderer, `host-resource-chip-${entry.serverId}`));
    for (const chip of chips) {
      const chipStyle = flattenStyle(chip.props.style);
      assert.equal(chipStyle.flexGrow, 0);
      assert.equal(chipStyle.flexShrink, 1);
      assert.equal(chipStyle.flexBasis, undefined, "flexBasis stays auto so flexGrow:0 keeps intrinsic chip width");
      assert.equal(chipStyle.minWidth, 0);
      assert.equal(chipStyle.flexDirection, "row");
      assert.equal(chipStyle.alignItems, "center");
      assert.equal(chipStyle.justifyContent, "flex-start");
      assert.equal(chipStyle.gap, 5);
    }
    const row = nodeByTestID(renderer, "host-resource-summary-row");
    const rowStyle = flattenStyle(row.props.style);
    assert.equal(rowStyle.gap, 2, "R178: row uses a compact minimum gap; remaining space is distributed by space-between");
    assert.equal(rowStyle.justifyContent, "space-between");
    assert.equal((renderer.root.findAll((n: any) => typeof n.type === "string" && typeof n.props?.testID === "string" && n.props.testID.startsWith("host-resource-dot-"))).length, 0, "top bar has no status dots");
    const aliasNames: Record<string, string> = { "srv-ben": "本", "srv-gong": "公", "srv-jia": "家", "srv-long": "笼" };
    for (const entry of HOST_LIST) {
      const values = GRADIENT_VALUES[entry.serverId];
      const peak = Math.max(values.cpu, values.mem);
      const alias = nodeByTestID(renderer, `host-resource-chip-name-${entry.serverId}`);
      assert.equal(textOf(alias.props.children), aliasNames[entry.serverId]);
      const aliasStyle = flattenStyle(alias.props.style);
      assert.equal(aliasStyle.fontSize, 14);
      assert.equal(aliasStyle.fontWeight, "400");
      assert.equal(aliasStyle.color, gradient(peak, false, "alias"), `alias color follows peak ${peak}%`);
      for (const kind of ["cpu", "mem"] as const) {
        const percent = values[kind];
        const track = nodeByTestID(renderer, `host-resource-meter-${kind}-track-${entry.serverId}`);
        const trackStyle = flattenStyle(track.props.style);
        assert.equal(trackStyle.width, 5);
        assert.equal(trackStyle.height, 18);
        assert.equal(trackStyle.borderRadius, 2.5);
        assert.equal(trackStyle.backgroundColor, "#dedee3", "light meter track");
        assert.equal(trackStyle.overflow, "hidden");
        const fill = nodeByTestID(renderer, `host-resource-meter-${kind}-fill-${entry.serverId}`);
        const fillStyle = flattenStyle(fill.props.style);
        assert.equal(fillStyle.position, "absolute");
        assert.equal(fillStyle.bottom, 0);
        assert.equal(fillStyle.height, `${percent}%`, "fill rises bottom-up by the real percentage");
        assert.equal(fillStyle.backgroundColor, gradient(percent, false, "graphic"), `${kind} ${percent}% bar graphic uses intensity gradient`);
        const value = nodeByTestID(renderer, `host-resource-value-${kind}-${entry.serverId}`);
        const valueStyle = flattenStyle(value.props.style);
        assert.equal(textOf(value.props.children), String(percent));
        assert.equal(valueStyle.minWidth, 22, "stacked numbers keep a fixed 22px floor for up to three digits");
        assert.equal(valueStyle.fontSize, 11);
        assert.equal(valueStyle.lineHeight, 12);
        assert.equal(valueStyle.fontWeight, "500");
        assert.deepEqual(valueStyle.fontVariant, ["tabular-nums"]);
        assert.equal(valueStyle.color, gradient(percent, false, "number"), `${kind} ${percent}% number uses readable ramp`);
      }
    }
    assert.equal(nodeByTestID(renderer, "host-resource-values-srv-ben").props.style?.flexDirection ?? flattenStyle(nodeByTestID(renderer, "host-resource-values-srv-ben").props.style).flexDirection, "column");
    // Realtime switch to rings through the same store: no remount, bars vanish, pure-RN rings appear.
    await act(async () => { style.setMobileResourceBarStyle("rings", globalThis); });
    await settle(2);
    assert.equal(nodesByTestID(renderer, "host-resource-bars-srv-ben").length, 0);
    for (const entry of HOST_LIST) {
      const values = GRADIENT_VALUES[entry.serverId];
      const rings = nodeByTestID(renderer, `host-resource-rings-${entry.serverId}`);
      const ringsStyle = flattenStyle(rings.props.style);
      assert.equal(ringsStyle.width, 24, "outer CPU ring is 24px");
      assert.equal(ringsStyle.height, 24);
      assert.equal(ringsStyle.position, "relative");
      const cpuRing = nodeByTestID(renderer, `host-resource-ring-cpu-${entry.serverId}`);
      const memRing = nodeByTestID(renderer, `host-resource-ring-mem-${entry.serverId}`);
      assert.equal(flattenStyle(cpuRing.props.style).width, 24);
      assert.equal(flattenStyle(cpuRing.props.style).height, 24);
      assert.equal(flattenStyle(memRing.props.style).width, 16, "inner memory ring is 16px");
      assert.equal(flattenStyle(memRing.props.style).height, 16);
      const cpuTrack = nodeByTestID(renderer, `host-resource-ring-cpu-track-${entry.serverId}`);
      const memTrack = nodeByTestID(renderer, `host-resource-ring-mem-track-${entry.serverId}`);
      const cpuTrackStyle = flattenStyle(cpuTrack.props.style);
      assert.equal(cpuTrackStyle.borderWidth, 3);
      assert.equal(cpuTrackStyle.borderColor, "#dedee3");
      assert.equal(cpuTrackStyle.borderRadius, 12);
      assert.equal(flattenStyle(memTrack.props.style).borderWidth, 3);
      assert.equal(flattenStyle(memTrack.props.style).borderColor, "#dedee3");
      // Every partial/full arc View that is actually painted for this metric carries the gradient colour.
      for (const kind of ["cpu", "mem"] as const) {
        const percent = values[kind];
        const expected = gradient(percent, false, "graphic");
        const arcs = renderer.root.findAll((n: any) => typeof n.type === "string" && typeof n.props?.testID === "string"
          && n.props.testID.startsWith(`host-resource-ring-${kind}-`) && n.props.testID.endsWith(`-${entry.serverId}`)
          && /-(?:right-arc|left-arc|full)-/.test(n.props.testID));
        assert.ok(arcs.length >= 1, `${kind} ${percent}% ring paints at least one arc`);
        for (const arc of arcs) {
          assert.equal(flattenStyle(arc.props.style).borderColor, expected, `${arc.props.testID} uses ${kind} gradient`);
        }
        const value = nodeByTestID(renderer, `host-resource-value-${kind}-${entry.serverId}`);
        assert.equal(flattenStyle(value.props.style).color, gradient(percent, false, "number"));
      }
    }
  } finally {
    await unmountStructure(renderer);
  }
});

test("R164 mobile slot: more than four hosts keep the first four and fold the tail into +K", async () => {
  resetR164Globals();
  const Slot = (HostResourcesModule as any).MobileHostResourceBarSlot;
  assert.equal(typeof Slot, "function");
  const style = await loadStyle();
  style.resetMobileResourceBarStyleRuntime(globalThis);
  registerGradientHosts();
  harness.hosts = [...harness.hosts, { serverId: "srv-extra", label: "备用机", status: "online" }];
  registerHostResourcesExecutor(async () => snapshot("srv-extra", 38, 38), globalThis).setServerId("srv-extra");
  const renderer = await renderStructure(h(Slot, slotProps()));
  try {
    await settle();
    assertCleanStructure(renderer.toJSON());
    for (const entry of HOST_LIST) assert.equal(nodesByTestID(renderer, `host-resource-chip-${entry.serverId}`).length, 1);
    assert.equal(nodesByTestID(renderer, "host-resource-chip-srv-extra").length, 0, "fifth host folds into the +K badge");
    const badge = nodeByTestID(renderer, "host-resource-overflow-badge");
    assert.equal(textOf(badge.props.children).trim(), "+1");
  } finally {
    await unmountStructure(renderer);
  }
});

function controllerView(paused: boolean, withDoorbell: boolean): any {
  return {
    version: 1, role: "controller", generatedAt: "2026-12-26T12:00:00.000Z", doorbellPaused: paused,
    summaryLine: paused ? "自动唤醒已暂停 · 共 2 个会话在跑" : "1 项任务正等主机空位 · 2 个会话在跑",
    hosts: [
      { serverId: "srv-ben", label: "公司-笔记本", isLocal: true, isController: true, online: true, cpuReady: true, cpuPercent: 8, cpuAvg60s: 0.08, cpuCores: 8, cpuUsedCores: 0.6, memPercent: 38, memUsedGB: 12.2, memTotalGB: 32, availMemMB: 20316, runningCount: 1, dshRunningCount: 1, stale: false, error: null, statusText: "主控机", statusTone: "controller" },
      { serverId: "srv-gong", label: "公司-pc", isLocal: false, isController: false, online: true, cpuReady: true, cpuPercent: 62, cpuAvg60s: 0.6, cpuCores: 8, cpuUsedCores: 4.9, memPercent: 74, memUsedGB: 23.7, memTotalGB: 32, availMemMB: 8323, runningCount: 1, dshRunningCount: 1, stale: false, error: null, statusText: "CPU 偏高 · 1 在跑", statusTone: "busy" },
      { serverId: "srv-jia", label: "家里-pc", isLocal: false, isController: false, online: true, cpuReady: true, cpuPercent: 92, cpuAvg60s: 0.9, cpuCores: 16, cpuUsedCores: 14.7, memPercent: 62, memUsedGB: 19.8, memTotalGB: 32, availMemMB: 12165, runningCount: 0, dshRunningCount: 0, stale: false, error: null, statusText: "达内存安全线（留 6G 保底）· 0 在跑", statusTone: "warn" },
      { serverId: "srv-long", label: "公司-pc-cage", isLocal: false, isController: false, online: true, cpuReady: true, cpuPercent: 74, cpuAvg60s: 0.7, cpuCores: 8, cpuUsedCores: 5.9, memPercent: 38, memUsedGB: 6.0, memTotalGB: 16, availMemMB: 10158, runningCount: 0, dshRunningCount: 0, stale: false, error: null, statusText: "可承接 · 空闲", statusTone: "ok" },
    ],
    doorbells: withDoorbell ? [{
      waitKey: "R164", controllerAgentId: "ctrl-r164", controllerTitle: "主控A", label: "R164 手机资源条", filterSummary: "仅公司-pc", armedAt: 1_800_000_000_000,
    }] : [],
  };
}

test("R164 mobile drawer: tapping the bar opens the drawer directly; vector Pause/Play, statusText badges, doorbell cancel, interval controls and gradient progress rows work", async () => {
  resetR164Globals();
  const Slot = (HostResourcesModule as any).MobileHostResourceBarSlot;
  assert.equal(typeof Slot, "function");
  const style = await loadStyle();
  style.resetMobileResourceBarStyleRuntime(globalThis);
  harness.hosts = HOST_LIST.map((entry) => ({ ...entry, status: "online" }));
  let paused = false;
  let doorbell = true;
  const controlCalls: any[] = [];
  for (const entry of HOST_LIST) {
    registerHostResourcesExecutor(async () => SNAPSHOTS[entry.serverId], globalThis, {
      invokeView: async () => controllerView(paused, doorbell),
      invokeControl: async (input: any) => {
        controlCalls.push(JSON.parse(JSON.stringify(input)));
        if (input.action === "set_paused") paused = input.paused === true;
        if (input.action === "cancel_doorbell") doorbell = false;
        return controllerView(paused, doorbell);
      },
    }).setServerId(entry.serverId);
  }
  const renderer = await renderStructure(h(Slot, slotProps()));
  try {
    await settle();
    assertCleanStructure(renderer.toJSON());
    assert.equal(nodesByTestID(renderer, "host-resource-drawer").length, 0, "drawer is closed before tapping");
    assert.equal((renderer.root.findAll((n: any) => typeof n.type === "string" && typeof n.props?.testID === "string" && n.props.testID.startsWith("host-resources-row-"))).length, 0, "no legacy intermediate expanded rows exist on mobile");
    // One tap anywhere on the bar opens the drawer directly.
    await act(async () => { nodeByTestID(renderer, "host-resource-summary").props.onPress(); });
    await settle();
    assertCleanStructure(renderer.toJSON());
    assert.equal((renderer.root.findAll((n: any) => n.type === "Modal")).length, 1, "drawer renders inside a native RN Modal");
    const drawer = nodeByTestID(renderer, "host-resource-drawer");
    assert.match(textOf(nodeByTestID(renderer, "host-resource-drawer-title").props.children), /主机资源与调度/);
    assert.ok(textOf(drawer.props.children ?? "").includes("主机资源与调度"));
    // Orchestrator overview + waiting doorbell card come from CHO's single resource runtime/view RPC.
    assert.equal(textOf(nodeByTestID(renderer, "host-resource-scheduler-summary").props.children), "1 项任务正等主机空位 · 2 个会话在跑");
    const bell = nodeByTestID(renderer, "host-resource-doorbell-R164");
    assert.ok(textOf(bell.props.children).includes("R164 手机资源条"));
    assert.ok(textOf(bell.props.children).includes("仅公司-pc"));
    // Pause / resume keeps a monochrome vector Pause <-> Play icon with clean text and zero emoji glyphs.
    const forbidden = /[\u23F8\u23EF\u23F9\u23FA\u25B6\u25B8\u25BA\u23F5\uFE0F]/u;
    const pauseButton = () => nodeByTestID(renderer, "host-resource-pause-toggle");
    const iconOf = (button: any) => button.findAll((child: any) => child.type === "Icon");
    let button = pauseButton();
    assert.equal(button.props.accessibilityLabel, "暂停唤醒");
    assert.equal(iconOf(button).length, 1);
    assert.equal(iconOf(button)[0].props.name, "Pause");
    assert.match(String(iconOf(button)[0].props.color), /^#(?:f4f4f5|1a1a1e|0b0b0e)$/, "monochrome theme foreground icon color");
    assert.equal(forbidden.test(textOf(button.props.children)), false);
    await act(async () => { button.props.onPress(); });
    await settle();
    assert.deepEqual(controlCalls.at(-1), { action: "set_paused", paused: true });
    button = pauseButton();
    assert.equal(button.props.accessibilityLabel, "恢复唤醒");
    assert.equal(iconOf(button)[0].props.name, "Play");
    assert.ok(textOf(nodeByTestID(renderer, "host-resource-scheduler-summary").props.children).includes("自动唤醒已暂停"));
    // Cancel doorbell is owner-scoped through set-scheduler-control and removes the card after the view updates.
    await act(async () => { nodeByTestID(renderer, "host-resource-doorbell-cancel-R164").props.onPress(); });
    await settle();
    assert.deepEqual(controlCalls.at(-1), { action: "cancel_doorbell", controllerAgentId: "ctrl-r164", waitKey: "R164" });
    assert.equal(nodesByTestID(renderer, "host-resource-doorbell-R164").length, 0);
    // Host cards retain per-host statusText scheduler-reason badges and gradient progress bars/percentages.
    const expectedBadges: Record<string, string> = {
      "srv-ben": "主控机", "srv-gong": "CPU 偏高 · 1 在跑", "srv-jia": "达内存安全线（留 6G 保底）· 0 在跑", "srv-long": "可承接 · 空闲",
    };
    for (const entry of HOST_LIST) {
      const values = GRADIENT_VALUES[entry.serverId];
      assert.equal(nodesByTestID(renderer, `host-resource-detail-${entry.serverId}`).length, 1, "drawer keeps every host card");
      const badge = nodeByTestID(renderer, `host-resource-status-badge-${entry.serverId}`);
      assert.equal(textOf(badge.props.children), expectedBadges[entry.serverId]);
      for (const kind of ["cpu", "mem"] as const) {
        const percent = values[kind];
        const fill = nodeByTestID(renderer, `host-resource-${kind}-fill-${entry.serverId}`);
        const fillStyle = flattenStyle(fill.props.style);
        assert.equal(fillStyle.width, `${percent}%`);
        assert.equal(fillStyle.height, 4);
        assert.equal(fillStyle.borderRadius, 999);
        assert.equal(fillStyle.backgroundColor, gradient(percent, false, "graphic"), `drawer ${kind} fill ${percent}% uses gradient`);
        const percentText = nodeByTestID(renderer, `host-resource-${kind}-percent-${entry.serverId}`);
        assert.equal(textOf(percentText.props.children), `${percent}%`);
        assert.equal(flattenStyle(percentText.props.style).color, gradient(percent, false, "number"), `drawer ${kind} percent ${percent}% uses readable gradient`);
        assert.equal(flattenStyle(percentText.props.style).fontWeight, "600");
      }
    }
    // R178: single-row footer has only style radios + interval buttons; refresh moved to title bar.
    const group = nodeByTestID(renderer, "host-resource-style-group");
    assert.equal(group.props.accessibilityRole, "radiogroup");
    assert.equal(group.props.accessibilityLabel, "顶栏样式");
    const barsRadio = () => nodeByTestID(renderer, "host-resource-style-bars");
    const ringsRadio = () => nodeByTestID(renderer, "host-resource-style-rings");
    assert.equal(barsRadio().props.accessibilityRole, "radio");
    assert.equal(ringsRadio().props.accessibilityRole, "radio");
    assert.equal(textOf(barsRadio().props.children).trim(), "双竖立柱");
    assert.equal(textOf(ringsRadio().props.children).trim(), "双同心圆环");
    assert.equal(barsRadio().props.accessibilityState.checked, true);
    assert.equal(barsRadio().props["aria-checked"], true);
    assert.equal(ringsRadio().props.accessibilityState.checked, false);
    assert.equal(ringsRadio().props["aria-checked"], false);
    assert.ok(flattenStyle(barsRadio().props.style).minHeight >= 36, "style radios keep >=36px touch height");
    assert.ok(flattenStyle(ringsRadio().props.style).minHeight >= 36);
    for (const seconds of [5, 10, 15, 30]) assert.equal(nodesByTestID(renderer, `host-resource-interval-${seconds}`).length, 1);
    const footer = nodeByTestID(renderer, "host-resource-footer");
    const footerStyle = flattenStyle(footer.props.style);
    assert.equal(footerStyle.flexDirection, "row");
    assert.equal(footerStyle.alignItems, "center");
    assert.equal(footerStyle.justifyContent, "space-between");
    assert.equal(footer.findAll((child: any) => child.props?.testID === "host-resource-refresh").length, 0, "footer no longer contains the manual refresh button");
    const intervalGroup = nodeByTestID(renderer, "host-resource-interval-group");
    assert.equal(intervalGroup.props.accessibilityLabel, "刷新间隔");
    assert.equal(flattenStyle(intervalGroup.props.style).flexDirection, "row");
    assert.equal(nodesByTestID(renderer, "host-resource-refresh").length, 1);
    const refresh = nodeByTestID(renderer, "host-resource-refresh");
    assert.equal(refresh.props.accessibilityLabel, "手动刷新");
    assert.equal(refresh.findAll((child: any) => child.type === "Icon").length, 1);
    assert.equal(refresh.findAll((child: any) => child.type === "Icon")[0].props.name, "RefreshCw", "R178: manual refresh uses the monochrome vector RefreshCw icon");
    // Quick switch in the drawer updates the shared device preference and re-renders the top bar live.
    await act(async () => { ringsRadio().props.onPress(); });
    await settle(2);
    assert.equal(style.getMobileResourceBarStyle(globalThis), "rings");
    assert.equal(ringsRadio().props.accessibilityState.checked, true);
    assert.equal(ringsRadio().props["aria-checked"], true);
    assert.equal(barsRadio().props["aria-checked"], false);
    for (const entry of HOST_LIST) assert.equal(nodesByTestID(renderer, `host-resource-rings-${entry.serverId}`).length, 1, "top bar behind the drawer re-renders as rings immediately");
    assert.equal(nodesByTestID(renderer, "host-resource-bars-srv-ben").length, 0);
    // Interval + manual refresh share the original controller.
    await act(async () => { nodeByTestID(renderer, "host-resource-interval-30").props.onPress(); });
    assert.equal(getSharedHostResourcesRuntime().getState().intervalSec, 30);
    assert.equal(nodeByTestID(renderer, "host-resource-interval-30").props["aria-selected"], true);
    await act(async () => { nodeByTestID(renderer, "host-resource-refresh").props.onPress(); });
    await settle();
    assert.equal(style.getMobileResourceBarStyle(globalThis), "rings");
    // Close removes only the drawer; the top bar remains.
    await act(async () => { nodeByTestID(renderer, "host-resource-close").props.onPress(); });
    await settle(2);
    assert.equal(nodesByTestID(renderer, "host-resource-drawer").length, 0);
    assert.equal(nodesByTestID(renderer, "host-resource-summary").length, 1);
  } finally {
    await unmountStructure(renderer);
  }
});

test("R164 sync: settings-page radios and drawer quick switch are two views of one live device preference (both directions)", async () => {
  resetR164Globals();
  const Slot = (HostResourcesModule as any).MobileHostResourceBarSlot;
  assert.equal(typeof Slot, "function");
  const style = await loadStyle();
  registerGradientHosts();
  let paused = false;
  const withView = HOST_LIST.map((entry) => registerHostResourcesExecutor(async () => SNAPSHOTS[entry.serverId], globalThis, {
    invokeView: async () => controllerView(paused, true),
    invokeControl: async (input: any) => { if (input.action === "set_paused") paused = input.paused === true; return controllerView(paused, true); },
  }));
  // Re-register with views while preserving the bound serverIds for this scenario.
  for (const registration of withView) registration.unregister();
  resetSharedHostResourcesRuntime(globalThis as any);
  delete (globalThis as any)[Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-pool.v1")];
  resetHarness();
  harness.hosts = HOST_LIST.map((entry) => ({ ...entry, status: "online" }));
  for (const entry of HOST_LIST) {
    registerHostResourcesExecutor(async () => SNAPSHOTS[entry.serverId], globalThis, {
      invokeView: async () => controllerView(paused, false),
      invokeControl: async (input: any) => { if (input.action === "set_paused") paused = input.paused === true; return controllerView(paused, false); },
    }).setServerId(entry.serverId);
  }
  const settingsProps: any = { theme: lightTheme, host: { id: "srv-ben", label: "公司-笔记本" }, layout: { compact: true, platform: "web" } };
  const wrapper = h(Fragment, null,
    h(CrossHostOrchestratorSettings, settingsProps),
    h(Slot, slotProps()),
  );
  const renderer = await renderStructure(wrapper);
  try {
    await settle();
    assertCleanStructure(renderer.toJSON());
    const settingsGroup = nodeByTestID(renderer, "mobile-resource-bar-style-control");
    assert.equal(settingsGroup.props.accessibilityRole, "radiogroup");
    const settingsBars = () => nodeByTestID(renderer, "mobile-resource-bar-style-bars");
    const settingsRings = () => nodeByTestID(renderer, "mobile-resource-bar-style-rings");
    assert.equal(settingsBars().props.accessibilityRole, "radio");
    assert.equal(settingsRings().props.accessibilityRole, "radio");
    assert.equal(textOf(settingsBars().props.children).trim(), "双竖立柱（均衡器 + 百分比）");
    assert.equal(textOf(settingsRings().props.children).trim(), "双同心圆环（外环 CPU、内环内存 + 百分比）");
    assert.equal(settingsBars().props.accessibilityState.checked, true);
    assert.equal(settingsBars().props["aria-checked"], true);
    assert.equal(settingsRings().props.accessibilityState.checked, false);
    // Settings -> bar: a click in the settings page immediately changes the mounted top bar to rings.
    await act(async () => { settingsRings().props.onPress(); });
    await settle(2);
    assert.equal(style.getMobileResourceBarStyle(globalThis), "rings");
    assert.equal(settingsRings().props.accessibilityState.checked, true);
    assert.equal(settingsRings().props["aria-checked"], true);
    for (const entry of HOST_LIST) assert.equal(nodesByTestID(renderer, `host-resource-rings-${entry.serverId}`).length, 1, "top bar follows settings selection live");
    assert.equal(nodesByTestID(renderer, "host-resource-bars-srv-ben").length, 0);
    // Open the drawer from the top bar, then switch back to bars inside the drawer.
    await act(async () => { nodeByTestID(renderer, "host-resource-summary").props.onPress(); });
    await settle();
    const drawerBars = () => nodeByTestID(renderer, "host-resource-style-bars");
    const drawerRings = () => nodeByTestID(renderer, "host-resource-style-rings");
    assert.equal(drawerRings().props.accessibilityState.checked, true, "drawer reflects the preference chosen in settings");
    assert.equal(drawerRings().props["aria-checked"], true);
    await act(async () => { drawerBars().props.onPress(); });
    await settle(2);
    assert.equal(style.getMobileResourceBarStyle(globalThis), "bars");
    assert.equal(drawerBars().props.accessibilityState.checked, true);
    assert.equal(settingsBars().props.accessibilityState.checked, true, "settings page radio syncs back live from the drawer");
    assert.equal(settingsBars().props["aria-checked"], true);
    assert.equal(settingsRings().props["aria-checked"], false);
    for (const entry of HOST_LIST) assert.equal(nodesByTestID(renderer, `host-resource-bars-${entry.serverId}`).length, 1);
    assert.equal(nodesByTestID(renderer, "host-resource-rings-srv-ben").length, 0);
  } finally {
    await unmountStructure(renderer);
  }
});

test("R164 gradient dark: bars and numbers brighten against the dark surface while warning/danger follow the dark amber/red ramps", async () => {
  resetR164Globals();
  const Slot = (HostResourcesModule as any).MobileHostResourceBarSlot;
  assert.equal(typeof Slot, "function");
  const style = await loadStyle();
  registerGradientHosts();
  const renderer = await renderStructure(h(Slot, slotProps(darkTheme)));
  try {
    await settle();
    assertCleanStructure(renderer.toJSON());
    const rootStyle = flattenStyle(nodeByTestID(renderer, "host-resource-bar").props.style);
    assert.equal(rootStyle.backgroundColor, darkTheme.colors.surface2);
    for (const entry of HOST_LIST) {
      const values = GRADIENT_VALUES[entry.serverId];
      const peak = Math.max(values.cpu, values.mem);
      const alias = nodeByTestID(renderer, `host-resource-chip-name-${entry.serverId}`);
      assert.equal(flattenStyle(alias.props.style).color, gradient(peak, true, "alias"));
      for (const kind of ["cpu", "mem"] as const) {
        const percent = values[kind];
        const track = nodeByTestID(renderer, `host-resource-meter-${kind}-track-${entry.serverId}`);
        assert.equal(flattenStyle(track.props.style).backgroundColor, "#27272a80", "dark track follows the translucent border token");
        const fill = nodeByTestID(renderer, `host-resource-meter-${kind}-fill-${entry.serverId}`);
        assert.equal(flattenStyle(fill.props.style).backgroundColor, gradient(percent, true, "graphic"), `dark ${kind} ${percent}% graphic`);
        const value = nodeByTestID(renderer, `host-resource-value-${kind}-${entry.serverId}`);
        assert.equal(flattenStyle(value.props.style).color, gradient(percent, true, "number"), `dark ${kind} ${percent}% number`);
      }
    }
    // Rings in dark mode use the same dark gradient.
    await act(async () => { style.setMobileResourceBarStyle("rings", globalThis); });
    await settle(2);
    const arcs = renderer.root.findAll((n: any) => typeof n.type === "string" && n.props?.testID === "host-resource-ring-cpu-right-arc-srv-jia");
    assert.equal(arcs.length, 1);
    assert.equal(flattenStyle(arcs[0].props.style).borderColor, gradient(92, true, "graphic"));
  } finally {
    await unmountStructure(renderer);
  }
});
