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

test("notification delivery defaults on with a 120s force wait", () => {
  const result = validateCrossHostSettingsDraft({});
  assert.equal(result.errors, null);
  assert.equal(result.values.notificationDeliveryEnabled, true);
  assert.equal(result.values.notificationForceWaitSeconds, 120);
});

test("force wait below the minimum returns a friendly range error", () => {
  const result = validateCrossHostSettingsDraft({ notificationForceWaitSeconds: 5 });
  assert.ok(result.errors?.general?.some((e) => e.field === "notificationForceWaitSeconds" && e.message.includes("10")));
});

test("force wait above the maximum returns a friendly range error", () => {
  const result = validateCrossHostSettingsDraft({ notificationForceWaitSeconds: 4000 });
  assert.ok(result.errors?.general?.some((e) => e.field === "notificationForceWaitSeconds" && e.message.includes("3600")));
});

test("a non-integer force wait is rejected", () => {
  const result = validateCrossHostSettingsDraft({ notificationForceWaitSeconds: 120.5 });
  assert.ok(result.errors?.general?.some((e) => e.field === "notificationForceWaitSeconds"));
});

test("a valid custom force wait is accepted", () => {
  const result = validateCrossHostSettingsDraft({ notificationForceWaitSeconds: 60, notificationDeliveryEnabled: false });
  assert.equal(result.errors, null);
  assert.equal(result.values.notificationForceWaitSeconds, 60);
  assert.equal(result.values.notificationDeliveryEnabled, false);
});

// ---- CH-L3: disabling delivery must not be blocked by an invalid wait input ----

test("CH-L3: disabled delivery with an empty (NaN) wait saves safely with the 120s default", () => {
  const result = validateCrossHostSettingsDraft({ notificationDeliveryEnabled: false, notificationForceWaitSeconds: Number.NaN });
  assert.equal(result.errors, null, "turning delivery off must not be blocked by the disabled wait input");
  assert.equal(result.values.notificationDeliveryEnabled, false);
  assert.equal(result.values.notificationForceWaitSeconds, 120);
});

test("CH-L3: disabled delivery with an out-of-range wait saves safely with the default", () => {
  for (const invalid of [5, 4000, 120.5, -1]) {
    const result = validateCrossHostSettingsDraft({ notificationDeliveryEnabled: false, notificationForceWaitSeconds: invalid });
    assert.equal(result.errors, null, `disabled delivery must save with invalid wait ${invalid}`);
    assert.equal(result.values.notificationForceWaitSeconds, 120);
  }
});

test("CH-L3: disabled delivery keeps the last valid persisted wait when the input is invalid", () => {
  const result = validateCrossHostSettingsDraft(
    { notificationDeliveryEnabled: false, notificationForceWaitSeconds: Number.NaN },
    { fallbackForceWaitSeconds: 600 },
  );
  assert.equal(result.errors, null);
  assert.equal(result.values.notificationForceWaitSeconds, 600, "the user's previously saved 600s must not be lost");
});

test("CH-L3: an invalid persisted fallback itself degrades to the 120s default", () => {
  const result = validateCrossHostSettingsDraft(
    { notificationDeliveryEnabled: false, notificationForceWaitSeconds: Number.NaN },
    { fallbackForceWaitSeconds: 99999 },
  );
  assert.equal(result.errors, null);
  assert.equal(result.values.notificationForceWaitSeconds, 120);
});

test("CH-L3: disabled delivery still keeps a valid custom wait", () => {
  const result = validateCrossHostSettingsDraft(
    { notificationDeliveryEnabled: false, notificationForceWaitSeconds: 30 },
    { fallbackForceWaitSeconds: 600 },
  );
  assert.equal(result.errors, null);
  assert.equal(result.values.notificationForceWaitSeconds, 30, "a valid draft value wins over the persisted fallback");
});

test("CH-L3: enabled delivery still strictly validates the wait (contrast)", () => {
  for (const invalid of [Number.NaN, 5, 4000, 120.5]) {
    const result = validateCrossHostSettingsDraft(
      { notificationDeliveryEnabled: true, notificationForceWaitSeconds: invalid },
      { fallbackForceWaitSeconds: 600 },
    );
    assert.ok(result.errors?.general?.some((e) => e.field === "notificationForceWaitSeconds"),
      `enabled delivery must reject invalid wait ${String(invalid)}`);
  }
});

// ---- 89-A R3-G1-02: disabling recovery must not be blocked by invalid window/poll inputs ----
// Same CH-L3 contract as the delivery wait: with the switch OFF, ANY invalid/out-of-range
// value in the disabled inputs is repaired (last valid persisted value wins, else schema
// default) by the single validation authority, never blocking the "off" save.

