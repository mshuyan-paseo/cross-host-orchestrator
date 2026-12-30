/**
 * R250 UI structure — real component/store wiring for resource-bar resilience.
 *
 *  1. The desktop popover keeps live direct CPU/memory values when the scheduler capacity is an
 *     empty `unknown` object, and exposes the honest fallback note in the row tooltip/aria label.
 *  2. index.client wires the unbound executor's onWake to serverIdResolver.refresh so a directory
 *     that already reports an online host resolves + binds immediately instead of waiting 5s;
 *     cleanup removes both the executor and its wake callback.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { act } from "react-test-renderer";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { AppState } from "../../scripts/ui-structure/rn-mock.tsx";
import { HostResourcesDetailPopover } from "../../client/host-resources.tsx";
import {
  HostResourcesController,
  getSharedHostResourcesRuntime,
  resetSharedHostResourcesRuntime,
} from "../../client/host-resources-store.ts";
import { getHostResourcesPoolEntries, registerHostResourcesExecutor } from "../../client/host-resources-pool.ts";
import { buildCapacityHostView } from "../../shared/capacity-build.ts";
import contribute from "../../index.client.tsx";
import type { HostResourcesSnapshot } from "../../shared/host-resources.ts";

const theme: any = {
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
const host = { id: "srv-home", label: "家-pc" };

function resetR250Globals() {
  resetSharedHostResourcesRuntime(globalThis as any);
  delete (globalThis as any)[Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-pool.v1")];
  resetHarness();
  AppState.__reset();
}

async function settle(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setImmediate(resolve));
    });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function textOf(node: any): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
}

function nodeByTestID(renderer: any, testID: string) {
  const nodes = renderer.root.findAll((node: any) => typeof node.type === "string" && node.props?.testID === testID);
  assert.equal(nodes.length, 1, `expected exactly one node with testID ${testID}, got ${nodes.length}`);
  return nodes[0];
}

function directSnapshot(serverId: string): HostResourcesSnapshot {
  const sampledAt = Date.now();
  const totalMemMB = 32768;
  const availMemMB = 10240;
  const usedMemMB = totalMemMB - availMemMB;
  return {
    serverId,
    hostname: `${serverId}-host`,
    platform: "win32",
    cpuCores: 8,
    cpuUsageRatio: 0.25,
    cpuUsedCores: 2,
    cpuPercent: 25,
    cpuReady: true,
    cpuAvg60s: 0.2,
    cpuAvg60sSpanMs: 60_000,
    totalMemMB,
    availMemMB,
    usedMemMB,
    memUsageRatio: usedMemMB / totalMemMB,
    memPercent: Math.round((usedMemMB / totalMemMB) * 100),
    containerCapped: false,
    capacityState: "open",
    hostRole: "interactive",
    runningCount: 1,
    dshRunningCount: 0,
    sampledAt,
  } as HostResourcesSnapshot;
}

test("R250 UI-01 desktop popover: empty unknown scheduler capacity yields to the fresh direct snapshot with real numbers and honest fallback tooltip", async () => {
  resetR250Globals();
  harness.hosts = [{ serverId: "srv-home", label: "家-pc", status: "online" }];
  const snapshot = directSnapshot("srv-home");
  const schedulerCapacity = buildCapacityHostView({ unknown: true, facts: {} });
  assert.equal(schedulerCapacity.verdict.code, "unknown");
  const controllerView = {
    version: 1 as const,
    role: "controller" as const,
    generatedAt: new Date().toISOString(),
    doorbellPaused: false,
    summaryLine: "当前无任务被主机资源卡住 · 暂无运行中会话",
    hosts: [
      {
        serverId: "srv-home",
        label: "家-pc",
        isLocal: true,
        isController: true,
        online: true,
        cpuReady: true,
        cpuPercent: 25,
        cpuAvg60s: 0.2,
        cpuCores: 8,
        cpuUsedCores: 2,
        memPercent: 69,
        memUsedGB: 22.5,
        memTotalGB: 32,
        availMemMB: 10240,
        runningCount: 1,
        dshRunningCount: 0,
        stale: false,
        error: null,
        statusText: "未知",
        statusTone: "ok" as const,
        capacity: schedulerCapacity,
      },
    ],
    doorbells: [],
  };
  registerHostResourcesExecutor(async () => snapshot, globalThis as any, {
    invokeView: async () => controllerView as any,
  }).setServerId("srv-home");
  const renderer = await renderStructure(
    h(HostResourcesDetailPopover as any, { theme, host, layout, close: () => {}, openScreen: () => {} }),
  );
  try {
    await settle(24);
    const runtime = getSharedHostResourcesRuntime();
    assert.equal(runtime.getState().hosts[0]?.status, "ready", "direct snapshot loaded");
    assert.ok(runtime.getState().orchestratorView, "controller view loaded");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-cpu-value-srv-home")), "80", "direct CPU remaining is shown");
    assert.equal(textOf(nodeByTestID(renderer, "host-capacity-mem-value-srv-home")), "10.0", "direct physical available memory is shown");
    assert.ok(nodeByTestID(renderer, "host-capacity-cpu-bar-srv-home"), "direct CPU bar is drawn");
    assert.ok(nodeByTestID(renderer, "host-capacity-mem-bar-srv-home"), "direct memory bar is drawn");
    assert.notEqual(textOf(nodeByTestID(renderer, "host-capacity-verdict-srv-home")), "未知");
    const row = nodeByTestID(renderer, "host-capacity-row-srv-home");
    const aria = String(row.props.accessibilityLabel);
    assert.ok(aria.includes("指标未就绪或已过期"), `aria carries the scheduler status hint: ${aria}`);
    assert.ok(aria.includes("直连实时读数"), `aria honestly labels the direct reading: ${aria}`);
    assert.equal(row.props.title, aria, "desktop hover tooltip equals aria label");
  } finally {
    await unmountStructure(renderer);
    resetR250Globals();
  }
});

test("R250 UI-02 index.client wake wiring: an online unbound host wakes the sleeping serverId resolver immediately, binds the executor, and cleanup removes the callback", async () => {
  resetR250Globals();
  let listCalls = 0;
  let selfAvailable = false;
  const client: any = {
    rpc: async () => directSnapshot("srv-home"),
    paseo: {
      hosts: {
        list: async () => {
          listCalls += 1;
          if (selfAvailable) return { self: { serverId: "srv-home", label: "家-pc" }, hosts: [] };
          return { hosts: [] };
        },
      },
    },
    addSettingsScreen: () => () => {},
    addSidebarFooterItem: () => () => {},
    addSidebarHeaderItem: () => () => {},
  };
  const cleanup = contribute(client);
  const controller = new HostResourcesController({
    root: globalThis as any,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    directoryDebounceMs: 10,
    maxDirectoryDebounceMs: 30,
  });
  try {
    await settle(8);
    assert.equal(listCalls, 1, "initial hosts.list() lookup completed with no self id and is now sleeping");
    assert.equal(getHostResourcesPoolEntries(globalThis as any)[0]?.serverId, null, "executor is unbound after the failed self lookup");

    selfAvailable = true;
    const startedAt = Date.now();
    controller.setHosts([{ serverId: "srv-home", label: "家-pc", status: "online" }]);
    while (listCalls < 2 && Date.now() - startedAt < 300) await sleep(5);
    await settle(8);
    assert.equal(listCalls, 2, "directory-driven wake re-queried hosts.list() immediately without waiting 5s");
    assert.ok(Date.now() - startedAt < 300, "binding happened inside the immediate wake window");
    assert.equal(getHostResourcesPoolEntries(globalThis as any)[0]?.serverId, "srv-home", "resolved self serverId bound to the executor");
  } finally {
    controller.dispose();
    await cleanup();
  }
  assert.deepEqual(getHostResourcesPoolEntries(globalThis as any), [], "cleanup unregisters the executor and its wake callback");
  const callsAfterCleanup = listCalls;
  const later = new HostResourcesController({ root: globalThis as any });
  try {
    later.setHosts([{ serverId: "srv-home", label: "家-pc", status: "online" }]);
    await sleep(30);
    assert.equal(listCalls, callsAfterCleanup, "no resolver wake callback leaks after cleanup");
  } finally {
    later.dispose();
    resetR250Globals();
  }
});
