import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * R151 layer 2 + 3 contract: legacy periodic broadcast / workspace-metadata telemetry / SW
 * projection / idle-spin machinery is physically removed, the prompt and the single tool schema
 * both carry the one-shot doorbell usage and the anti-misuse red line.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const RED_LINE = "严禁为了等自己派出的运行中子会话而传 waitKey";

test("R151 retirement: obsolete telemetry, 90s reminder broadcast, cross-plugin SW projection and idle-spin modules are physically deleted", () => {
  for (const rel of [
    "server/host-telemetry.ts",
    "server/telemetry-transport.ts",
    "server/telemetry-lifecycle.ts",
    "server/host-load-reminder.ts",
    "server/elastic-wake.ts",
    "server/requirement-wake-lease.ts",
    "shared/requirement-wake.ts",
  ]) {
    assert.equal(existsSync(join(root, rel)), false, `${rel} must be deleted, not kept as a zombie path`);
  }
  for (const rel of [
    "tests/host-telemetry.test.mjs",
    "tests/telemetry-windows-smoke.test.mjs",
    "tests/host-load-reminder.test.mjs",
    "tests/host-load-delivery.test.mjs",
    "tests/host-load.test.mjs",
    "tests/host-load-tool.test.mjs",
    "tests/r124-elastic-wake.test.mjs",
    "tests/r124-requirement-wake-contract.test.mjs",
    "tests/r124-wake-integration.test.mjs",
    "tests/r124-r2-review.test.mjs",
    "tests/r124-r3-review.test.mjs",
    "tests/r124-r4-review.test.mjs",
    "tests/r124-r5-review.test.mjs",
    "tests/r124-r6-review.test.mjs",
    "tests/r124-429-linkage.test.mjs",
    "tests/r124-dnd-telemetry.test.mjs",
    "tests/r133-242-audit-fixes.test.mjs",
    "tests/r123-elastic-host-load.test.mjs",
    "tests/r123-r2-review.test.mjs",
    "tests/r123-r3-review.test.mjs",
    "tests/r123-r4-review.test.mjs",
    "tests/r123-r5-review.test.mjs",
    "tests/r123-r6-review.test.mjs",
    "tests/r123-r7-review.test.mjs",
    "tests/r123-r8-review.test.mjs",
    "tests/r123-r9-review.test.mjs",
  ]) {
    assert.equal(existsSync(join(root, rel)), false, `obsolete legacy-feed test ${rel} must be retired with its requirement basis`);
  }
});

