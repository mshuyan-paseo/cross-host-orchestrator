import assert from "node:assert/strict";
import { test } from "node:test";
import {
  crossHostOrchestratorSettingsSchema,
  DEFAULT_CROSS_HOST_SETTINGS,
  validateCrossHostSettingsDraft,
} from "../shared/settings.ts";

test("default enabled is false", () => {
  assert.equal(DEFAULT_CROSS_HOST_SETTINGS.enabled, false);
});

test("empty object parses safely with defaults", () => {
  const parsed = crossHostOrchestratorSettingsSchema.parse({});
  assert.equal(parsed.enabled, false);
  assert.deepEqual(parsed.targetHosts, []);
  assert.deepEqual(parsed.pathMappings, []);
});

test("settings reject invalid values", () => {
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ enabled: "yes" }).success, false);
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ localHostPathStyle: "unix" }).success, false);
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ targetHosts: [{ label: "" }] }).success, false);
});

test("validateCrossHostSettingsDraft ignores fully blank rows", () => {
  const { values, errors } = validateCrossHostSettingsDraft({
    targetHosts: [{ label: "", serverId: "", os: "linux", hostname: "", dshPermissionNote: "" }],
    pathMappings: [{ localPrefix: "", remoteHostLabel: "", remotePrefix: "" }],
  });
  assert.deepEqual(values.targetHosts, []);
  assert.deepEqual(values.pathMappings, []);
  assert.equal(errors, null);
});

test("validateCrossHostSettingsDraft rejects half-filled mapping", () => {
  const { errors } = validateCrossHostSettingsDraft({
    pathMappings: [{ localPrefix: "/e/", remoteHostLabel: "", remotePrefix: "" }],
  });
  assert.ok(errors);
  assert.ok(errors.pathMappings.length > 0);
  assert.equal(errors.pathMappings[0].field, "remoteHostLabel");
});

test("validateCrossHostSettingsDraft rejects duplicate serverId", () => {
  const { errors } = validateCrossHostSettingsDraft({
    targetHosts: [
      { label: "A", serverId: "srv-1", os: "linux", hostname: "", dshPermissionNote: "" },
      { label: "B", serverId: "srv-1", os: "linux", hostname: "", dshPermissionNote: "" },
    ],
  });
  assert.ok(errors);
  assert.ok(errors.targetHosts.some((e) => e.field === "serverId" && e.message.includes("重复")));
});

test("validateCrossHostSettingsDraft rejects empty label", () => {
  const { errors } = validateCrossHostSettingsDraft({
    targetHosts: [{ label: "", serverId: "srv-1", os: "linux", hostname: "", dshPermissionNote: "" }],
  });
  assert.ok(errors);
  assert.ok(errors.targetHosts.some((e) => e.field === "label"));
});

test("fallback dirs default to empty string", () => {
  assert.equal(DEFAULT_CROSS_HOST_SETTINGS.controllerFallbackProjectDir, "");
  const parsed = crossHostOrchestratorSettingsSchema.parse({
    targetHosts: [{ label: "A", serverId: "srv-1", os: "linux" }],
  });
  assert.equal(parsed.targetHosts[0].fallbackProjectDir, "");
});

test("fallback dirs are trimmed and preserved", () => {
  const parsed = crossHostOrchestratorSettingsSchema.parse({
    controllerFallbackProjectDir: "  /e/ai-workspace/杂项  ",
    targetHosts: [{ label: "A", serverId: "srv-1", os: "linux", fallbackProjectDir: "  E:\\ai-workspace\\杂项  " }],
  });
  assert.equal(parsed.controllerFallbackProjectDir, "/e/ai-workspace/杂项");
  assert.equal(parsed.targetHosts[0].fallbackProjectDir, "E:\\ai-workspace\\杂项");

  const { values, errors } = validateCrossHostSettingsDraft({
    controllerFallbackProjectDir: "  /e/ai-workspace/杂项  ",
    targetHosts: [
      { label: "A", serverId: "srv-1", os: "linux", hostname: "", dshPermissionNote: "", fallbackProjectDir: "  E:\\ai-workspace\\杂项  " },
    ],
  });
  assert.equal(errors, null);
  assert.equal(values.controllerFallbackProjectDir, "/e/ai-workspace/杂项");
  assert.equal(values.targetHosts[0].fallbackProjectDir, "E:\\ai-workspace\\杂项");
});

test("legacy settings without fallback fields parse with smooth defaults", () => {
  const legacy = {
    enabled: true,
    controllerLabel: "主控",
    controllerNodeHint: "node-01",
    localHostPathStyle: "posix",
    enforceLocalReportPaths: true,
    targetHosts: [{ label: "A", serverId: "srv-1", os: "windows", hostname: "win-host", dshPermissionNote: "danger-full-access" }],
    pathMappings: [{ localPrefix: "/e/", remoteHostLabel: "A", remotePrefix: "E:\\" }],
    extraNotes: "",
  };
  const parsed = crossHostOrchestratorSettingsSchema.parse(legacy);
  assert.equal(parsed.controllerFallbackProjectDir, "");
  assert.equal(parsed.targetHosts[0].fallbackProjectDir, "");
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.targetHosts[0].label, "A");

  const { values, errors } = validateCrossHostSettingsDraft(legacy);
  assert.equal(errors, null);
  assert.equal(values.controllerFallbackProjectDir, "");
  assert.equal(values.targetHosts[0].fallbackProjectDir, "");
});

