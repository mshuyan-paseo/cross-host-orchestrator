import assert from "node:assert/strict";
import { test } from "node:test";
import { validateCrossHostSettingsDraft } from "../shared/settings.ts";

test("overlong extraNotes returns a friendly general error instead of throwing", () => {
  const result = validateCrossHostSettingsDraft({ extraNotes: "x".repeat(4001) });
  assert.ok(result.errors);
  assert.ok(result.errors.general?.some((e) => e.field === "extraNotes" && e.message.includes("4000")));
});

test("overlong controllerLabel returns a friendly general error", () => {
  const result = validateCrossHostSettingsDraft({ controllerLabel: "x".repeat(121) });
  assert.ok(result.errors?.general?.some((e) => e.field === "controllerLabel" && e.message.includes("120")));
});

test("overlong controllerFallbackProjectDir returns a friendly general error", () => {
  const result = validateCrossHostSettingsDraft({ controllerFallbackProjectDir: "x".repeat(261) });
  assert.ok(result.errors?.general?.some((e) => e.field === "controllerFallbackProjectDir" && e.message.includes("260")));
});

test("overlong host label maps back to the original row index", () => {
  const result = validateCrossHostSettingsDraft({
    targetHosts: [
      { label: "ok", serverId: "srv-0", os: "linux" },
      { label: "x".repeat(81), serverId: "srv-1", os: "linux" },
    ],
  });
  const err = result.errors?.targetHosts?.find((e) => e.field === "label");
  assert.ok(err);
  assert.equal(err.index, 1);
  assert.ok(err.message.includes("80"));
});

test("a blank row before a bad row keeps the original UI index", () => {
  const result = validateCrossHostSettingsDraft({
    targetHosts: [
      { label: "", serverId: "", os: "linux", hostname: "", dshPermissionNote: "", fallbackProjectDir: "" },
      { label: "", serverId: "srv-1", os: "linux" },
    ],
  });
  const err = result.errors?.targetHosts?.find((e) => e.field === "label");
  assert.ok(err);
  assert.equal(err.index, 1);
});

test("too many target hosts returns a general cap error", () => {
  const rows = Array.from({ length: 21 }, (_, i) => ({ label: `h${i}`, serverId: `srv-${i}`, os: "linux" }));
  const result = validateCrossHostSettingsDraft({ targetHosts: rows });
  assert.ok(result.errors?.general?.some((e) => e.field === "targetHosts" && e.message.includes("20")));
});

test("too many path mappings returns a general cap error", () => {
  const rows = Array.from({ length: 21 }, (_, i) => ({ localPrefix: `/e/${i}/`, remoteHostLabel: `h${i}`, remotePrefix: `E:\\${i}\\` }));
  const result = validateCrossHostSettingsDraft({ pathMappings: rows });
  assert.ok(result.errors?.general?.some((e) => e.field === "pathMappings" && e.message.includes("20")));
});

test("a valid draft still returns parsed values and no errors", () => {
  const result = validateCrossHostSettingsDraft({
    enabled: true,
    controllerLabel: "主控",
    targetHosts: [{ label: "A", serverId: "srv-1", os: "windows" }],
    pathMappings: [{ localPrefix: "/e/", remoteHostLabel: "A", remotePrefix: "E:\\" }],
  });
  assert.equal(result.errors, null);
  assert.equal(result.values.controllerLabel, "主控");
  assert.equal(result.values.targetHosts[0].fallbackProjectDir, "");
});
