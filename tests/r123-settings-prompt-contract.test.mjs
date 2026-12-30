import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  crossHostOrchestratorSettingsSchema,
  DEFAULT_CROSS_HOST_SETTINGS,
  validateCrossHostSettingsDraft,
} from "../shared/settings.ts";
import {
  ORCHESTRATOR_CORE_RULES,
  buildCrossHostPrompt,
  renderOrchestratorCoreRules,
  formatForceWaitLabel,
} from "../shared/prompt.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("R123/R151 settings: hostRole/paused/preferredTargetHost keep safe defaults and legacy settings stay compatible; retired telemetry workspace carrier is gone and stripped", () => {
  assert.equal(DEFAULT_CROSS_HOST_SETTINGS.hostRole, "interactive", "default role is the conservative interactive profile");
  assert.equal(DEFAULT_CROSS_HOST_SETTINGS.paused, false, "R124 one-click DND switch defaults off (single paused field)");
  assert.equal(DEFAULT_CROSS_HOST_SETTINGS.preferredTargetHost, "");
  assert.equal(Object.prototype.hasOwnProperty.call(DEFAULT_CROSS_HOST_SETTINGS, "telemetryWorkspaceDir"), false, "R151 retired the workspace-metadata telemetry carrier setting");
  const parsed = crossHostOrchestratorSettingsSchema.parse({});
  assert.equal(parsed.hostRole, "interactive");
  assert.equal(parsed.paused, false);

  const legacy = {
    enabled: true,
    controllerLabel: "主控",
    controllerNodeHint: "node-01",
    localHostPathStyle: "posix",
    enforceLocalReportPaths: true,
    targetHosts: [{ label: "A", serverId: "srv-1", os: "windows", hostname: "win-host", dshPermissionNote: "danger-full-access" }],
    pathMappings: [{ localPrefix: "/e/", remoteHostLabel: "A", remotePrefix: "E:\\" }],
    extraNotes: "",
    notificationDeliveryEnabled: true,
    notificationForceWaitSeconds: 120,
  };
  const loaded = crossHostOrchestratorSettingsSchema.parse(legacy);
  assert.equal(loaded.enabled, true);
  assert.equal(loaded.targetHosts[0].label, "A");
  assert.equal(loaded.hostRole, "interactive");
  assert.equal(loaded.paused, false);
  assert.equal(loaded.preferredTargetHost, "");
  assert.equal(Object.prototype.hasOwnProperty.call(loaded, "telemetryWorkspaceDir"), false);
  // A saved old document that still carries the retired key loads cleanly (Zod strips it, no zombie option).
  const loadedLegacyTelemetryDoc = crossHostOrchestratorSettingsSchema.parse({ ...legacy, telemetryWorkspaceDir: "E:\\old" });
  assert.equal(loadedLegacyTelemetryDoc.enabled, true);
  assert.equal(Object.prototype.hasOwnProperty.call(loadedLegacyTelemetryDoc, "telemetryWorkspaceDir"), false);
  const { values, errors } = validateCrossHostSettingsDraft(legacy);
  assert.equal(errors, null);
  assert.equal(values.hostRole, "interactive");
  assert.equal(values.paused, false);

  const configured = crossHostOrchestratorSettingsSchema.parse({
    hostRole: "worker",
    paused: true,
    preferredTargetHost: "  srv-home-pc  ",
  });
  assert.equal(configured.hostRole, "worker");
  assert.equal(configured.paused, true);
  assert.equal(configured.preferredTargetHost, "srv-home-pc");
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ hostRole: "gpu" }).success, false);
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ paused: "yes" }).success, false);
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ preferredTargetHost: "x".repeat(121) }).success, false);
  const badDraft = validateCrossHostSettingsDraft({ hostRole: "gpu" });
  assert.ok(badDraft.errors?.general?.length > 0, "invalid role is reported as a draft error");
});