test("89-A: disabled recovery with out-of-range window/poll saves safely with the schema defaults", () => {
  const result = validateCrossHostSettingsDraft({
    childNotifyRecoveryEnabled: false,
    childNotifyRecoveryMergeWindowSeconds: 999,
    childNotifyRecoveryPollSeconds: 99,
  });
  assert.equal(result.errors, null, "turning recovery off must not be blocked by the disabled inputs");
  assert.equal(result.values.childNotifyRecoveryEnabled, false);
  assert.equal(result.values.childNotifyRecoveryMergeWindowSeconds, 30);
  assert.equal(result.values.childNotifyRecoveryPollSeconds, 10);
});

test("89-A: disabled recovery with blank (NaN) window/poll saves safely with the schema defaults", () => {
  const result = validateCrossHostSettingsDraft({
    childNotifyRecoveryEnabled: false,
    childNotifyRecoveryMergeWindowSeconds: Number.NaN,
    childNotifyRecoveryPollSeconds: Number.NaN,
  });
  assert.equal(result.errors, null);
  assert.equal(result.values.childNotifyRecoveryMergeWindowSeconds, 30);
  assert.equal(result.values.childNotifyRecoveryPollSeconds, 10);
});

test("89-A: disabled recovery keeps the last valid persisted window/poll when the inputs are invalid", () => {
  const result = validateCrossHostSettingsDraft(
    { childNotifyRecoveryEnabled: false, childNotifyRecoveryMergeWindowSeconds: 999, childNotifyRecoveryPollSeconds: 99 },
    { fallbackRecoveryMergeWindowSeconds: 60, fallbackRecoveryPollSeconds: 12 },
  );
  assert.equal(result.errors, null);
  assert.equal(result.values.childNotifyRecoveryMergeWindowSeconds, 60, "the user's previously saved 60s window must not be lost");
  assert.equal(result.values.childNotifyRecoveryPollSeconds, 12, "the user's previously saved 12s poll must not be lost");
});

test("89-A: an invalid persisted recovery fallback itself degrades to the schema default", () => {
  const result = validateCrossHostSettingsDraft(
    { childNotifyRecoveryEnabled: false, childNotifyRecoveryMergeWindowSeconds: 999, childNotifyRecoveryPollSeconds: 99 },
    { fallbackRecoveryMergeWindowSeconds: 99999, fallbackRecoveryPollSeconds: 99999 },
  );
  assert.equal(result.errors, null);
  assert.equal(result.values.childNotifyRecoveryMergeWindowSeconds, 30);
  assert.equal(result.values.childNotifyRecoveryPollSeconds, 10);
});

test("89-A: disabled recovery still keeps a valid custom window/poll", () => {
  const result = validateCrossHostSettingsDraft(
    { childNotifyRecoveryEnabled: false, childNotifyRecoveryMergeWindowSeconds: 45, childNotifyRecoveryPollSeconds: 8 },
    { fallbackRecoveryMergeWindowSeconds: 60, fallbackRecoveryPollSeconds: 12 },
  );
  assert.equal(result.errors, null);
  assert.equal(result.values.childNotifyRecoveryMergeWindowSeconds, 45, "a valid draft value wins over the persisted fallback");
  assert.equal(result.values.childNotifyRecoveryPollSeconds, 8);
});

test("89-A: enabled recovery still strictly validates window/poll (contrast)", () => {
  for (const invalid of [Number.NaN, 999, 0, 601]) {
    const result = validateCrossHostSettingsDraft(
      { childNotifyRecoveryEnabled: true, childNotifyRecoveryMergeWindowSeconds: invalid, childNotifyRecoveryPollSeconds: 10 },
      { fallbackRecoveryMergeWindowSeconds: 60 },
    );
    assert.ok(result.errors?.general?.some((e) => e.field === "childNotifyRecoveryMergeWindowSeconds"),
      `enabled recovery must reject invalid window ${String(invalid)}`);
  }
  for (const invalid of [Number.NaN, 99, 0, 16]) {
    const result = validateCrossHostSettingsDraft(
      { childNotifyRecoveryEnabled: true, childNotifyRecoveryMergeWindowSeconds: 30, childNotifyRecoveryPollSeconds: invalid },
      { fallbackRecoveryPollSeconds: 12 },
    );
    assert.ok(result.errors?.general?.some((e) => e.field === "childNotifyRecoveryPollSeconds"),
      `enabled recovery must reject invalid poll ${String(invalid)}`);
  }
});
