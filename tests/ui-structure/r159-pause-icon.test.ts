/**
 * R159 — PC orchestrator detail popover pause/resume control uses Paseo's native vector Icon
 * (Lucide Pause/Play) with clean text labels and never contains emoji glyphs (U+23F8/U+25B6).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement as h } from "react";
import { act } from "react-test-renderer";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { AppState } from "../../scripts/ui-structure/rn-mock.tsx";
import { HostResourcesDetailPopover } from "../../client/host-resources.tsx";
import { registerHostResourcesExecutor } from "../../client/host-resources-pool.ts";
import { resetSharedHostResourcesRuntime, getSharedHostResourcesRuntime } from "../../client/host-resources-store.ts";

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", surface3: "#e4e4e7",
    border: "#e4e4e7", foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A",
    accentForeground: "#ffffff", statusSuccess: "#20744A", statusWarning: "#d4a44a", statusDanger: "#b04138",
  },
  fontSize: { sm: 12, base: 14, lg: 16, xl: 18, "2xl": 20, "3xl": 24, "4xl": 30, content: 14, code: 12 },
};
const layout = { compact: false, platform: "web" as const };
const host = { id: "srv-a", label: "公司-笔记本" };
const FORBIDDEN_PAUSE_PLAY_GLYPHS = /[\u23F8\u23EF\u23F9\u23FA\u25B6\u25B8\u25BA\u23F5\uFE0F]/u;

function snapshot(serverId: string, overrides: Record<string, unknown> = {}): any {
  return {
    serverId, hostname: `${serverId}-host`, platform: "win32", cpuCores: 8, cpuUsageRatio: 0.32,
    cpuUsedCores: 2.6, cpuPercent: 32, cpuReady: true, totalMemMB: 32768, availMemMB: 15401,
    usedMemMB: 17367, memUsageRatio: 0.53, memPercent: 53, containerCapped: false,
    capacityState: "open", sampledAt: 1_000, ...overrides,
  };
}

function resetR159Globals() {
  resetSharedHostResourcesRuntime(globalThis as any);
  delete (globalThis as any)[Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-pool.v1")];
  resetHarness();
  AppState.__reset();
}

async function settle(rounds = 8) {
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

function controllerView(paused: boolean): any {
  return {
    version: 1,
    role: "controller",
    generatedAt: "2026-12-26T12:00:00.000Z",
    doorbellPaused: paused,
    summaryLine: paused ? "自动唤醒已暂停 · 共 1 个会话在跑" : "当前无任务被主机资源卡住 · 1 个会话在跑",
    hosts: [{
      serverId: "srv-a", label: "公司-笔记本", isLocal: true, isController: true, online: true,
      cpuReady: true, cpuPercent: 32, cpuAvg60s: 0.28, cpuCores: 8, cpuUsedCores: 2.6,
      memPercent: 53, memUsedGB: 17.0, memTotalGB: 32.0, availMemMB: 15401,
      runningCount: 1, dshRunningCount: 1, stale: false, error: null, statusText: "主控机", statusTone: "controller",
    }],
    doorbells: [],
  };
}

test("R159 PC pause/resume control: native Pause/Play vector icons, clean text labels, and zero pause/play emoji glyphs in any button", async () => {
  resetR159Globals();
  harness.hosts = [{ serverId: "srv-a", label: "公司-笔记本", status: "online" }];
  let paused = false;
  const pauseCalls: unknown[] = [];
  registerHostResourcesExecutor(async () => snapshot("srv-a"), globalThis as any, {
    invokeView: async () => controllerView(paused),
    invokeControl: async (input: any) => {
      pauseCalls.push(input);
      if (input?.action === "set_paused") paused = input.paused === true;
      return controllerView(paused);
    },
  }).setServerId("srv-a");
  const renderer = await renderStructure(h(HostResourcesDetailPopover, { theme, host, layout, close: () => {}, openScreen: () => {} } as any));
  try {
    await settle();
    assertCleanStructure(renderer.toJSON());
    assert.equal(getSharedHostResourcesRuntime().getState().orchestratorView?.doorbellPaused, false);
    const pauseButton = () => renderer.root.findAll((node: any) => typeof node.type === "string" && node.props?.testID === "host-resources-pause-toggle")[0];
    const iconsOf = (node: any) => node.findAll((child: any) => child.type === "Icon");
    const textOfButton = (node: any) => node.findAll((child: any) => child.type === "Text").map((child: any) => textOf(child.props.children)).join("");

    let button = pauseButton();
    let icons = iconsOf(button);
    assert.equal(icons.length, 1, "unpaused button renders exactly one native vector icon");
    assert.equal(icons[0].props.name, "Pause", "unpaused icon is Lucide Pause");
    assert.equal(icons[0].props.color, theme.colors.foregroundMuted, "R188: quiet icon-only title action");
    assert.equal(textOfButton(button), "", "R188 final design: title actions are icon-only");
    assert.equal(button.props.accessibilityLabel, "暂停唤醒");
    assert.equal(button.props.title, "暂停唤醒");
    assert.equal(FORBIDDEN_PAUSE_PLAY_GLYPHS.test(textOf(button.children)), false);

    await act(async () => { pauseButton().props.onPress(); });
    await settle();
    assert.deepEqual(pauseCalls.at(-1), { action: "set_paused", paused: true });
    assert.equal(getSharedHostResourcesRuntime().getState().orchestratorView?.doorbellPaused, true);
    button = pauseButton();
    icons = iconsOf(button);
    assert.equal(icons.length, 1, "paused button renders exactly one native vector icon");
    assert.equal(icons[0].props.name, "Play", "paused icon is Lucide Play");
    assert.equal(icons[0].props.color, theme.colors.accent);
    assert.equal(textOfButton(button), "", "icon-only title action");
    assert.equal(button.props.accessibilityLabel, "恢复唤醒");
    assert.equal(button.props.title, "恢复唤醒");

    await act(async () => { pauseButton().props.onPress(); });
    await settle();
    assert.deepEqual(pauseCalls.at(-1), { action: "set_paused", paused: false });
    button = pauseButton();
    icons = iconsOf(button);
    assert.equal(icons.length, 1);
    assert.equal(icons[0].props.name, "Pause");
    assert.equal(textOfButton(button), "");
    assert.equal(button.props.accessibilityLabel, "暂停唤醒");

    // No button anywhere in the popover may carry pause/play Unicode glyphs.
    const buttons = renderer.root.findAll((node: any) => typeof node.type === "string" && node.props?.accessibilityRole === "button");
    assert.ok(buttons.length >= 1);
    for (const candidate of buttons) {
      assert.equal(FORBIDDEN_PAUSE_PLAY_GLYPHS.test(textOf(candidate.children)), false, `button text must be emoji-free: ${textOf(candidate.children)}`);
    }
    const source = readFileSync(new URL("../../client/host-resources.tsx", import.meta.url), "utf8");
    assert.equal(FORBIDDEN_PAUSE_PLAY_GLYPHS.test(source), false, "client source never embeds pause/play emoji characters");
    assert.match(source, /from "@getpaseo\/plugin\/client\/ui"/);
    assert.match(source, /\bIcon\b/);
  } finally {
    await unmountStructure(renderer);
  }
});
