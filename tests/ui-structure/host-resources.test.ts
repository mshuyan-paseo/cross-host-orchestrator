/**
 * R148 integrated resource-bar UI runtime structure + shared-state contracts.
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
const darkTheme = {
  colors: {
    ...theme.colors,
    surface0: "#0b0b0e",
    surface1: "#131318",
    surface2: "#1b1b22",
    surface3: "#2a2a33",
    foreground: "#f4f4f5",
    foregroundMuted: "#a1a1aa",
    border: "#27272a",
    statusWarning: "#fbbf24",
    statusDanger: "#f87171",
  },
  fontSize: theme.fontSize,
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

function textByTestID(renderer: any, testID: string): string {
  const nodes = nodesByTestID(renderer, testID);
  assert.ok(nodes.length >= 1, `expected at least one node with testID ${testID}`);
  return textOf(nodes[0].children).replace(/\s+/g, " ").trim();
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

test("R148 index.client: desktop/web registers sidebar FOOTER item only, iOS/Android register neither header nor footer while executor/RPC stays registered on every platform", async () => {
  resetR144Globals();
  const { Platform } = await import("../../scripts/ui-structure/rn-mock.tsx");
  const originalOS = Platform.OS;
  const registrations: any = { header: [], footer: [], settings: [], cleaned: [] };
  let headerCalls = 0;
  const client: any = {
    rpc: async () => snapshot("srv-a"),
    paseo: { hosts: { list: async () => ({ self: { serverId: "srv-a", label: "A" }, hosts: [] }) } },
    addSettingsScreen: (c: any) => { registrations.settings.push(c); return () => registrations.cleaned.push("settings"); },
    addSidebarHeaderItem: (c: any) => { headerCalls += 1; registrations.header.push(c); return () => registrations.cleaned.push("header"); },
    addSidebarFooterItem: (c: any) => { registrations.footer.push(c); return () => registrations.cleaned.push("footer"); },
  };
  try {
    Platform.OS = "web";
    const cleanupWeb = contribute(client);
    await settle(2);
    assert.equal(registrations.settings.length, 1, "settings screen remains registered");
    assert.equal(registrations.footer.length, 1, "desktop web registers footer item");
    assert.equal(registrations.header.length, 0, "desktop web never registers a header item");
    assert.equal(headerCalls, 0);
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
    assert.equal(registrations.cleaned.includes("header"), false);

    for (const os of ["ios", "android"]) {
      registrations.header.length = 0;
      registrations.footer.length = 0;
      registrations.settings.length = 0;
      registrations.cleaned.length = 0;
      Platform.OS = os;
      const cleanupMobile = contribute(client);
      await settle(2);
      assert.equal(registrations.header.length, 0, `mobile ${os} must NOT call addSidebarHeaderItem (R149 owns the integrated mobile bar)`);
      assert.equal(registrations.footer.length, 0, `mobile ${os} must NOT mount the PC footer bar`);
      assert.equal(headerCalls, 0, `addSidebarHeaderItem is never invoked on ${os}`);
      assert.equal(registrations.settings.length, 1, "settings screen remains registered on mobile");
      // Backend read-only capability stays alive on mobile: executor registered + bound + invocable.
      entries = getHostResourcesPoolEntries(globalThis as any);
      assert.equal(entries.length, 1, `mobile ${os}: getHostResources executor remains registered`);
      assert.equal(entries[0].serverId, "srv-a", `mobile ${os}: executor still binds its daemon serverId`);
      const snap = await entries[0].invoke();
      assert.equal(snap.serverId, "srv-a");
      await cleanupMobile();
      assert.deepEqual(getHostResourcesPoolEntries(globalThis as any), [], `mobile ${os}: cleanup unregisters executor`);
      assert.ok(registrations.cleaned.includes("settings"));
      assert.equal(registrations.cleaned.includes("header"), false);
      assert.equal(registrations.cleaned.includes("footer"), false);
    }
  } finally {
    Platform.OS = originalOS;
  }
});