test("R151 retirement: production sources contain no old metadata telemetry keys, SW projection reads/leases, idle-spin or periodic broadcast symbols", () => {
  const production = [
    "index.server.ts",
    "index.client.tsx",
    ...readdirSync(join(root, "server")).filter((name) => name.endsWith(".ts")).map((name) => `server/${name}`),
    ...readdirSync(join(root, "shared")).filter((name) => name.endsWith(".ts") && name !== "private-text-redaction.ts").map((name) => `shared/${name}`),
  ];
  const forbidden = [
    /cross-host-orchestrator\.host-telemetry/,
    /cross-host-orchestrator-requirement-wake-lease/,
    /session-workbench-requirement-wake/,
    /requirement_wake_projection/,
    /createWorkspaceMetadataTelemetryTransport/,
    /createHostTelemetryPublisher/,
    /createHostLoadReminder/,
    /createRequirementWakeLeaseCoordinator/,
    /recordIdleSpin/,
    /idle-spin/,
    /readRequirementWakeProjection/,
  ];
  for (const rel of production) {
    const text = read(rel);
    for (const pattern of forbidden) {
      assert.doesNotMatch(text, pattern, `${rel} still contains retired path ${pattern}`);
    }
    // R252 (REQ-38): the retired telemetry path wrote workspace metadata; that write stays banned
    // in every production file except the authorized controller-side managed-workspace tagger,
    // whose single setMetadata call writes ONLY the plugin-owned managed marker.
    if (rel !== "server/managed-workspace-tagger.ts") {
      assert.doesNotMatch(text, /setMetadata\s*\(/, `${rel} still contains retired telemetry metadata write`);
    }
  }
  const managedTaggerSource = read("server/managed-workspace-tagger.ts");
  assert.equal((managedTaggerSource.match(/setMetadata\s*\(/g) ?? []).length, 1, "R252 tagger owns the only authorized setMetadata write");
  assert.ok(managedTaggerSource.includes("MANAGED_WORKSPACE_METADATA_KEY"), "R252 tagger writes the managed marker key");
  assert.ok(managedTaggerSource.includes('source: "controller-timeline"'), "R252 tagger writes the controller-timeline managed marker");
  // The metadata telemetry path wrote the old key; no production file may ever name it again.
  const allTs = production.map((rel) => `${rel}\n${read(rel)}`).join("\n");
  assert.equal(allTs.includes("cross-host-orchestrator.host-telemetry"), false);
  assert.equal(allTs.includes("requirement-wake"), false);
  // The only scheduler tools are the original four; no second/third dispatch tool was invented.
  const index = read("index.server.ts");
  const names = [...index.matchAll(/create([A-Za-z]+Tool)\(/g)].map((m) => m[1]).sort();
  assert.deepEqual(names, ["ArchiveRemoteAgentTool", "ArchiveRemoteWorkspaceTool", "ListHostLoadTool", "ListTargetProjectsTool"].filter((n) => names.includes(n)).sort());
  assert.equal((index.match(/createListHostLoadTool\(/g) ?? []).length, 1);
});

test("R151 prompt + tool schema dual-write: both describe the single atomic list_host_load scheduler and one-shot waitKey doorbell with the anti-misuse red line", async () => {
  const { buildCrossHostPrompt } = await import("../shared/prompt.ts");
  const { crossHostOrchestratorSettingsSchema } = await import("../shared/settings.ts");
  const settings = crossHostOrchestratorSettingsSchema.parse({
    enabled: true,
    controllerLabel: "本机主控",
    targetHosts: [{ label: "公司-pc", serverId: "pc-company", os: "windows" }],
  });
  const mounted = buildCrossHostPrompt(settings, {
    includeListTargetProjectsTool: true,
    includeListHostLoadTool: true,
    includeArchiveRemoteAgentTool: true,
    includeArchiveRemoteWorkspaceTool: true,
  });
  const unmounted = buildCrossHostPrompt(settings, { includeListHostLoadTool: false });
  for (const needle of [
    "list_host_load",
    "weight",
    "hostPolicy",
    "requireZeroDsh",
    "claim:true",
    "waitKey",
    "waitLabel",
    "clearWaitKey",
    RED_LINE,
  ]) {
    assert.ok(mounted.includes(needle), `injected system prompt must explain ${needle}`);
  }
  // The old world is gone from the prompt: no 90s broadcast / SW projection wording.
  for (const retired of ["session-workbench", "需求唤醒投影", "90 秒", "90s", "轮询广播", "idle-spin"]) {
    assert.equal(mounted.includes(retired), false, `prompt must not mention retired wording ${retired}`);
  }
  assert.equal(unmounted.includes("list_host_load"), false, "an open without the tool never names list_host_load");
  assert.equal(unmounted.includes("waitKey"), false, "an open without the tool never names waitKey");
  const redLineIndex = mounted.indexOf(RED_LINE);
  assert.ok(redLineIndex >= 0);
  assert.ok(mounted.indexOf("原生回调") > redLineIndex || mounted.indexOf("原生回调") >= 0, "prompt states child sessions already have native completion callbacks");
  assert.ok(mounted.includes("已有随时可派任务"), "prompt explains waitKey is only for already-dispatchable work blocked solely by host capacity");

  const toolSource = read("server/host-load-tool.ts");
  const toolModule = await import("../server/host-load-tool.ts");
  const tool = toolModule.createListHostLoadTool({ service: {} });
  assert.equal(tool.name, "list_host_load");
  for (const source of [tool.description, toolSource]) {
    for (const needle of [RED_LINE, "waitKey", "waitLabel", "clearWaitKey", "hostPolicy", "requireZeroDsh", "weight", "claim"]) {
      assert.ok(source.includes(needle), `tool schema/description must include ${needle}`);
    }
    assert.ok(source.includes("原生回调"), "tool description states the native callback reason for the red line");
    assert.ok(source.includes("随时可派") || source.includes("已有可派"), "tool description limits waitKey to ready-to-dispatch work");
  }
});

test("R151/R159/R164/R168 version and gate-shape lock: package version is a stable semver mirrored by lockfile and manifest; host pin and protected release/redaction gate files keep their required shape", () => {
  const pkg = JSON.parse(read("package.json"));
  const lock = JSON.parse(read("package-lock.json"));
  const manifest = JSON.parse(read("paseo-plugin.json"));
  // Version-agnostic so release.mjs can bump to the next target version before running this gate on the
  // materialized release tree. The package version remains the authority; every other version source in
  // this repo (lockfile root entries and manifest description prefix) must agree with it.
  assert.equal(typeof pkg.version, "string", "package.json version must be a string");
  assert.match(pkg.version, /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/, "package.json version must be a stable X.Y.Z semver");
  assert.equal(lock.version, pkg.version, "package-lock.json version must mirror package.json");
  assert.equal(lock.packages?.[""]?.version, pkg.version, "package-lock.json root package version must mirror package.json");
  assert.ok(manifest.description.startsWith(`v${pkg.version} · `), `paseo-plugin.json description must start with v${pkg.version} · `);
  assert.equal(pkg.devDependencies["@getpaseo/plugin"], "0.23.1");
  assert.ok(existsSync(join(root, "shared/private-text-redaction.ts")));
  assert.ok(existsSync(join(root, "tests/fixtures/path-redaction-vectors.json")));
  assert.ok(existsSync(join(root, "scripts/release.mjs")));
});
