import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ORCHESTRATOR_CORE_RULES } from "../shared/prompt.ts";

/**
 * R115 contract regression lock against the installed public @getpaseo/plugin 0.22.4 declarations.
 * These are the facts the design relies on: `agent.turn.before` is an observe-only notification
 * hook (no request/result injection surface), while `agent.open.before` is the only hook that can
 * append system instructions and only at session open. Therefore R115 delivers reminders as a
 * public follow-up message and never returns context from a turn hook.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "node_modules", "@getpaseo", "plugin", "package.json"), "utf8"));
const lifecycleDts = readFileSync(join(root, "node_modules", "@getpaseo", "plugin", "dist", "server", "lifecycle.d.ts"), "utf8");
const lifecycleJs = readFileSync(join(root, "node_modules", "@getpaseo", "plugin", "dist", "server", "lifecycle.js"), "utf8");
const reminderSource = readFileSync(join(root, "server", "host-load-reminder.ts"), "utf8");
const hostLoadSource = readFileSync(join(root, "server", "host-load.ts"), "utf8");
const indexSource = readFileSync(join(root, "index.server.ts"), "utf8");
const manifest = JSON.parse(readFileSync(join(root, "paseo-plugin.json"), "utf8"));

test("R115 contract: installed public plugin SDK is exactly 0.22.4 and manifest requires >=0.22.4", () => {
  assert.equal(pkg.version, "0.22.4");
  assert.equal(manifest.requirements.paseo, ">=0.22.4");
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
  assert.match(lifecycleJs, /"agent\.turn\.before":\s*\{\s*waits:\s*false\s*\}/);
});

test("R115 contract: only agent.open.before can append system instructions, at session open", () => {
  assert.match(lifecycleDts, /export interface PluginSessionOpenRequest \{[\s\S]*?appendSystemPrompt\?: string\[\];/, "open request carries appendSystemPrompt");
  assert.match(lifecycleDts, /"agent\.open\.before": PluginSessionOpenRequest;/);
  assert.match(lifecycleDts, /"agent\.open\.before":\s*Readonly<PluginSessionOpenCapabilities>|"agent\.open\.before":\s*\{[\s\S]*?waits:\s*true;/, "open.before is a waiting gate");
  assert.match(lifecycleDts, /export interface PluginSessionOpenCapabilities \{[\s\S]*?readonly appendSystemPrompt: boolean;/, "open capability reports whether appendSystemPrompt is applied");
});

test("R115 contract: reminder uses only non-replacing queue follow-ups and never returns prompt injection from turn hooks", () => {
  const reminderCode = reminderSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.match(reminderCode, /activeTurnBehavior:\s*"queue"/, "the reminder is queued behind the finished turn, never interrupt/steer");
  const behaviors = [...reminderCode.matchAll(/activeTurnBehavior\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(behaviors)], ["queue"], "never steer (can replace non-steering turns) or interrupt");
  assert.match(reminderSource, /queue\.withdraw/, "a reminder queued while another wake raced in is withdrawn");
  assert.match(reminderSource, /outcomeKind\s*!==\s*"completed"/, "only completed turns can schedule an idle reminder");
  assert.match(reminderSource, /controllerRunningCount/, "requires this controller's own active sub-sessions");
  assert.match(reminderSource, /isLoadReminderEligible/, "R115 follow-up: low-load slack (not only 0-vs-2+) drives the reminder");
  assert.doesNotMatch(reminderSource, /isIdleSkewRemindable/, "the narrow idle-only predicate is gone");
  assert.match(hostLoadSource, /lowLoadTargets/, "aggregation exposes low-load takers");
  assert.match(hostLoadSource, /canAcceptTargets/, "aggregation exposes the union of idle and low-load takers");
  assert.match(hostLoadSource, /hasSlack/, "aggregation exposes whether relative slack exists");
  assert.match(hostLoadSource, /任务空等、主机空转/, "tool summary drives immediate dispatch of waiting work");
  // index.server only registers the open hook itself; turn hooks are registered inside notification-delivery.
  assert.doesNotMatch(indexSource, /addHook\(\s*"agent\.turn\./);
  assert.doesNotMatch(indexSource, /agent\.turn\.before[\s\S]{0,200}appendSystemPrompt/, "no pretend turn-time prompt injection");
  assert.match(hostLoadSource, /agent\.turn\.before|只读|list_host_load/);
});

test("R115 contract: shared prompt budget is untouched (15399 chars / 33812 UTF-8 bytes core rules)", () => {
  assert.equal(ORCHESTRATOR_CORE_RULES.length, 15399);
  assert.equal(Buffer.byteLength(ORCHESTRATOR_CORE_RULES, "utf8"), 33812);
  const promptSource = readFileSync(join(root, "shared", "prompt.ts"), "utf8");
  assert.equal(promptSource.includes("list_host_load"), false, "R115 adds no prompt text; the strict budget stays untouched");
});
