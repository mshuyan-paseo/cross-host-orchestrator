/** R168/R178 — PC 28px dual-style footer aligned to official UsageSidebarItem and 2×2 scheduler popover. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { act } from "react-test-renderer";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { AppState } from "../../scripts/ui-structure/rn-mock.tsx";
import * as Cho from "../../client/host-resources.tsx";
import { registerHostResourcesExecutor } from "../../client/host-resources-pool.ts";
import { getSharedHostResourcesRuntime, resetSharedHostResourcesRuntime, HOST_RESOURCES_RUNTIME_KEY } from "../../client/host-resources-store.ts";
import { resolveUsageIntensityColor } from "../../client/host-resources-format.ts";

const darkTheme: any = {
  colors: {
    surface0: "#0b0b0e", surface1: "#131318", surface2: "#1b1b22", surface3: "#2a2a33", border: "#27272a",
    foreground: "#f4f4f5", foregroundMuted: "#a1a1aa", accent: "#60a5fa", accentForeground: "#0b0b0e",
    statusSuccess: "#34d399", statusWarning: "#fbbf24", statusDanger: "#f87171",
  },
  fontSize: { sm: 12, base: 14, lg: 16, xl: 18 },
};
const HOSTS = [
  { serverId: "srv-gong", label: "公司-pc" }, { serverId: "srv-jia", label: "家里-pc" },
  { serverId: "srv-ben", label: "公司-笔记本" }, { serverId: "srv-long", label: "公司-pc-cage" },
];
const VALUES: Record<string, [number, number]> = { "srv-gong": [88, 62], "srv-jia": [12, 46], "srv-ben": [74, 54], "srv-long": [6, 38] };
// Physically coherent fixture: usedMemMB + availMemMB === totalMemMB, and the orchestrator
// view's GiB used + available === total. Net free can never exceed available or installed total.
const PHYSICAL_MEM: Record<string, { totalMB: number; usedMB: number; availMB: number }> = {
  "srv-gong": { totalMB: 65229, usedMB: 40448, availMB: 24781 }, // 63.7 / 39.5 / 24.2 GB
  "srv-jia": { totalMB: 32256, usedMB: 14848, availMB: 17408 }, // 31.5 / 14.5 / 17.0 GB
  "srv-ben": { totalMB: 32461, usedMB: 17510, availMB: 14951 }, // 31.7 / 17.1 / 14.6 GB
  "srv-long": { totalMB: 15974, usedMB: 6042, availMB: 9932 }, // 15.6 / 5.9 / 9.7 GB
};
function snapshot(id: string): any {
  const [cpu, mem] = VALUES[id]!;
  const physical = PHYSICAL_MEM[id]!;
  return {
    serverId: id, hostname: id, platform: "win32", cpuCores: 8, cpuUsageRatio: cpu / 100, cpuUsedCores: Number(((cpu / 100) * 8).toFixed(1)), cpuPercent: cpu, cpuReady: true,
    totalMemMB: physical.totalMB, availMemMB: physical.availMB, usedMemMB: physical.usedMB, memUsageRatio: physical.usedMB / physical.totalMB, memPercent: mem,
    containerCapped: false, capacityState: mem >= 85 ? "full" : mem >= 65 ? "cruise" : "open", sampledAt: 1_000,
  };
}
function controllerView(paused = false): any {
  return {
    version: 1, role: "controller", generatedAt: "2026-12-27T01:00:00.000Z", doorbellPaused: paused,
    summaryLine: paused ? "自动唤醒已暂停 · 共 3 个会话在跑" : "当前无任务被主机资源卡住 · 3 个运行中会话",
    hosts: [
      { serverId: "srv-gong", label: "公司-pc", isLocal: true, isController: true, online: true, cpuReady: true, cpuPercent: 88, cpuAvg60s: 0.88, cpuCores: 8, cpuUsedCores: 7.0, memPercent: 62, memUsedGB: 39.5, memTotalGB: 63.7, availMemMB: PHYSICAL_MEM["srv-gong"]!.availMB, runningCount: 2, dshRunningCount: 2, stale: false, error: null, statusText: "高负载", statusTone: "busy" },
      { serverId: "srv-jia", label: "家里-pc", isLocal: false, isController: false, online: true, cpuReady: true, cpuPercent: 12, cpuAvg60s: 0.12, cpuCores: 12, cpuUsedCores: 1.4, memPercent: 46, memUsedGB: 14.5, memTotalGB: 31.5, availMemMB: PHYSICAL_MEM["srv-jia"]!.availMB, runningCount: 0, dshRunningCount: 0, stale: false, error: null, statusText: "可承接", statusTone: "ok" },
      { serverId: "srv-ben", label: "公司-笔记本", isLocal: false, isController: false, online: true, cpuReady: true, cpuPercent: 74, cpuAvg60s: 0.74, cpuCores: 8, cpuUsedCores: 5.9, memPercent: 54, memUsedGB: 17.1, memTotalGB: 31.7, availMemMB: PHYSICAL_MEM["srv-ben"]!.availMB, runningCount: 1, dshRunningCount: 1, stale: false, error: null, statusText: "巡航中", statusTone: "cool" },
      { serverId: "srv-long", label: "公司-pc-cage", isLocal: false, isController: false, online: true, cpuReady: true, cpuPercent: 6, cpuAvg60s: 0.06, cpuCores: 4, cpuUsedCores: 0.2, memPercent: 38, memUsedGB: 5.9, memTotalGB: 15.6, availMemMB: PHYSICAL_MEM["srv-long"]!.availMB, runningCount: 0, dshRunningCount: 0, stale: false, error: null, statusText: "主控机", statusTone: "controller" },
    ],
    doorbells: [],
  };
}
function reset() {
  resetSharedHostResourcesRuntime(globalThis as any);
  delete (globalThis as any)[Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-pool.v1")];
  delete (globalThis as any)[Symbol.for("paseo.plugin.cross-host-orchestrator.mobile-resource-bar-style.runtime.v1")];
  resetHarness(); AppState.__reset();
}
async function settle(rounds = 12) { for (let i = 0; i < rounds; i += 1) await act(async () => { await new Promise((r) => setImmediate(r)); }); }
function styleOf(node: any): any { const s = node.props.style; return Array.isArray(s) ? Object.assign({}, ...s.map(styleOf({ props: { style: s } }))) : (s && typeof s === "object" ? s : {}); }
function flat(style: any): any { if (Array.isArray(style)) return Object.assign({}, ...style.map(flat)); return style && typeof style === "object" ? style : {}; }
function node(root: any, id: string): any { const a = root.findAll((n: any) => typeof n.type === "string" && n.props?.testID === id); assert.equal(a.length, 1, `expected one ${id}, got ${a.length}`); return a[0]; }
function nodes(root: any, prefix: string): any[] { return root.findAll((n: any) => typeof n.type === "string" && typeof n.props?.testID === "string" && n.props.testID.startsWith(prefix)); }
function text(n: any): string { if (typeof n === "string" || typeof n === "number") return String(n); if (Array.isArray(n)) return n.map(text).join(""); return n?.props ? text(n.props.children) : ""; }
function gradient(percent: number, role: "graphic" | "number" | "alias") { return resolveUsageIntensityColor(percent, { isDark: true, role, colors: darkTheme.colors }); }

test("R168/R178 PC footer: bars default is exactly 28px high with 12px aliases, 4px×16px twin columns, 9.5/10.5px values, gradient colors, no dots and click opens popover directly", async () => {
  reset();
  harness.hosts = HOSTS.map((x) => ({ ...x, status: "online" }));
  for (const entry of HOSTS) registerHostResourcesExecutor(async () => snapshot(entry.serverId), globalThis, { invokeView: async () => controllerView() }).setServerId(entry.serverId);
  const opened: any[] = [];
  const r = await renderStructure(h((Cho as any).HostResourcesSidebarItem, { theme: darkTheme, openPopover: (component: any) => opened.push(component), layout: { compact: false, platform: "web" } }));
  try {
    await settle(); assertCleanStructure(r.toJSON());
    const bar = node(r.root, "host-resources-bar"); const bs = flat(bar.props.style);
    assert.equal(bs.height, 28); assert.equal(bs.minHeight, 28); assert.equal(bs.maxHeight, 28);
    assert.equal(bs.paddingHorizontal, 0); assert.equal(bs.paddingVertical, 0); assert.equal(bs.margin, 0);
    const summary = node(r.root, "host-resources-summary"); const ss = flat(summary.props.style);
    assert.equal(ss.height, 28); assert.equal(ss.minHeight, 28); assert.equal(ss.maxHeight, 28);
    assert.equal(ss.paddingHorizontal, 8, "R178: official trigger horizontal padding 8"); assert.equal(ss.paddingVertical, 4, "R178: official trigger vertical padding 4");
    assert.equal(ss.flexDirection, "row"); assert.equal(ss.alignItems, "center"); assert.equal(ss.justifyContent, "space-between"); assert.equal(ss.margin, 0); assert.equal(ss.backgroundColor, "transparent");
    assert.equal(summary.props.accessibilityRole, "button"); assert.match(String(summary.props.accessibilityLabel), /点击打开主机资源与调度面板/);
    assert.equal(nodes(r.root, "host-resource-dot-").length, 0, "footer has no status dots");
    assert.equal(nodes(r.root, "host-resources-detail-area").length, 0, "old expandable 4-row area is gone");
    assert.equal(nodes(r.root, "host-resources-row-").length, 0);
    const aliases: Record<string, string> = { "srv-gong": "公", "srv-jia": "家", "srv-ben": "本", "srv-long": "笼" };
    for (const entry of HOSTS) {
      const [cpu, mem] = VALUES[entry.serverId]!; const peak = Math.max(cpu, mem);
      const chip = styleOf(node(r.root, `host-resources-pc-chip-${entry.serverId}`));
      assert.equal(chip.flexGrow, 0); assert.equal(chip.flexShrink, 1); assert.equal(chip.flexBasis, undefined); assert.equal(chip.height, 28);
      assert.equal(chip.justifyContent, "flex-start");
      const name = node(r.root, `host-resources-pc-name-${entry.serverId}`); const ns = flat(name.props.style);
      assert.equal(text(name.props.children), aliases[entry.serverId]); assert.equal(ns.fontSize, 12); assert.equal(ns.color, gradient(peak, "alias"));
      for (const [kind, pct] of [["cpu", cpu], ["mem", mem]] as const) {
        const track = flat(node(r.root, `host-resources-pc-meter-${kind}-track-${entry.serverId}`).props.style);
        assert.equal(track.width, 4); assert.equal(track.height, 16); assert.equal(track.borderRadius, 2); assert.equal(track.backgroundColor, "#27272a80");
        const fill = flat(node(r.root, `host-resources-pc-meter-${kind}-fill-${entry.serverId}`).props.style);
        assert.equal(fill.height, `${pct}%`); assert.equal(fill.backgroundColor, gradient(pct, "graphic")); assert.equal(fill.bottom, 0);
        const val = node(r.root, `host-resources-pc-value-${kind}-${entry.serverId}`); const vs = flat(val.props.style);
        assert.equal(text(val.props.children), `${pct}`); assert.equal(vs.fontSize, 9.5); assert.equal(vs.lineHeight, 10.5); assert.equal(vs.fontWeight, "500"); assert.equal(vs.minWidth, 18); assert.deepEqual(vs.fontVariant, ["tabular-nums"]); assert.equal(vs.color, gradient(pct, "number"));
      }
    }
    const bars = node(r.root, "host-resources-pc-bars-srv-gong"); assert.equal(flat(bars.props.style).height, 16); assert.equal(flat(bars.props.style).gap, 3);
    await act(async () => { summary.props.onPress(); }); assert.equal(opened.length, 1); assert.equal(opened[0], (Cho as any).HostResourcesDetailPopover);
  } finally { await unmountStructure(r); }
});

test("R168 PC footer: shared rings switch is live and renders pure-RN 20px outer / 13px inner circles with 2.5px strokes; >4 hosts folds to +K", async () => {
  reset();
  harness.hosts = [...HOSTS.map((x) => ({ ...x, status: "online" })), { serverId: "srv-extra", label: "备用机五号", status: "online" }];
  for (const entry of harness.hosts) registerHostResourcesExecutor(async () => snapshot(entry.serverId), globalThis, { invokeView: async () => controllerView() }).setServerId(entry.serverId);
  const store = await import("../../client/mobile-resource-bar-style.ts");
  const r = await renderStructure(h((Cho as any).HostResourcesSidebarItem, { theme: darkTheme, openPopover: () => {}, layout: { compact: false, platform: "web" } }));
  try {
    await settle();
    assert.equal(text(node(r.root, "host-resources-pc-summary-overflow").props.children), "+1");
    assert.equal(nodes(r.root, "host-resources-pc-chip-srv-extra").length, 0);
    await act(async () => { store.setResourceBarStyle("rings", globalThis); }); await settle(3);
    assert.equal(nodes(r.root, "host-resources-pc-bars-srv-gong").length, 0);
    for (const entry of HOSTS) {
      const wrap = flat(node(r.root, `host-resources-pc-rings-${entry.serverId}`).props.style); assert.equal(wrap.width, 20); assert.equal(wrap.height, 20);
      const outer = flat(node(r.root, `host-resource-ring-cpu-track-pc-${entry.serverId}`).props.style); assert.equal(outer.width, 20); assert.equal(outer.height, 20); assert.equal(outer.borderWidth, 2.5); assert.equal(outer.borderRadius, 10);
      const inner = flat(node(r.root, `host-resource-ring-mem-track-pc-${entry.serverId}`).props.style); assert.equal(inner.width, 13); assert.equal(inner.height, 13); assert.equal(inner.borderWidth, 2.5); assert.equal(inner.borderRadius, 6.5);
    }
  } finally { await unmountStructure(r); }
});

test("R168 hot reload + PC popover: stale Symbol.for singleton missing refreshOrchestratorView self-heals on mount (zero throw), 2×2 cards/footer controls render and switch/persist", async () => {
  reset(); harness.hosts = HOSTS.map((x) => ({ ...x, status: "online" }));
  let paused = false; const controlCalls: any[] = []; let closed = 0;
  for (const entry of HOSTS) registerHostResourcesExecutor(async () => snapshot(entry.serverId), globalThis, {
    invokeView: async () => controllerView(paused),
    invokeControl: async (input: any) => { controlCalls.push(input); if (input.action === "set_paused") paused = input.paused === true; return controllerView(paused); },
  }).setServerId(entry.serverId);
  let disposed = 0;
  (globalThis as any)[HOST_RESOURCES_RUNTIME_KEY] = { intervalSec: 15, getState: () => ({ hosts: [] }), subscribe: () => () => {}, dispose() { disposed += 1; } };
  const r = await renderStructure(h((Cho as any).HostResourcesDetailPopover, { theme: darkTheme, layout: { compact: false, platform: "web" }, onClose: () => { closed += 1; } }));
  try {
    await settle(); assertCleanStructure(r.toJSON());
    const runtime = getSharedHostResourcesRuntime();
    assert.equal(runtime.apiVersion, 2); assert.equal(typeof runtime.refreshOrchestratorView, "function"); assert.equal(typeof runtime.controlScheduler, "function"); assert.equal(disposed, 1);
    assert.equal(text(node(r.root, "host-resources-popover-title").props.children), "主机资源与调度");
    assert.equal(text(node(r.root, "host-resources-popover-subtitle").props.children), "每 15s 自动刷新 · 刚刚更新");
    const rootStyle = flat(node(r.root, "host-resources-popover").props.style); assert.equal(rootStyle.maxWidth, 540); assert.equal(rootStyle.width, "100%"); assert.equal(rootStyle.flexDirection, "column"); assert.ok(typeof rootStyle.maxHeight === "number" && rootStyle.maxHeight > 0); assert.equal(flat(node(r.root, "host-resources-popover-scroll").props.style).flexShrink, 1);
    assert.equal(text(node(r.root, "host-resources-orchestrator-summary").props.children), "当前无任务被主机资源卡住 · 3 个运行中会话");
    assert.equal(text(node(r.root, "host-resources-scheduler-badge").props.children), "调度运行中");
    // R168 r3: deterministic paired rows, each child flex:1/minWidth:0, give a true two-column layout.
    const grid = flat(node(r.root, "host-resources-pc-grid").props.style); assert.equal(grid.flexDirection, "column"); assert.equal(grid.gap, 10);
    for (let rowIndex = 0; rowIndex < 2; rowIndex += 1) {
      const row = flat(node(r.root, `host-resources-pc-row-${rowIndex}`).props.style); assert.equal(row.flexDirection, "row"); assert.equal(row.gap, 10); assert.equal(row.minWidth, 0);
    }
    for (const entry of HOSTS) {
      const [cpu, mem] = VALUES[entry.serverId]!;
      const card = node(r.root, `host-resources-pc-card-${entry.serverId}`); assert.match(String(flat(card.props.style).width), /%$/);
      assert.equal(text(node(r.root, `host-resources-pc-percent-cpu-${entry.serverId}`).props.children), `${cpu}%`);
      assert.equal(text(node(r.root, `host-resources-pc-percent-mem-${entry.serverId}`).props.children), `${mem}%`);
      assert.equal(flat(node(r.root, `host-resources-pc-percent-cpu-${entry.serverId}`).props.style).color, gradient(cpu, "number"));
      assert.equal(flat(node(r.root, `host-resources-pc-progress-cpu-${entry.serverId}`).props.style).height, 4);
      assert.equal(flat(node(r.root, `host-resources-pc-progress-cpu-fill-${entry.serverId}`).props.style).backgroundColor, gradient(cpu, "graphic"));
      assert.equal(flat(node(r.root, `host-resources-pc-progress-mem-fill-${entry.serverId}`).props.style).backgroundColor, gradient(mem, "graphic"));
    }
    assert.equal(text(node(r.root, "host-resources-pc-running-srv-gong").props.children), "统筹主控");
    assert.equal(text(node(r.root, "host-resources-pc-running-srv-ben").props.children), "运行中 1 会话");
    assert.equal(text(node(r.root, "host-resources-pc-remaining-srv-gong").props.children), "剩余 24.2 GB");
    assert.equal(text(node(r.root, "host-resources-pc-remaining-srv-jia").props.children), "净余 10.6 核 / 17.0 GB");
    assert.equal(text(node(r.root, "host-resources-pc-remaining-srv-ben").props.children), "净余 2.1 核 / 14.6 GB");
    assert.equal(text(node(r.root, "host-resources-pc-remaining-srv-long").props.children), "净余 3.8 核 / 9.7 GB");
    // R168 r2 physical invariant: displayed precision never exceeds installed totals or measured free memory.
    for (const [id, p] of Object.entries(PHYSICAL_MEM)) {
      assert.equal(p.usedMB + p.availMB, p.totalMB, `${id}: used+avail===total`);
      const shown = text(node(r.root, `host-resources-pc-remaining-${id}`).props.children);
      const shownGB = Number(/\/\s*([0-9.]+) GB$|^剩余\s*([0-9.]+) GB$/.exec(shown)?.at(1) ?? /^剩余\s*([0-9.]+) GB$/.exec(shown)?.at(1));
      assert.ok(Number.isFinite(shownGB), `${id}: parsed remaining GB from ${shown}`);
      assert.ok(shownGB <= p.availMB / 1024 + 0.05 && shownGB <= p.totalMB / 1024 + 0.05, `${id}: net ${shownGB} GB must be <= avail/total`);
    }
    assert.match(text(node(r.root, "host-resources-pc-sub-cpu-srv-gong").props.children), /7\.0 \/ 8 核/);
    assert.match(text(node(r.root, "host-resources-pc-sub-mem-srv-gong").props.children), /39\.5 \/ 63\.7 GB/);
    // One-line footer: style radiogroup + interval group + manual refresh.
    const controls = flat(node(r.root, "host-resources-pc-controls").props.style); assert.equal(controls.flexDirection, "row"); assert.equal(controls.flexWrap, "wrap"); assert.equal(controls.minWidth, 0); assert.equal(controls.justifyContent, "space-between");
    assert.equal(node(r.root, "host-resources-style-switch").props.accessibilityRole, "radiogroup");
    assert.equal(node(r.root, "host-resources-style-bars").props.accessibilityRole, "radio"); assert.equal(node(r.root, "host-resources-style-bars").props.accessibilityState.checked, true);
    await act(async () => { node(r.root, "host-resources-style-rings").props.onPress(); }); await settle(3);
    assert.equal(node(r.root, "host-resources-style-rings").props.accessibilityState.checked, true);
    assert.equal((await import("../../client/mobile-resource-bar-style.ts")).getResourceBarStyle(globalThis), "rings");
    await act(async () => { node(r.root, "host-resources-interval-5").props.onPress(); }); await settle(2);
    assert.match(text(node(r.root, "host-resources-popover-subtitle").props.children), /^每 5s 自动刷新/);
    await act(async () => { node(r.root, "host-resources-pause-toggle").props.onPress(); }); await settle();
    assert.deepEqual(controlCalls.at(-1), { action: "set_paused", paused: true }); assert.equal(text(node(r.root, "host-resources-scheduler-badge").props.children), "已暂停");
    await act(async () => { node(r.root, "host-resources-close").props.onPress(); }); assert.equal(closed, 1);
  } finally { await unmountStructure(r); }
});
