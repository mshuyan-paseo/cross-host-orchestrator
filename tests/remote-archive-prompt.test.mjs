import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCrossHostPrompt, ORCHESTRATOR_CORE_RULES } from "../shared/prompt.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

/**
 * Dispatch 106-B: the injected rules prefer the native remote archive tools when they
 * are mounted, degrade smoothly to accurate CLI wording when they are not, never name
 * an unmounted tool, forbid the Start-Process delayed self-archive workaround with its
 * measured root cause, and keep accurate CLI guidance for operations the public
 * Paseo 0.22.1 SDK does not cover (stop / permit / agent mode).
 */

const baseValues = crossHostOrchestratorSettingsSchema.parse({
  enabled: true,
  localHostPathStyle: "posix",
});

function sectionThreeOf(prompt) {
  return prompt.split("# 三、")[1].split("# 四、")[0];
}

function itemFiveOf(prompt) {
  return prompt.split("5. **用完即归档回收")[1].split("# 四、")[0];
}

test("default rules prefer the native remote archive tools in sections three and five", () => {
  const sectionThree = sectionThreeOf(ORCHESTRATOR_CORE_RULES);
  assert.ok(sectionThree.includes("`archive_remote_agent`"), "section three names the agent archive tool");
  assert.ok(sectionThree.includes("`archive_remote_workspace`"), "section three names the workspace archive tool");
  assert.ok(sectionThree.includes("优先"), "native tools are the preferred path");
  const itemFive = itemFiveOf(ORCHESTRATOR_CORE_RULES);
  assert.ok(itemFive.includes("`archive_remote_agent`"));
  assert.ok(itemFive.includes("`archive_remote_workspace`"));
  assert.ok(itemFive.includes("allowRunning"), "the running-session opt-in is documented");
  assert.ok(itemFive.includes("force"), "the workspace force boundary is documented");
});

test("disabling archive_remote_agent removes every mention of it", () => {
  const prompt = buildCrossHostPrompt(baseValues, { includeArchiveRemoteAgentTool: false });
  assert.doesNotMatch(prompt, /archive_remote_agent/);
  assert.match(prompt, /archive_remote_workspace/, "the still-mounted workspace tool stays guided");
});

test("disabling archive_remote_workspace removes every mention of it", () => {
  const prompt = buildCrossHostPrompt(baseValues, { includeArchiveRemoteWorkspaceTool: false });
  assert.doesNotMatch(prompt, /archive_remote_workspace/);
  assert.match(prompt, /archive_remote_agent/, "the still-mounted agent tool stays guided");
});

test("disabling both archive tools degrades to the CLI wording without naming them", () => {
  const prompt = buildCrossHostPrompt(baseValues, { includeArchiveRemoteAgentTool: false, includeArchiveRemoteWorkspaceTool: false });
  assert.doesNotMatch(prompt, /archive_remote_agent/);
  assert.doesNotMatch(prompt, /archive_remote_workspace/);
  assert.match(prompt, /paseo archive <agentId>/);
  assert.match(prompt, /paseo workspace archive <workspaceId>/);
});

test("the list tool flag and the archive flags are independent", () => {
  const prompt = buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false });
  assert.doesNotMatch(prompt, /list_target_projects/);
  assert.match(prompt, /archive_remote_agent/);
  assert.match(prompt, /archive_remote_workspace/);
});

test("every rendering forbids Start-Process delayed self-archiving with the root cause", () => {
  const renderings = [
    ORCHESTRATOR_CORE_RULES,
    buildCrossHostPrompt(baseValues),
    buildCrossHostPrompt(baseValues, { includeArchiveRemoteAgentTool: false, includeArchiveRemoteWorkspaceTool: false }),
    buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false }),
  ];
  for (const text of renderings) {
    assert.ok(text.includes("Start-Process"), "the workaround is named");
    assert.ok(text.includes("connect EPERM"), "root cause A: the sandbox blocks the named pipe");
    assert.ok(text.includes("强杀"), "root cause B: the parent pwsh exit kills the background child");
    assert.ok(text.includes("严禁"), "the workaround is forbidden, not merely discouraged");
  }
});

test("uncovered remote operations keep accurate CLI guidance with the --host boundary", () => {
  const sectionThree = sectionThreeOf(ORCHESTRATOR_CORE_RULES);
  assert.ok(sectionThree.includes("`paseo stop <agentId>`"), "stop-only (no archive) stays documented");
  assert.ok(sectionThree.includes("`paseo permit ls`"));
  assert.ok(sectionThree.includes("`paseo permit allow|deny <agentId> <reqId>`"));
  assert.ok(sectionThree.includes("`paseo agent mode <agentId> <mode>`"));
  assert.ok(sectionThree.includes("--host"), "the external --host path is named");
  assert.ok(sectionThree.includes("前台同步"), "foreground synchronous execution is required");
});

test("archive prompt rules carry no hardcoded instance values", () => {
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /srv_[A-Za-z0-9_]+/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /agt-[A-Za-z0-9]+/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /DESKTOP-/);
});
