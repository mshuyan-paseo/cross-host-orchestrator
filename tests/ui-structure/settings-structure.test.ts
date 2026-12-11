/**
 * canonical-v3 G2 runtime structure scenarios for client/settings.tsx (the only settings screen
 * in this repo). Renders the REAL component through the faithful host doubles and asserts the
 * converged structure contract (U5 at most one row per card slot, U2 card-slot/Section parents,
 * U4 no nested cards, U1 no text in Section trailing, U3 non-empty labels).
 *
 * Coverage: loading / invalid(error) / empty / full / saving-disabled / delivery-off / compact
 * render / add-host / add-mapping / remove-host / toggle-delivery interactions. This screen has
 * no collapsible sections and does not branch on layout (compact render proves structure parity).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { act } from "react-test-renderer";
import { renderStructure, assertCleanStructure, structureStats, unmountStructure } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { CrossHostOrchestratorSettings } from "../../client/settings.tsx";
import { crossHostOrchestratorSettingsSchema } from "../../shared/settings.ts";

const props = { theme: { colors: {} }, host: { id: "h", label: "H" }, layout: { compact: false, platform: "web" } } as any;

function ready(values: unknown, extra: Record<string, unknown> = {}) {
  return {
    status: "ready",
    values: crossHostOrchestratorSettingsSchema.parse(values),
    // SDK contracts.d.ts: useSettings revision is a string (v3-r2 double semantics alignment).
    revision: "1",
    saving: false,
    saveError: null,
    save: async () => true,
    reload: async () => {},
    reset: async () => true,
    ...extra,
  };
}

const fullValues = {
  enabled: true,
  controllerLabel: "main-controller",
  controllerNodeHint: "node-01",
  localHostPathStyle: "windows",
  controllerFallbackProjectDir: "E:\\ai-workspace\\杂项",
  enforceLocalReportPaths: true,
  targetHosts: [
    { label: "win-worker", serverId: "srv-1", os: "windows", hostname: "win-host", dshPermissionNote: "danger-full-access", fallbackProjectDir: "E:\\ai-workspace\\杂项" },
    { label: "cage", serverId: "srv-2", os: "linux", hostname: "cage-1", dshPermissionNote: "", fallbackProjectDir: "/e/ai-workspace/杂项" },
  ],
  pathMappings: [
    { localPrefix: "E:\\ai-workspace\\", remoteHostLabel: "cage", remotePrefix: "/e/ai-workspace/" },
    { localPrefix: "D:\\work\\", remoteHostLabel: "win-worker", remotePrefix: "D:\\work\\" },
  ],
  extraNotes: "补充约定：派单写清边界。",
  notificationDeliveryEnabled: true,
  notificationForceWaitSeconds: 600,
};

function countActions(renderer: any, label: string): number {
  return renderer.root.findAll((n: any) => typeof n.type === "string" && n.props?.label === label).length;
}

test("loading: structure clean", async () => {
  resetHarness();
  harness.settingsOverride = { status: "loading" };
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  assertCleanStructure(renderer.toJSON());
  await unmountStructure(renderer);
});

test("invalid (error): structure clean", async () => {
  resetHarness();
  harness.settingsOverride = { status: "invalid", error: "settings read failed" };
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  assertCleanStructure(renderer.toJSON());
  assert.ok(countActions(renderer, "重新读取") >= 1);
  await unmountStructure(renderer);
});

test("empty defaults: structure clean", async () => {
  resetHarness(); // useSettings defaults to ready with schema.parse({})
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  const result = assertCleanStructure(renderer.toJSON());
  assert.ok(result.stats.cards >= 8, `expected the settings cards, got ${result.stats.cards}`);
  assert.ok(result.stats.rows > 0);
  assert.equal(countActions(renderer, "删除这台主机"), 0);
  assert.equal(countActions(renderer, "删除这条映射"), 0);
  await unmountStructure(renderer);
});

test("full data (hosts + mappings + notes): structure clean", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues);
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  const result = assertCleanStructure(renderer.toJSON());
  assert.equal(countActions(renderer, "删除这台主机"), 2);
  assert.equal(countActions(renderer, "删除这条映射"), 2);
  assert.ok(result.stats.cards >= 12, `header + per-entry cards expected, got ${result.stats.cards}`);
  await unmountStructure(renderer);
});

test("saving (all rows disabled/locked): structure clean", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues, { saving: true });
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  assertCleanStructure(renderer.toJSON());
  const save = renderer.root.findAll((n: any) => typeof n.type === "string" && n.props?.label === "保存设置")[0];
  assert.equal(save.props.disabled, true);
  await unmountStructure(renderer);
});

test("delivery disabled with custom wait: structure clean", async () => {
  resetHarness();
  harness.settingsOverride = ready({ ...fullValues, notificationDeliveryEnabled: false, notificationForceWaitSeconds: 30 });
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  assertCleanStructure(renderer.toJSON());
  await unmountStructure(renderer);
});

test("compact render: structure identical (screen does not branch on layout)", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues);
  const wide = await renderStructure(h(CrossHostOrchestratorSettings, props));
  const compact = await renderStructure(h(CrossHostOrchestratorSettings, { ...props, layout: { compact: true, platform: "ios" } } as any));
  assertCleanStructure(wide.toJSON());
  assertCleanStructure(compact.toJSON());
  assert.deepEqual(structureStats(compact.toJSON()), structureStats(wide.toJSON()));
  await unmountStructure(wide);
  await unmountStructure(compact);
});

test("interaction: add a target host — new sibling card stays clean", async () => {
  resetHarness();
  harness.settingsOverride = ready({});
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  const before = structureStats(renderer.toJSON()).cards;
  await act(async () => {
    renderer.root.findByProps({ label: "添加目标主机" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  assert.equal(countActions(renderer, "删除这台主机"), 1);
  assert.equal(structureStats(renderer.toJSON()).cards, before + 1);
  await unmountStructure(renderer);
});

test("interaction: add a path mapping — new sibling card stays clean", async () => {
  resetHarness();
  harness.settingsOverride = ready({});
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  const before = structureStats(renderer.toJSON()).cards;
  await act(async () => {
    renderer.root.findByProps({ label: "添加路径映射" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  assert.equal(countActions(renderer, "删除这条映射"), 1);
  assert.equal(structureStats(renderer.toJSON()).cards, before + 1);
  await unmountStructure(renderer);
});

test("interaction: remove a target host — remaining cards stay clean", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues);
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  await act(async () => {
    renderer.root.findAll((n: any) => typeof n.type === "string" && n.props?.label === "删除这台主机")[0].props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  assert.equal(countActions(renderer, "删除这台主机"), 1);
  await unmountStructure(renderer);
});

test("interaction: toggle delivery off — wait input disables, structure clean", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues);
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  await act(async () => {
    renderer.root.findByProps({ label: "启用子会话结果及时投递" }).props.onValueChange(false);
  });
  assertCleanStructure(renderer.toJSON());
  const wait = renderer.root.findAll((n: any) => typeof n.type === "string" && n.props?.label === "强制投递等待秒数")[0];
  assert.equal(wait.props.disabled, true);
  await unmountStructure(renderer);
});
