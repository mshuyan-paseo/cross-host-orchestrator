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

// ---- v0.5.3: hydration remount + toast feedback regressions ----

function findInput(renderer: any, label: string): any {
  const node = renderer.root.findAll((n: any) => n.type === "SettingsInput" && n.props?.label === label)[0];
  assert.ok(node, `expected a SettingsInput labelled ${label}`);
  return node;
}

test("hydration: loading→ready remounts inputs with the hydrated values, not the stale first frame", async () => {
  resetHarness();
  harness.settingsOverride = { status: "loading" };
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  await act(async () => {
    harness.settingsOverride = ready(fullValues);
    // A fresh props reference forces the re-render the real host's reactive useSettings would
    // deliver; the harness double reads settingsOverride at render time.
    renderer.update(h(CrossHostOrchestratorSettings, { ...props }));
  });
  await act(async () => { await Promise.resolve(); });
  // The uncontrolled host input only applies initialValue at mount: the key must change AFTER
  // hydration (hydratedRevision), otherwise the first ready frame's empty draft stays on screen.
  const label = findInput(renderer, "本机主控标识");
  assert.equal(label.props["data-current-text"], "main-controller");
  assert.equal(findInput(renderer, "强制投递等待秒数").props["data-current-text"], "600");
  assert.equal(findInput(renderer, "本机节点提示").props["data-current-text"], "node-01");
  assert.equal(findInput(renderer, "补充环境约定").props["data-current-text"], fullValues.extraNotes);
  assertCleanStructure(renderer.toJSON());
  await unmountStructure(renderer);
});

test("hydration: reset() bumps the revision and remounts inputs with the restored defaults", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues, {
    reset: async () => {
      harness.settingsOverride = ready({}, { revision: "2" });
      return true;
    },
  });
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  await act(async () => {
    findInput(renderer, "本机主控标识").props.onChangeText("未保存的草稿");
  });
  assert.equal(findInput(renderer, "本机主控标识").props["data-current-text"], "未保存的草稿");
  // Park a REAL validation error first (invalid wait text with delivery on): the subsequent
  // reset's setNotice("")/setErrors(null) then change state for real, so the revision bump is
  // observed by a committed update. (A no-op setState would let React's bailout-verification
  // render consume the effect deps against the harness's non-reactive settings double.)
  await act(async () => {
    findInput(renderer, "强制投递等待秒数").props.onChangeText("abc");
  });
  await act(async () => {
    renderer.root.findByProps({ label: "保存设置" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ label: "保存设置" }).props.hint, "validation error is parked");
  await act(async () => {
    renderer.root.findByProps({ label: "恢复默认设置" }).props.onPress();
  });
  await act(async () => {
    renderer.update(h(CrossHostOrchestratorSettings, { ...props }));
  });
  const label = findInput(renderer, "本机主控标识");
  assert.equal(label.props["data-current-text"], "", "reset must show the restored default, not the stale draft");
  assert.equal(findInput(renderer, "强制投递等待秒数").props["data-current-text"], "120");
  assertCleanStructure(renderer.toJSON());
  await unmountStructure(renderer);
});

test("save feedback: success toast survives the post-save hydration that clears the inline notice", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues, {
    save: async () => {
      harness.settingsOverride = ready({ ...fullValues, controllerLabel: "saved-label" }, { revision: "2" });
      return true;
    },
  });
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  // Park a real validation error, then repair it: the successful save's setErrors(null) is a real
  // state change, so the post-save revision bump hydrates through a committed update (see the
  // reset scenario for why a no-op setState would mask the effect against the static double).
  await act(async () => {
    findInput(renderer, "强制投递等待秒数").props.onChangeText("abc");
  });
  await act(async () => {
    renderer.root.findByProps({ label: "保存设置" }).props.onPress();
  });
  await act(async () => {
    findInput(renderer, "强制投递等待秒数").props.onChangeText("600");
  });
  await act(async () => {
    renderer.root.findByProps({ label: "保存设置" }).props.onPress();
  });
  await act(async () => {
    renderer.update(h(CrossHostOrchestratorSettings, { ...props }));
  });
  const success = harness.toastCalls.find((call) => call.message === "已保存，立即生效。");
  assert.ok(success, "save success must be reported through useToast");
  assert.equal(success!.kind, "show");
  assert.equal(success!.options?.variant, "success");
  // The revision bump hydrates and clears `notice` in the same commit; the toast is independent.
  const saveAction = renderer.root.findByProps({ label: "保存设置" });
  assert.ok(!String(saveAction.props.hint ?? "").includes("已保存"), "the inline notice is cleared by hydration");
  assert.equal(findInput(renderer, "本机主控标识").props["data-current-text"], "saved-label");
  assertCleanStructure(renderer.toJSON());
  await unmountStructure(renderer);
});

test("save feedback: a revision conflict reports an error toast", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues, { save: async () => false });
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  await act(async () => {
    renderer.root.findByProps({ label: "保存设置" }).props.onPress();
  });
  const conflict = harness.toastCalls.find((call) => call.message === "未保存：设置已在别处修改，请重新读取后再试。");
  assert.ok(conflict, "a conflict must be reported through useToast");
  assert.equal(conflict!.kind, "error");
  await unmountStructure(renderer);
});

test("copy prompt: success and clipboard failure both give explicit toast feedback", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues);
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  await act(async () => {
    renderer.root.findByProps({ label: "复制完整渲染 Prompt" }).props.onPress();
  });
  assert.deepEqual(harness.toastCalls.at(-1), { kind: "show", message: "已复制完整渲染 Prompt。", options: { variant: "success" } });
  harness.copyTextImpl = async () => { throw new Error("clipboard denied"); };
  await act(async () => {
    renderer.root.findByProps({ label: "复制完整渲染 Prompt" }).props.onPress();
  });
  const failure = harness.toastCalls.at(-1)!;
  assert.equal(failure.kind, "error");
  assert.match(failure.message, /复制失败/);
  await unmountStructure(renderer);
});

test("R124: one-click DND switch is wired to paused and the current-status row reflects the draft", async () => {
  resetHarness();
  harness.settingsOverride = ready({ ...fullValues, paused: true });
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  assertCleanStructure(renderer.toJSON());
  const dnd = renderer.root.findByProps({ label: "勿扰 / 暂不接单" });
  assert.equal(dnd.props.value, true, "persisted paused=true hydrates the switch on");
  const statusOn = renderer.root.findByProps({ label: "当前勿扰状态" });
  assert.match(String(statusOn.props.hint ?? ""), /勿扰中/);
  assert.match(String(statusOn.props.hint ?? ""), /暂不接单/);
  await act(async () => {
    dnd.props.onValueChange(false);
  });
  const statusOff = renderer.root.findByProps({ label: "当前勿扰状态" });
  assert.match(String(statusOff.props.hint ?? ""), /正常接单|可接单/);
  assert.equal(String(statusOff.props.hint ?? "").includes("勿扰中"), false);
  assertCleanStructure(renderer.toJSON());
  // The old phase-1 placeholder row is gone; only the real one-click switch remains.
  assert.equal(renderer.root.findAll((n: any) => n.props?.label === "暂勿扰标志（paused）").length, 0);
  await unmountStructure(renderer);
});
