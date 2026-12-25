import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCrossHostPrompt, ORCHESTRATOR_CORE_RULES } from "../shared/prompt.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

/**
 * 派单 207-B（CHO-03/CHO-04）：CHO 与 dsh-orchestrator 共注入时的本机/远程边界，
 * 以及 Paseo 0.22.4 公开 SDK 权限能力的真实口径。
 */
const baseValues = crossHostOrchestratorSettingsSchema.parse({
  enabled: true,
  controllerLabel: "主控",
  controllerNodeHint: "node-controller-01",
  localHostPathStyle: "posix",
  enforceLocalReportPaths: true,
});

function renderedPrompts() {
  return [
    ORCHESTRATOR_CORE_RULES,
    buildCrossHostPrompt(baseValues),
    buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false }),
    buildCrossHostPrompt(baseValues, { includeArchiveRemoteAgentTool: false, includeArchiveRemoteWorkspaceTool: false }),
    buildCrossHostPrompt({ ...baseValues, notificationForceWaitSeconds: 90 }),
  ];
}

function sectionThreeOf(text) {
  return text.split("# 三、")[1].split("# 四、")[0];
}

test("CHO-03 共注入边界：create_agent 派单与无产品自设并发上限规则只适用于远程目标或非 dsh-orchestrator 管理的执行；控制器本机用 DSH 时交回 dsh_dispatch/dsh_followup 及真实程序并发预算", () => {
  for (const text of renderedPrompts()) {
    const sectionThree = sectionThreeOf(text);
    // The old unconditional "所有执行会话均由你...create_agent 创建" is gone.
    assert.ok(!sectionThree.includes("所有执行会话均由你"), "no unconditional create_agent-only rule remains for local DSH targets");
    assert.ok(!text.includes("所有执行会话均由你在目标主机对应 workspace 下通过 `create_agent` 创建"));
    // Intro states the remote/non-dsh scope and hands local DSH to the dsh-orchestrator tools.
    assert.ok(sectionThree.includes("远程目标或非 dsh-orchestrator 管理的执行由你用 `create_agent` 在对应 workspace 创建"), "create_agent creation is scoped to remote targets or execution not managed by dsh-orchestrator");
    assert.ok(sectionThree.includes("控制器本机用 DSH 时交 `dsh_dispatch`/`dsh_followup` 按真实程序并发预算管理"), "local DSH on the controller host is delegated to dsh_dispatch/dsh_followup with their real program concurrency budget");
    // The parallel-without-self-imposed-cap rule is scoped on its own line, exactly once.
    // 派单 231-丙 compacted this same line: "远程/非 dsh-orchestrator：并行不限" carries the unchanged scope.
    const parallelLines = text.split("\n").filter((line) => line.includes("远程/非 dsh-orchestrator：并行不限"));
    assert.equal(parallelLines.length, 1, "the parallel rule appears exactly once in every rendering");
    const rule = parallelLines[0];
    assert.ok(rule.includes("远程/非 dsh-orchestrator：并行不限"), "the no-self-imposed-cap rule explicitly applies only to remote targets or execution not managed by dsh-orchestrator");
    assert.ok(!rule.includes("控制器本机"), "the no-cap rule never claims local DSH on the controller host");
    // 派单 240-C（R93）：新的 requirement/assignees 归属规则仍写在同一条远程/非 dsh-orchestrator 作用域并行条内，不越界到控制器本机 DSH 预算口径。
    assert.ok(rule.includes("派单须在labels写requirement=R编号（多项逗号）"), "the requirement label attribution stays in the scoped dispatch rule");
    assert.ok(rule.includes("复用会话做另一条需求时旧标签不变"), "the reused-session caveat stays in the scoped dispatch rule");
    assert.ok(rule.includes("若需求工具支持assignees，改在需求上登记该会话完整agentId"), "the assignees fallback with the full agentId stays in the scoped dispatch rule");
    // Remote create_agent dispatch guidance remains intact; local DSH is routed by the scoped rule, not deleted.
    assert.ok(sectionThree.includes("`create_agent`"), "remote create_agent dispatch contract is preserved");
    assert.ok(text.includes("仅适用于通过本插件 `create_agent` 派单时"), "explicit thinkingOptionId contract stays scoped to CHO create_agent dispatch");
  }
});

test("CHO-04 0.22.4 口径：公开 SDK 已提供 respondToPermission，但本插件未暴露远程审批工具仍走 CLI 回退；单独中断与模式切换公开句柄仍未覆盖", () => {
  for (const text of renderedPrompts()) {
    const sectionThree = sectionThreeOf(text);
    assert.ok(!text.includes("Paseo 0.22.2 公开 SDK 尚未覆盖"), "stale 0.22.2 permission wording is gone from every current rendering");
    assert.ok(!text.includes("审批或模式切换等 Paseo"), "old blanket SDK-missing approval claim is gone");
    assert.ok(sectionThree.includes("0.22.4 公开 SDK 已提供 `respondToPermission`"), "current SDK contract: 0.22.4 publicly exposes respondToPermission");
    assert.ok(sectionThree.includes("本插件未暴露远程审批工具，仍走 CLI 回退"), "plugin limitation (no remote approval tool yet) is stated separately from SDK capability");
    assert.ok(sectionThree.includes("单独中断与模式切换公开句柄未覆盖"), "only standalone interrupt and mode-switch public handles remain uncovered");
    assert.ok(sectionThree.includes("`paseo stop <agentId>`") && sectionThree.includes("`paseo permit ls`") && sectionThree.includes("`paseo permit allow|deny <agentId> <reqId>`") && sectionThree.includes("`paseo agent mode <agentId> <mode>`"), "CLI fallback commands remain documented");
    assert.ok(sectionThree.includes("`respond_to_permission`") && sectionThree.includes("只作用于主控所在的本机"), "built-in respond_to_permission remains listed as local-only");
  }
});
