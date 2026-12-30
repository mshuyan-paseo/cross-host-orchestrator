import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ORCHESTRATOR_CORE_RULES, renderOrchestratorCoreRules, formatForceWaitLabel } from "../shared/prompt.ts";

/**
 * R115 contract regression lock against the installed public @getpaseo/plugin 0.23.1 declarations.
 * These are the facts the design relies on: `agent.turn.before` is an observe-only notification
 * hook (no request/result injection surface), while `agent.open.before` is the only hook that can
 * append system instructions and only at session open. Therefore R115 delivers reminders as a
 * public follow-up message and never returns context from a turn hook.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Resolve the installed public SDK through Node module lookup: release.mjs runs this gate on a
// materialized target tree under the repo .git metadata directory, where a worktree-relative
// root/node_modules path does not exist. Bare package resolution still reaches the repo node_modules.
const require = createRequire(import.meta.url);
const lifecycleJs = require.resolve("@getpaseo/plugin/internal/lifecycle");
const sdkRoot = resolve(dirname(lifecycleJs), "..", "..");
const pkg = JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8"));
const lifecycleDts = readFileSync(join(dirname(lifecycleJs), "lifecycle.d.ts"), "utf8");
const lifecycleJsSource = readFileSync(lifecycleJs, "utf8");
const doorbellSource = readFileSync(join(root, "server", "doorbell-scheduler.ts"), "utf8");
const schedulerLifecycleSource = readFileSync(join(root, "server", "scheduler-lifecycle.ts"), "utf8");
const hostLoadSource = readFileSync(join(root, "server", "host-load.ts"), "utf8");
const indexSource = readFileSync(join(root, "index.server.ts"), "utf8");
const manifest = JSON.parse(readFileSync(join(root, "paseo-plugin.json"), "utf8"));

test("R115 contract: installed public plugin SDK is exactly 0.23.1 and manifest requires >=0.23.0", () => {
  assert.equal(pkg.version, "0.23.1");
  assert.equal(manifest.requirements.paseo, ">=0.23.0");
});

test("R115 contract: agent.turn.before is observe-only (payload agent+turnId, waits:false, void result)", () => {
  assert.match(
    lifecycleDts,
    /"agent\.turn\.before":\s*\{\s*agent:\s*PluginHookAgent;\s*turnId:\s*string \| null;\s*\};/,
    "turn.before payload exposes only the agent and turnId",
  );
  assert.match(
    lifecycleDts,
    /"agent\.turn\.after":\s*\{\s*agent:\s*PluginHookAgent;\s*turnId:\s*string \| null;[\s\S]*?outcome:\s*PluginTurnOutcome;\s*\};/,
  );
  // The turn hooks live in PluginHookEvents, and the result map gives events `void`.
  const eventsStart = lifecycleDts.indexOf("export interface PluginHookEvents");
  const eventsEnd = lifecycleDts.indexOf("export interface PluginHookRequests");
  const eventsBlock = lifecycleDts.slice(eventsStart, eventsEnd);
  assert.match(eventsBlock, /"agent\.turn\.before"/);
  assert.doesNotMatch(eventsBlock, /appendSystemPrompt/, "turn.before offers no prompt injection surface");
  assert.match(
    lifecycleDts,
    /extends\s*\{\s*request:\s*infer Request;\s*\}[\s\S]*?extends\s*\{\s*payload:\s*infer Payload;\s*\}[\s\S]*?\}\[Name\];/,
    "payload-only hooks are not request hooks",
  );
  assert.match(
    lifecycleDts,
    /\[Key in keyof PluginHooks\]: PluginHooks\[Key\] extends \{\s*result: infer Result;\s*\} \? Result \| void : void;/,
    "event hook results are void",
  );
  assert.match(lifecycleDts, /"agent\.turn\.before":\s*\{\s*readonly waits:\s*false;\s*\};/);
  assert.match(lifecycleDts, /"agent\.turn\.after":\s*\{\s*readonly waits:\s*false;\s*\};/);
  assert.match(lifecycleJsSource, /"agent\.turn\.before":\s*\{\s*waits:\s*false\s*\}/);
});

test("R115 contract: only agent.open.before can append system instructions, at session open", () => {
  assert.match(lifecycleDts, /export interface PluginSessionOpenRequest \{[\s\S]*?appendSystemPrompt\?: string\[\];/, "open request carries appendSystemPrompt");
  assert.match(lifecycleDts, /"agent\.open\.before": PluginSessionOpenRequest;/);
  assert.match(lifecycleDts, /"agent\.open\.before":\s*Readonly<PluginSessionOpenCapabilities>|"agent\.open\.before":\s*\{[\s\S]*?waits:\s*true;/, "open.before is a waiting gate");
  assert.match(lifecycleDts, /export interface PluginSessionOpenCapabilities \{[\s\S]*?readonly appendSystemPrompt: boolean;/, "open capability reports whether appendSystemPrompt is applied");
});

test("R151 contract: doorbell wakes only use non-interrupting queued follow-ups with idle>=2s, cooldown, timeout and edge/hardware invariants; turn hooks stay observe-only", () => {
  const doorbellCode = doorbellSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.match(doorbellCode, /activeTurnBehavior:\s*"queue"/, "wakes are queued behind the finished turn, never interrupt/steer");
  assert.doesNotMatch(doorbellCode, /["']interrupt["']|["']steer["']/, "no interrupt/steer behavior literal exists in the scheduler");
  assert.match(doorbellSource, /DOORBELL_IDLE_MIN_MS\s*=\s*2_000/);
  assert.match(doorbellSource, /DOORBELL_COOLDOWN_MS\s*=\s*60_000/);
  assert.match(doorbellSource, /DOORBELL_TIMEOUT_MS\s*=\s*60 \* 60_000/);
  assert.match(doorbellSource, /DOORBELL_HARDWARE_RECOVERY_BEATS\s*=\s*2/);
  assert.match(doorbellSource, /renameSync\(tempPath, stateFilePath\)/, "state persists through atomic tmp+rename");
  assert.doesNotMatch(doorbellSource, /recordIdleSpin|planElasticWake|releaseWakeLease|requirement-wake|queue\.withdraw/, "no old idle-spin/lease/broadcast machinery survives");
  assert.doesNotMatch(hostLoadSource, /createWorkspaceMetadataTelemetryTransport|invokePluginRpc\([^)]*host-telemetry|buildLoadReminderText|isLoadReminderEligible/, "old metadata telemetry and periodic reminder builders are gone");
  // The separate observe-only lifecycle module feeds turn/edge facts; index.server never injects from them.
  assert.match(schedulerLifecycleSource, /agent\.turn\.before/);
  assert.match(schedulerLifecycleSource, /agent\.turn\.after/);
  assert.match(schedulerLifecycleSource, /agent\.close\.after/);
  assert.match(schedulerLifecycleSource, /agent\.archive\.after/);
  assert.doesNotMatch(schedulerLifecycleSource, /appendSystemPrompt|metadata\s*=|setMetadata/);
  assert.match(hostLoadSource, /lowLoadTargets/, "aggregation exposes low-load takers");
  assert.match(hostLoadSource, /canAcceptTargets/, "aggregation exposes the union of idle and low-load takers");
  assert.match(hostLoadSource, /hasSlack/, "aggregation exposes whether relative slack exists");
  // index.server only registers the open hook itself; turn hooks are registered inside notification-delivery.
  assert.doesNotMatch(indexSource, /addHook\(\s*"agent\.turn\./);
  assert.doesNotMatch(indexSource, /agent\.turn\.before[\s\S]{0,200}appendSystemPrompt/, "no pretend turn-time prompt injection");
  assert.match(hostLoadSource, /agent\.turn\.before|只读|list_host_load/);
});

test("R115 M-01/P1 contract: mounted prompt names list_host_load, unmounted never does, strict budget not exceeded", () => {
  // R205 re-pins the strict measured baselines after the approved same-repo small-requirement merge rule
  // and revised release wording were added; rework #1 M-1 clarifies the two attribution paths
  // (17380→17806 chars, 38101→39167 UTF-8 bytes); rework #2 prepends the single-repo boundary and
  // pre-append verification principle (+177 chars / +449 bytes over 15b2e3d7). R247 upgrades
  // exception ② only (+118 chars / +274 UTF-8 bytes over R205) and re-pins the exact measured sizes.
  // R252 (REQ-38) appends the managed-workspace metadata quick channel and program-level reclaim
  // guidance (+395 chars / +829 UTF-8 bytes) and re-pins the exact measured sizes.
  assert.equal(ORCHESTRATOR_CORE_RULES.length, 18496);
  assert.ok(Buffer.byteLength(ORCHESTRATOR_CORE_RULES, "utf8") <= 40719);
  assert.match(ORCHESTRATOR_CORE_RULES, /派单前先调用 `list_host_load` 查看各在线主机实时负载，优先派给推荐\/低负载可承接主机，勿自行轮询 `list_agents`/);
  const unmounted = renderOrchestratorCoreRules(formatForceWaitLabel(120), { includeListHostLoadTool: false });
  assert.equal(unmounted.includes("list_host_load"), false);
  assert.match(unmounted, /派单前比较设置中登记的全部在线目标主机余量，能分担就分担，不默认集中到一台/);
  const promptSource = readFileSync(join(root, "shared", "prompt.ts"), "utf8");
  assert.match(promptSource, /includeListHostLoadTool\?: boolean/, "CrossHostPromptOptions exposes the tool-mounted switch");
});
