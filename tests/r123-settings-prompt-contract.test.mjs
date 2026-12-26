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

test("R123 settings: hostRole/paused/preferredTargetHost/telemetryWorkspaceDir have safe defaults and keep legacy settings compatible", () => {
  assert.equal(DEFAULT_CROSS_HOST_SETTINGS.hostRole, "interactive", "default role is the conservative interactive profile");
  assert.equal(DEFAULT_CROSS_HOST_SETTINGS.paused, false, "R124 one-click DND switch defaults off (single paused field)");
  assert.equal(DEFAULT_CROSS_HOST_SETTINGS.preferredTargetHost, "");
  assert.equal(DEFAULT_CROSS_HOST_SETTINGS.telemetryWorkspaceDir, "");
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
  assert.equal(loaded.telemetryWorkspaceDir, "");
  const { values, errors } = validateCrossHostSettingsDraft(legacy);
  assert.equal(errors, null);
  assert.equal(values.hostRole, "interactive");
  assert.equal(values.paused, false);

  const configured = crossHostOrchestratorSettingsSchema.parse({
    hostRole: "worker",
    paused: true,
    preferredTargetHost: "  srv-home-pc  ",
    telemetryWorkspaceDir: "  E:\\ai-workspace\\杂项  ",
  });
  assert.equal(configured.hostRole, "worker");
  assert.equal(configured.paused, true);
  assert.equal(configured.preferredTargetHost, "srv-home-pc");
  assert.equal(configured.telemetryWorkspaceDir, "E:\\ai-workspace\\杂项");
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ hostRole: "gpu" }).success, false);
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ paused: "yes" }).success, false);
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ preferredTargetHost: "x".repeat(121) }).success, false);
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ telemetryWorkspaceDir: "x".repeat(261) }).success, false);
  const badDraft = validateCrossHostSettingsDraft({ hostRole: "gpu" });
  assert.ok(badDraft.errors?.general?.length > 0, "invalid role is reported as a draft error");
});

test("R123 prompt: list_host_load guidance stays concise within the existing character/byte budgets and names real hardware headroom, 45s pacing lock and reasons", () => {
  const mounted = ORCHESTRATOR_CORE_RULES;
  assert.ok(mounted.includes("list_host_load"));
  assert.match(mounted, /真实硬件余量/);
  assert.match(mounted, /45s/);
  assert.match(mounted, /节拍锁/);
  assert.match(mounted, /推荐理由|理由/);
  // The R115 actionable guidance is still present verbatim as a prefix of the mounted rule.
  assert.ok(mounted.includes("派单前先调用 `list_host_load` 查看各在线主机实时负载，优先派给推荐/低负载可承接主机，勿自行轮询 `list_agents`"));
  // Existing budgets are not relaxed (same limits as R115 r3 / R105).
  assert.ok(mounted.length <= 15399, `core rules chars must stay <= 15399, got ${mounted.length}`);
  assert.ok(Buffer.byteLength(mounted, "utf8") <= 33812, `core rules bytes must stay <= 33812, got ${Buffer.byteLength(mounted, "utf8")}`);
  const baseValues = crossHostOrchestratorSettingsSchema.parse({ enabled: true, controllerLabel: "主控" });
  const rendered = buildCrossHostPrompt(baseValues);
  assert.ok(rendered.length <= 15680, `rendered chars must stay <= 15680, got ${rendered.length}`);
  assert.ok(Buffer.byteLength(rendered, "utf8") <= 34429, `rendered bytes must stay <= 34429, got ${Buffer.byteLength(rendered, "utf8")}`);

  const unmountedCore = renderOrchestratorCoreRules(formatForceWaitLabel(120), { includeListHostLoadTool: false });
  assert.equal(unmountedCore.includes("list_host_load"), false);
  const unmounted = buildCrossHostPrompt(baseValues, { includeListHostLoadTool: false });
  assert.equal(unmounted.includes("list_host_load"), false);
  assert.equal(unmounted.includes("节拍锁"), false, "the new hardware/lock sentence renders only when the tool is mounted");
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
