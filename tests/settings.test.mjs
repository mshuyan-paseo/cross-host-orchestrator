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