test("host row with only fallbackProjectDir filled is not ignored", () => {
  const { errors } = validateCrossHostSettingsDraft({
    targetHosts: [{ label: "", serverId: "", os: "linux", hostname: "", dshPermissionNote: "", fallbackProjectDir: "E:\\ai-workspace\\杂项" }],
  });
  assert.ok(errors);
  assert.ok(errors.targetHosts.some((e) => e.field === "label"));
  assert.ok(errors.targetHosts.some((e) => e.field === "serverId"));
});

test("fully blank host row including blank fallbackProjectDir is still ignored", () => {
  const { values, errors } = validateCrossHostSettingsDraft({
    targetHosts: [{ label: "", serverId: "", os: "linux", hostname: "", dshPermissionNote: "", fallbackProjectDir: "   " }],
  });
  assert.deepEqual(values.targetHosts, []);
  assert.equal(errors, null);
});

test("fallback dirs reject overlong values", () => {
  const long = "x".repeat(261);
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ controllerFallbackProjectDir: long }).success, false);
  assert.equal(
    crossHostOrchestratorSettingsSchema.safeParse({
      targetHosts: [{ label: "A", serverId: "srv-1", os: "linux", fallbackProjectDir: long }],
    }).success,
    false,
  );
});

// ---- 派单 134-D：退役「中继恢复补发」（REQ-02 retired）----
const RECOVERY_KEYS = [
  "childNotifyRecoveryEnabled",
  "childNotifyRecoveryMergeWindowSeconds",
  "childNotifyRecoveryPollSeconds",
];

test("134-D: settings schema no longer carries the three relay-recovery keys", () => {
  for (const key of RECOVERY_KEYS) {
    assert.ok(!(key in crossHostOrchestratorSettingsSchema.shape), `schema must not define ${key}`);
    assert.ok(!(key in DEFAULT_CROSS_HOST_SETTINGS), `defaults must not carry ${key}`);
  }
});

test("134-D: legacy persisted settings with residual recovery keys load and save cleanly, keep other values, strip the recovery keys", () => {
  // 真实用户升级场景：旧版本持久化的设置里残留三个补发键。
  const legacy = {
    enabled: true,
    controllerLabel: "主控",
    controllerNodeHint: "node-01",
    localHostPathStyle: "windows",
    controllerFallbackProjectDir: "E:\\ai-workspace\\杂项",
    enforceLocalReportPaths: true,
    targetHosts: [{ label: "A", serverId: "srv-1", os: "windows", hostname: "win-host", dshPermissionNote: "danger-full-access", fallbackProjectDir: "E:\\ai-workspace\\杂项" }],
    pathMappings: [{ localPrefix: "E:\\", remoteHostLabel: "A", remotePrefix: "/mnt/e/" }],
    extraNotes: "保留我",
    notificationDeliveryEnabled: true,
    notificationForceWaitSeconds: 90,
    // 残留的旧补发键（升级后必须被剥离，且不得影响加载/保存）
    childNotifyRecoveryEnabled: false,
    childNotifyRecoveryMergeWindowSeconds: 45,
    childNotifyRecoveryPollSeconds: 12,
  };

  // 加载（schema.parse 是宿主 settings.read 的校验权威）不报错、其余值不丢、补发键被剥离。
  const parsed = crossHostOrchestratorSettingsSchema.parse(legacy);
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.controllerLabel, "主控");
  assert.equal(parsed.localHostPathStyle, "windows");
  assert.equal(parsed.controllerFallbackProjectDir, "E:\\ai-workspace\\杂项");
  assert.equal(parsed.extraNotes, "保留我");
  assert.equal(parsed.notificationDeliveryEnabled, true);
  assert.equal(parsed.notificationForceWaitSeconds, 90);
  assert.equal(parsed.targetHosts[0].label, "A");
  assert.equal(parsed.pathMappings[0].remotePrefix, "/mnt/e/");
  for (const key of RECOVERY_KEYS) {
    assert.ok(!(key in parsed), `loaded values must strip residual ${key}`);
  }

  // 保存（validateCrossHostSettingsDraft 是保存校验权威）不报错、其余值不丢、补发键被剥离。
  const { values, errors } = validateCrossHostSettingsDraft(legacy);
  assert.equal(errors, null, "saving legacy settings with residual recovery keys must not error");
  assert.equal(values.enabled, true);
  assert.equal(values.notificationForceWaitSeconds, 90);
  assert.equal(values.extraNotes, "保留我");
  assert.equal(values.targetHosts[0].serverId, "srv-1");
  assert.equal(values.pathMappings[0].localPrefix, "E:\\");
  for (const key of RECOVERY_KEYS) {
    assert.ok(!(key in values), `saved values must strip residual ${key}`);
  }
});