test("R123/R178P3 prompt: list_host_load guidance stays concise within the re-pinned measured budgets and names real hardware headroom, 20s linear virtual ledger, alert-zone dynamic cooling and reasons", () => {
  const mounted = ORCHESTRATOR_CORE_RULES;
  assert.ok(mounted.includes("list_host_load"));
  assert.match(mounted, /真实硬件余量/);
  assert.match(mounted, /20s/);
  assert.doesNotMatch(mounted, /45s/);
  assert.match(mounted, /线性衰减虚拟账本/);
  assert.match(mounted, /警惕区动态冷却/);
  assert.match(mounted, /充裕区0秒冷却直接放行/);
  assert.doesNotMatch(mounted, /节拍锁/);
  assert.match(mounted, /推荐理由|理由/);
  // The R115 actionable guidance is still present verbatim as a prefix of the mounted rule.
  assert.ok(mounted.includes("派单前先调用 `list_host_load` 查看各在线主机实时负载，优先派给推荐/低负载可承接主机，勿自行轮询 `list_agents`"));
  // R151 requirement change: the prompt now carries the one-shot doorbell contract and red line;
  // the measured baseline is updated to the new exact size, not an open-ended relaxation.
  // R200 stage 2 re-pinned: R178P3 ledger wording is unchanged; the delta is only the R200
  // Antigravity high cap + DSH supplier policy rules.
  // R205 re-pinned: the approved same-repo/same-feature small-requirement merge rule + three exceptions
  // and revised release wording add 264 chars / 742 UTF-8 bytes to the mounted prompt.
  // R205 rework #1 M-1 clarifies new-child labels vs existing-session assignees attribution, adding a
  // further 162 chars / 324 UTF-8 bytes over f5b3ceb.
  // R205 rework #2 prepends the single-repo writable-boundary / pre-append verification principle,
  // adding a further 177 chars / 449 UTF-8 bytes over 15b2e3d7.
  // R247 upgrades exception ② only (+118 chars / +274 UTF-8 bytes over R205) and re-pins the exact
  // measured baselines for both the mounted core and the default rendered prompt.
  // R252 (REQ-38) appends the managed-workspace metadata quick channel and program-level reclaim
  // guidance (+395 chars / +829 UTF-8 bytes) and re-pins both exact measured baselines.
  assert.equal(mounted.length, 18496, `core rules chars must equal the R252 measured baseline, got ${mounted.length}`);
  assert.ok(Buffer.byteLength(mounted, "utf8") <= 40719, `core rules bytes must stay <= 40719, got ${Buffer.byteLength(mounted, "utf8")}`);
  const baseValues = crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "主控" });
  const rendered = buildCrossHostPrompt(baseValues);
  assert.equal(rendered.length, 18749, `rendered chars must equal the R252 measured baseline, got ${rendered.length}`);
  assert.ok(Buffer.byteLength(rendered, "utf8") <= 41294, `rendered bytes must stay <= 41294, got ${Buffer.byteLength(rendered, "utf8")}`);

  const unmountedCore = renderOrchestratorCoreRules(formatForceWaitLabel(120), { includeListHostLoadTool: false });
  assert.equal(unmountedCore.includes("list_host_load"), false);
  const unmounted = buildCrossHostPrompt(baseValues, { includeListHostLoadTool: false });
  assert.equal(unmounted.includes("list_host_load"), false);
  assert.equal(unmounted.includes("线性衰减虚拟账本"), false, "the hardware/linear-ledger sentence renders only when the tool is mounted");
  assert.equal(unmounted.includes("警惕区动态冷却"), false);
  assert.ok(unmounted.length <= rendered.length);
});

test("R123/R124 version red lines: package.json, package-lock.json and paseo-plugin.json follow the release version", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(root, "paseo-plugin.json"), "utf8"));
  const version = String(pkg.version);
  assert.match(version, /^\d+\.\d+\.\d+$/, "package.json version is a release semver");
  assert.equal(lock.version, version, "package-lock.json version follows package.json");
  assert.equal(lock.packages[""].version, version, "package-lock root package version follows package.json");
  assert.ok(
    manifest.description.startsWith(`v${version} · `),
    `paseo-plugin.json description must start with v${version} · , got: ${manifest.description.slice(0, 24)}`,
  );
  // r3 S-01: scripts/release.mjs mechanically bumps exactly these three version files and promotes
  // the strict Unreleased heading in the history file; it intentionally never rewrites OVERVIEW.md.
  // Do NOT pin OVERVIEW.md's present-tense prose to package.json.version here, or a mechanical
  // release bump (for example 0.9.1 -> 0.10.0) would fail before the release commit is created.
  // check-docs.mjs remains the authority for present-tense SDK pins and version-history coverage.
});
