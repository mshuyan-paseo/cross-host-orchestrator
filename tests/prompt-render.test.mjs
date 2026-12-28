import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { buildCrossHostPrompt, renderHostEnvironmentBlock, formatForceWaitLabel, ORCHESTRATOR_CORE_RULES } from "../shared/prompt.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

const baseValues = crossHostOrchestratorSettingsSchema.parse({
  enabled: true,
  controllerLabel: "主控",
  controllerNodeHint: "node-controller-01",
  localHostPathStyle: "posix",
  enforceLocalReportPaths: true,
});

// 派单 154-A：两仓唯一共用分级文字的固定 SHA-256。只对实际渲染出的文字算哈希，不在测试里抄写文案。
const DSH_THINKING_TIERS_SHA256 = "ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e";
const CHO_TIERS_MARKER = "推理分级口径（仅此分级文字与 dsh-orchestrator 调度插件逐字一致）：";
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
function renderedThinkingTiers(text) {
  const start = text.indexOf(CHO_TIERS_MARKER);
  assert.notEqual(start, -1, "rendered prompt must carry the shared tier-wording marker");
  const rest = text.slice(start + CHO_TIERS_MARKER.length);
  const end = rest.indexOf("\n");
  return (end === -1 ? rest : rest.slice(0, end)).trim();
}

test("prompt contains all ten sections and role boundary", () => {
  const prompt = buildCrossHostPrompt(baseValues);
  assert.match(prompt, /# 角色与边界/);
  for (const section of ["# 一、", "# 二、", "# 三、", "# 四、", "# 五、", "# 六、", "# 七、", "# 八、", "# 九、", "# 十、"]) {
    assert.ok(prompt.includes(section), `missing section ${section}`);
  }
});

test("core rules do not contain old hardcoded environment values", () => {
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /srv_[A-Za-z0-9_]+/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /cordis\.patch\.yml/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /DESKTOP-/);
});

test("enforceLocalReportPaths adds local path reporting rule", () => {
  const values = { ...baseValues, enforceLocalReportPaths: true };
  const prompt = buildCrossHostPrompt(values);
  assert.match(prompt, /本机路径汇报规范/);
  assert.match(prompt, /file:\/\/\/e\/ai-workspace/);
});

test("enforceLocalReportPaths=false omits local path reporting rule", () => {
  const values = { ...baseValues, enforceLocalReportPaths: false };
  const prompt = buildCrossHostPrompt(values);
  assert.doesNotMatch(prompt, /本机路径汇报规范/);
});

test("renderHostEnvironmentBlock includes multiple mappings and extra notes", () => {
  const values = crossHostOrchestratorSettingsSchema.parse({
    ...baseValues,
    targetHosts: [
      { label: "win-worker-01", serverId: "srv-1", os: "linux", hostname: "cage-1", dshPermissionNote: "danger-full-access" },
    ],
    pathMappings: [
      { localPrefix: "/e/ai-workspace/", remoteHostLabel: "win-worker-01", remotePrefix: "/mnt/host-e/ai-workspace/" },
    ],
    extraNotes: "测试补充约定。",
  });
  const block = renderHostEnvironmentBlock(values);
  assert.match(block, /已登记目标执行主机/);
  assert.match(block, /srv-1/);
  assert.match(block, /共享目录路径映射/);
  assert.match(block, /\/e\/ai-workspace\//);
  assert.match(block, /测试补充约定/);
});

test("ORCHESTRATOR_CORE_RULES is non-empty", () => {
  assert.ok(ORCHESTRATOR_CORE_RULES.length > 0);
});

test("controllerFallbackProjectDir renders in the environment block", () => {
  const values = crossHostOrchestratorSettingsSchema.parse({
    ...baseValues,
    controllerFallbackProjectDir: "/e/ai-workspace/杂项",
  });
  const block = renderHostEnvironmentBlock(values);
  assert.match(block, /- 本机兜底「杂项」目录：`\/e\/ai-workspace\/杂项`/);
});

test("controllerFallbackProjectDir alone makes the environment block render", () => {
  const values = crossHostOrchestratorSettingsSchema.parse({
    controllerFallbackProjectDir: "/e/ai-workspace/杂项",
  });
  const block = renderHostEnvironmentBlock(values);
  assert.match(block, /# 本机环境与目标主机配置/);
  assert.match(block, /本机兜底「杂项」目录/);
});

test("blank fallback dirs are not rendered", () => {
  const values = crossHostOrchestratorSettingsSchema.parse({
    ...baseValues,
    controllerFallbackProjectDir: "   ",
    targetHosts: [
      { label: "win-worker-01", serverId: "srv-1", os: "windows", fallbackProjectDir: "   " },
    ],
  });
  const block = renderHostEnvironmentBlock(values);
  assert.doesNotMatch(block, /本机兜底「杂项」目录/);
  assert.doesNotMatch(block, /兜底「杂项」目录：/);
});

test("host fallbackProjectDir renders under its host entry", () => {
  const values = crossHostOrchestratorSettingsSchema.parse({
    ...baseValues,
    targetHosts: [
      { label: "win-worker-01", serverId: "srv-1", os: "windows", fallbackProjectDir: "E:\\ai-workspace\\杂项" },
    ],
  });
  const block = renderHostEnvironmentBlock(values);
  assert.match(block, / {2}- 兜底「杂项」目录：`E:\\ai-workspace\\杂项`/);
});

test("section two enforces project-first selection with list_target_projects", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 二、")[1].split("# 三、")[0];
  assert.ok(section.includes("list_target_projects"), "section two must mention list_target_projects");
  assert.ok(section.includes("含空项目"), "section two must cover empty projects");
  assert.ok(section.includes("优先匹配目标主机已有项目"), "section two must prefer existing projects");
  assert.ok(section.includes('create_workspace(isolation: "local", projectId, path)'), "section two must give the local workspace creation contract");
  assert.ok(section.includes("杂项"), "section two must define the misc fallback");
  assert.ok(section.includes("recommendedFallback"), "section two must reference the tool recommendation");
});

test("section two forbids system and temp directories and requires user confirmation", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 二、")[1].split("# 三、")[0];
  assert.ok(section.includes("C:\\Users\\Public"), "section two must name C:\\Users\\Public as forbidden");
  assert.ok(section.includes("%TEMP%"), "section two must name %TEMP% as forbidden");
  assert.ok(section.includes("/tmp"), "section two must name /tmp as forbidden");
  assert.ok(section.includes("严禁"), "section two must carry the hard red line");
  assert.ok(section.includes("向用户确认目录"), "section two must stop and ask the user when nothing matches");
  assert.ok(section.includes("不得猜测或自行发明目录"), "section two must forbid inventing directories");
});

test("core rules still contain no hardcoded environment instance values", () => {
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /srv_[A-Za-z0-9_]+/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /cordis\.patch\.yml/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /DESKTOP-/);
});

test("fallback executor is builtin antigravity, not a legacy forms variant", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  assert.ok(section.includes("内置 `antigravity`"), "fallback must name builtin antigravity");
  assert.ok(section.includes("antigravity/gemini-4-neon"), "R51: create_agent contract must lock standard antigravity/gemini-4-neon");
  assert.ok(section.includes("以目标主机 `paseo provider ls` 实际启用者为准"), "must defer to target host provider ls");
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /antigravity-/);
});

test("antigravity keeps full-access mode in selection and permission sections", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  assert.ok(section.includes('modeId: "full-access"'), "fallback contract must set full-access");
  assert.ok(
    section.includes('Antigravity（内置 `antigravity`）：`modeId: "full-access"`'),
    "permission section must pair builtin antigravity with full-access",
  );
});

test("remote-capable and local-only tool lists match the 0.21.3 hostTools contract", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  const remoteClause = section.split("支持 `serverId`")[0];
  for (const tool of [
    "create_agent",
    "send_agent_prompt",
    "get_agent_status",
    "get_agent_activity",
    "list_agents",
    "list_workspaces",
    "create_workspace",
    "inspect_workspace",
    "update_workspace",
  ]) {
    assert.ok(remoteClause.includes("`" + tool + "`"), "serverId clause must list " + tool);
  }
  const localClause = section.split("支持 `serverId`；")[1].split("只作用于主控所在的本机")[0];
  for (const tool of [
    "cancel_agent",
    "kill_agent",
    "archive_agent",
    "respond_to_permission",
    "list_pending_permissions",
    "update_agent",
    "set_agent_mode",
  ]) {
    assert.ok(localClause.includes("`" + tool + "`"), "local-only clause must list " + tool);
  }
});

test("remote model-switch guidance reflects 0.21.3 CLI agent update/mode options", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 四、")[1].split("# 五、")[0];
  assert.ok(section.includes("`update_agent` 只作用于本机"), "update_agent must be local-only");
  assert.ok(
    section.includes("CLI `paseo agent update` 只能改 `--name`/`--thinking`/`--label`，不能换模型"),
    "CLI agent update options must be accurate for 0.21.3 (no model switch)",
  );
  assert.ok(
    section.includes("运行模式可用 CLI `paseo agent mode <agentId> <mode>` 切换"),
    "remote mode switch must name paseo agent mode instead of claiming the CLI cannot change mode",
  );
  assert.ok(!section.includes("不能换模型或模式"), "the outdated no-mode-switch claim must be gone");
});

test("remote session management names paseo agent mode for remote mode switches", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  const cliClause = section.split("只作用于主控所在的本机")[1];
  assert.ok(cliClause.includes("`paseo agent mode <agentId> <mode>`"), "remote CLI list must include agent mode");
  assert.ok(cliClause.includes("`--list`"), "agent mode --list lookup must be mentioned");
});

test("section three names list_profiles as a local-only selection aid", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  assert.ok(section.includes("`list_profiles`"), "local profile lookup must be named");
  assert.ok(section.includes("本机另可调用"), "list_profiles must be scoped to the local host");
});

test("section three item 3 states the send_agent_prompt activeTurnBehavior default semantics", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  assert.ok(section.includes("`activeTurnBehavior`"), "the parameter must be named");
  assert.ok(section.includes("默认即 `steer`"), "agent-to-agent default must be steer (R105 equal-meaning wording: 默认即)");
  assert.ok(section.includes("默认不会直接中断"), "steer must not be described as an interrupt");
  assert.ok(section.includes("服务端自动降级为 `queue`"), "non-steering executors downgrade to queue server-side");
  assert.ok(section.includes("显式传 `interrupt`"), "interrupt is opt-in for forced abort");
  assert.ok(section.includes("显式传 `queue`"), "queue is opt-in for wait-until-turn-end");
});

test("section three item 4 keeps the modeless create_agent contract and explicit max permission", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  assert.ok(section.includes("省略 `modeId` 的契约不变"), "modeless targets keep the omit-modeId contract");
  assert.ok(section.includes("无人值守开关仍须显式开启"), "explicit unattended settings stay required");
});

test("section four covers a create_agent call that times out or fails", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 四、")[1].split("# 五、")[0];
  assert.ok(section.includes("逐个单路调用 `create_agent`"), "independent sessions on one host are created one at a time");
  assert.ok(section.includes("严禁直接盲目重试"), "a timed-out create_agent must not be retried blindly");
  assert.ok(section.includes("`list_hosts`"), "the link is checked through list_hosts first");
  assert.ok(section.includes("`list_agents(serverId, workspaceId)`"), "the remote workspace is checked for a session that was created anyway");
  assert.ok(section.includes("调用方超时不等于未创建"), "a caller timeout is not proof that nothing was created");
  assert.ok(section.includes("**连续创建失败 2 次**"), "two failures in a row with the same config stop the controller");
  assert.ok(section.includes("不无限盲试"), "the controller must report instead of retrying forever");
  // The earlier items keep their numbering: section eight refers to "第四节第 3 条".
  assert.ok(section.includes("3. **返工止损与升级**"), "the rework stop rule stays item 3");
});

test("archive_workspace is local-only and remote workspace archive goes through the paseo CLI", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  const remoteClause = section.split("支持 `serverId`")[0];
  const localClause = section.split("支持 `serverId`；")[1].split("只作用于主控所在的本机")[0];
  assert.ok(localClause.includes("`archive_workspace`"), "local-only clause must list archive_workspace");
  assert.ok(!remoteClause.includes("`archive_workspace`"), "archive_workspace must not be advertised as remote-capable");
  const cliClause = section.split("只作用于主控所在的本机")[1];
  assert.ok(cliClause.includes("`paseo archive <agentId>`"), "remote disposal must keep paseo archive for agents");
  assert.ok(cliClause.includes("`paseo workspace archive <workspaceId>`"), "remote disposal must add paseo workspace archive for workspaces");
});

test("section three item 5 recycles self-created workspaces but never reused ones", () => {
  const item = ORCHESTRATOR_CORE_RULES.split("5. **用完即归档回收")[1].split("# 四、")[0];
  assert.ok(item.includes("本任务派出的会话，以及**本任务通过 `create_workspace` 新建的专属工作区"), "when-to-archive must cover self-created workspaces");
  assert.ok(item.includes("含原本空项目下新建的工作区"), "when-to-archive must cover workspaces created under empty projects");
  assert.ok(item.includes("被替换的会话"), "replaced-session clause must be preserved");
  assert.ok(item.includes("确认新会话已读到交接说明并开始续做后，立即归档旧会话"), "replaced-session clause must keep its original contract");
  assert.ok(item.includes("同时保留原会话及对应的新建工作区"), "pause clause must keep both session and its new workspace");
  assert.ok(item.includes("「**本任务新建**」还是「**复用已有**」"), "registry must label workspaces as self-created or reused");
  assert.ok(item.includes("**复用已有**的工作区（如原有业务工作区或已有常驻「杂项」工作区）**严禁归档**"), "reused workspaces must never be archived");
  assert.ok(item.includes("**本任务新建**的专属工作区（含空项目下新建的工作区）"), "self-created workspaces under empty projects must be recycled too");
  assert.ok(item.includes("在本任务派出的会话全部归档完毕后，由主控主动软归档"), "workspace archive must wait until its sessions are archived");
  assert.ok(item.includes("`list_agents(workspaceId, serverId)`"), "workspace archive must require a live list_agents check");
  assert.ok(item.includes("活跃会话数为 `0`"), "workspace archive must require zero active sessions");
  assert.ok(item.includes("对 `local` 隔离工作区，归档只移出活跃列表、不删本地磁盘目录"), "local isolation must not delete the on-disk directory");
  assert.ok(item.includes("对 `worktree` 隔离工作区，默认**不加 `--force`**"), "worktree isolation must not force by default");
  assert.ok(item.includes("不得强删"), "rejected worktree archive must keep the scene instead of forcing");
  assert.ok(item.includes("工作区本机用 `archive_workspace`、远程在目标主机执行 `paseo workspace archive <workspaceId>`（默认不加 `--force`）"), "how-to-archive must name both local tool and remote CLI for workspaces");
  assert.ok(item.includes("不用硬删除 `kill_agent` / `paseo agent delete`"), "hard deletion must stay forbidden");
  assert.ok(item.includes("新建工作区归档后用 `list_workspaces`（远程传 `serverId`）回读"), "workspace archive must be confirmed via list_workspaces readback");
  assert.ok(!item.includes("只归档会话本身，不用 `archive_workspace`"), "the old session-only rule must be removed");
});

test("sections five, six and nine sync workspace recycling and workspace source labeling", () => {
  const sectionFive = ORCHESTRATOR_CORE_RULES.split("# 五、")[1].split("# 六、")[0];
  assert.ok(sectionFive.includes("归档自己派出的子 agent 与本层新建且已清空的专属工作区"), "section five must extend who-spawns-who-recycles to workspaces");
  assert.ok(sectionFive.includes("已回收与待回收的子会话及新建工作区"), "section five delivery report must list recycled workspaces");
  const sectionSix = ORCHESTRATOR_CORE_RULES.split("# 六、")[1].split("# 七、")[0];
  assert.ok(sectionSix.includes("`workspaceId` 及来源标注（`本任务新建` / `复用已有`）"), "session registry must record workspaceId and its source label");
  const sectionNine = ORCHESTRATOR_CORE_RULES.split("# 九、")[1].split("# 十、")[0];
  assert.ok(sectionNine.includes("归档本任务派出的全部执行会话与本任务新建且已清空的专属工作区"), "section nine wrap-up must recycle self-created workspaces");
});

test("workspace recycling rules keep core rules free of hardcoded instance values", () => {
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /srv_[A-Za-z0-9_]+/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /cordis\.patch\.yml/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /DESKTOP-/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /agt-[A-Za-z0-9]+/);
});

function sectionNine() {
  return ORCHESTRATOR_CORE_RULES.split("# 九、")[1].split("# 十、")[0];
}

test("section nine item 1 forbids in-turn waiting and names the queueing reason", () => {
  const section = sectionNine();
  assert.ok(section.includes("\n1. "), "section nine must still start at item 1");
  const item1 = section.split("\n1. ")[1].split("\n2. ")[0];
  assert.ok(item1.includes("依赖默认完成通知/订阅机制"), "item 1 relies on the default completion notification/subscription mechanism");
  assert.ok(item1.includes("不要显式关闭完成通知，也不要把需要回调的子会话设为后台静默"), "item 1 forbids silencing completion callbacks without naming a tool parameter");
  assert.ok(item1.includes("派完立即结束本轮"), "item 1 ends the turn right after dispatch");
  assert.ok(item1.includes("原生进入 `waiting` 状态"), "item 1 names the native 0.21.x waiting state");
  assert.ok(item1.includes("自动抑制误报的完成推送"), "item 1 names the native false-finish suppression");
  assert.ok(item1.includes("不会唤醒仍在运行的回合"), "item 1 explains notifications only queue mid-turn");
  assert.ok(item1.includes("**禁止在本轮内等待子会话**"), "item 1 forbids waiting in-turn");
  assert.ok(item1.includes("定时/Schedule/计时器工具"), "item 1 names executor timer tools");
  assert.ok(item1.includes("sleep 或循环轮询"), "item 1 names sleep/polling");
  assert.ok(item1.includes("`get_agent_status` / `get_agent_activity`"), "item 1 names repeated status polling");
  assert.ok(item1.includes("`create_heartbeat` / `create_schedule`"), "item 1 allows only heartbeat/schedule fallback");
  assert.ok(item1.includes("若因跨主机或网络异常长时间未收到完成唤醒"), "item 1 keeps a version-neutral fallback for a lost completion wake-up");
  assert.ok(!item1.includes("不在本轮内阻塞等待或轮询"), "the old vague wording is replaced");
});

// CH-R3-1: PR #13335 removes the `notifyOnFinish` parameter from create_agent /
// send_agent_prompt in favour of a persistent subscription (`subscribe: !detached`).
// The removal landed on main and ships in a release AFTER 0.21.5 — NOT in 0.21.4 / 0.21.5
// (verified 2026-12-16: the 0.21.5 host create-agent contract still carries notifyOnFinish).
// The host create-agent schema is `.strict()`, so a prompt that names the parameter makes
// the model pass it and the create call fails once the removal ships. Agent callers already
// default to notified on every supported host (>=0.21.4).
test("CH-R3-1: the rendered prompt never names the notifyOnFinish parameter (forward compatibility with the post-0.21.4 removal)", () => {
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /notifyOnFinish/, "core rules must not instruct the model to pass notifyOnFinish");
  assert.doesNotMatch(buildCrossHostPrompt(baseValues), /notifyOnFinish/, "the injected prompt must not name notifyOnFinish either");
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /保持\s*`?notifyOnFinish`?\s*开启/, "the old keep-notifyOnFinish-on wording is gone");
  // The other nine sections keep their headings and the section count stays at ten.
  const headings = ORCHESTRATOR_CORE_RULES.match(/^# [一二三四五六七八九十]+、/gm) ?? [];
  assert.equal(headings.length, 10, "ten sections remain");
  for (const heading of ["# 一、", "# 二、", "# 三、", "# 四、", "# 五、", "# 六、", "# 七、", "# 八、", "# 九、", "# 十、"]) {
    assert.ok(headings.some((h) => h.startsWith(heading)), `section ${heading} heading is preserved`);
  }
});

test("section nine item 2 covers recovery after result-delivery interrupts", () => {
  const section = sectionNine();
  const item2 = section.split("\n2. ")[1].split("\n3. ")[0];
  assert.ok(item2.includes("**被结果投递打断后的恢复**"), "item 2 is the interrupt-recovery rule");
  assert.ok(item2.includes("agent 间投递默认 `steer`"), "item 2 names the agent-to-agent steer default");
  assert.ok(item2.includes("支持插入的执行器由 Paseo 直接并入当前回合"), "item 2 credits Paseo with auto-steer");
  assert.ok(item2.includes("由服务端自动降级为排队"), "item 2 names the server-side queue downgrade for non-steering executors");
  assert.ok(item2.includes("由插件在工具调用间隙打断当前回合"), "item 2 describes plugin gap interrupts");
  assert.ok(item2.includes("排队满 2 分钟则立即打断"), "item 2 describes the force deadline");
  assert.ok(item2.includes("排在它之前的消息（包括用户排队的消息）按原顺序一并送达"), "item 2 states the send-now sweep semantics");
  assert.ok(item2.includes("`create_agent` / `send_agent_prompt`"), "item 2 names the calls to re-verify");
  assert.ok(item2.includes("`list_agents`、`get_agent_status`"), "item 2 names the readback tools");
  assert.ok(item2.includes("调用方中断不等于未执行"), "item 2 warns an interrupt is not proof of non-execution");
  assert.ok(item2.includes("不得盲目重做"), "item 2 forbids blind redo");
  assert.ok(item2.includes("不得遗忘用户交代的任务"), "item 2 keeps the original task in scope");
});

test("134-D: section nine tells the controller to resume a closed child via send_agent_prompt", () => {
  const section = sectionNine();
  const item3 = section.split("\n3. ")[1].split("\n4. ")[0];
  assert.ok(item3.includes("已关闭（closed）子会话"), "item 3 names the closed-child completion notice");
  assert.ok(item3.includes("`send_agent_prompt` 续派恢复"), "item 3 instructs direct send_agent_prompt resume");
  assert.ok(ORCHESTRATOR_CORE_RULES.includes("已关闭（closed）子会话"), "the default rendering carries the closed-resume guidance");
});

test("section nine renumbers the old items 2 and 3 to 3 and 4 and appends the R151 doorbell item 5 only when list_host_load is mounted", () => {
  const section = sectionNine();
  const item3 = section.split("\n3. ")[1].split("\n4. ")[0];
  const item4 = section.split("\n4. ")[1].split("\n5. ")[0];
  const item5 = section.split("\n5. ")[1];
  assert.ok(item3.includes("唤醒后先用 `get_agent_status` 与 `get_agent_activity`"), "old item 2 becomes item 3");
  assert.ok(item3.includes("needs permission"), "item 3 keeps the permission branch");
  assert.ok(item4.includes("只处理自己派出的会话"), "old item 3 becomes item 4");
  assert.ok(item5.includes("一次性空位门铃"), "R151 item 5 documents the one-shot capacity doorbell");
  assert.ok(item5.includes("严禁为了等自己派出的运行中子会话而传 waitKey"), "R151 item 5 carries the anti-misuse red line");
  assert.ok(item5.includes("activeTurnBehavior:\"queue\""), "R151 item 5 states queued non-interrupting delivery");
  const unmountedSection = buildCrossHostPrompt(baseValues, { includeListHostLoadTool: false }).split("# 九、")[1].split("# 十、")[0];
  assert.ok(!unmountedSection.includes("\n5. "), "without list_host_load section nine keeps its original four items");
});

// ---- CH-L1: the injected prompt renders the configured force wait dynamically ----

function item2Of(prompt) {
  const section = prompt.split("# 九、")[1].split("# 十、")[0];
  return section.split("\n2. ")[1].split("\n3. ")[0];
}

test("CH-L1: buildCrossHostPrompt renders 30 seconds for a 30s force wait", () => {
  const values = { ...baseValues, notificationForceWaitSeconds: 30 };
  const item2 = item2Of(buildCrossHostPrompt(values));
  assert.ok(item2.includes("排队满 30 秒则立即打断"), "item 2 must state the configured 30s deadline");
  assert.ok(!item2.includes("排队满 2 分钟"), "the hardcoded 2-minute wording must be gone");
});

test("CH-L1: buildCrossHostPrompt renders 2 minutes for the default 120s force wait", () => {
  const values = { ...baseValues, notificationForceWaitSeconds: 120 };
  const item2 = item2Of(buildCrossHostPrompt(values));
  assert.ok(item2.includes("排队满 2 分钟则立即打断"), "120s must render as whole minutes");
});

test("CH-L1: buildCrossHostPrompt renders 10 minutes for a 600s force wait", () => {
  const values = { ...baseValues, notificationForceWaitSeconds: 600 };
  const item2 = item2Of(buildCrossHostPrompt(values));
  assert.ok(item2.includes("排队满 10 分钟则立即打断"), "600s must render as 10 minutes");
  assert.ok(!item2.includes("600 秒"), "whole minutes must not render as seconds");
});

test("CH-L1: non-whole-minute waits render as seconds (90s)", () => {
  const values = { ...baseValues, notificationForceWaitSeconds: 90 };
  const item2 = item2Of(buildCrossHostPrompt(values));
  assert.ok(item2.includes("排队满 90 秒则立即打断"), "90s is not a whole minute and must render as seconds");
});

test("CH-L1: an invalid force wait falls back to the 120s default wording", () => {
  for (const invalid of [Number.NaN, undefined, null, 0, -5]) {
    const values = { ...baseValues, notificationForceWaitSeconds: invalid };
    const item2 = item2Of(buildCrossHostPrompt(values));
    assert.ok(item2.includes("排队满 2 分钟则立即打断"), `invalid value ${String(invalid)} must fall back to 2 分钟`);
  }
});

test("CH-L1: formatForceWaitLabel renders whole minutes, seconds and the invalid fallback", () => {
  assert.equal(formatForceWaitLabel(30), "30 秒");
  assert.equal(formatForceWaitLabel(60), "1 分钟");
  assert.equal(formatForceWaitLabel(90), "90 秒");
  assert.equal(formatForceWaitLabel(120), "2 分钟");
  assert.equal(formatForceWaitLabel(600), "10 分钟");
  assert.equal(formatForceWaitLabel(3600), "60 分钟");
  for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5, undefined, null]) {
    assert.equal(formatForceWaitLabel(invalid), "2 分钟", `invalid ${String(invalid)} falls back to the 120s default`);
  }
});

test("CH-L1: the settings preview path (buildCrossHostPrompt) and the injected prompt share the rendering", () => {
  // The client preview calls buildCrossHostPrompt(draft); the server injects buildCrossHostPrompt(values).
  // Both must produce the identical item 2 for the same configured wait.
  const values = { ...baseValues, notificationForceWaitSeconds: 600 };
  const injected = item2Of(buildCrossHostPrompt(values));
  const preview = item2Of(buildCrossHostPrompt({ ...values }));
  assert.equal(injected, preview);
});

test("W5: a prompt without list_target_projects keeps the project-first contract and never points at the tool", () => {
  const values = crossHostOrchestratorSettingsSchema.parse({
    ...baseValues,
    targetHosts: [{ label: "win-worker-01", serverId: "srv-1", os: "windows", fallbackProjectDir: "E:\\ai-workspace\\杂项" }],
    pathMappings: [{ localPrefix: "/e/ai-workspace", remoteHostLabel: "win-worker-01", remotePrefix: "E:\\ai-workspace" }],
  });
  const prompt = buildCrossHostPrompt(values, { includeListTargetProjectsTool: false });
  // The disabled tool is not named and its recommendation field is not promised.
  assert.doesNotMatch(prompt, /list_target_projects/);
  assert.doesNotMatch(prompt, /recommendedFallback/);
  // Section two still enforces project-first selection, the misc fallback and the hard red line.
  const section = prompt.split("# 二、")[1].split("# 三、")[0];
  assert.ok(section.includes("含空项目"), "empty projects still covered");
  assert.ok(section.includes("优先匹配目标主机已有项目"), "project-first still stated");
  assert.ok(section.includes('create_workspace(isolation: "local", projectId, path)'), "workspace contract kept");
  assert.ok(section.includes("杂项"), "misc fallback kept");
  assert.ok(section.includes("向用户确认"), "uncertain paths still stop for the user");
  assert.ok(section.includes("严禁"), "hard red line kept");
  // The whole orchestrator body and the environment mapping stay intact.
  for (const heading of ["# 一、", "# 二、", "# 三、", "# 四、", "# 五、", "# 六、", "# 七、", "# 八、", "# 九、", "# 十、"]) {
    assert.ok(prompt.includes(heading), `missing section ${heading}`);
  }
  assert.match(prompt, /共享目录路径映射/);
  assert.match(prompt, /\/e\/ai-workspace/);
  assert.match(prompt, /E:\\ai-workspace\\杂项/);
  // Notification-delivery rules are part of the body, not of the tool guidance.
  assert.match(prompt, /排队满 2 分钟则立即打断/);
});

test("W5: the default prompt still guides the list_target_projects call", () => {
  const prompt = buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: true });
  const section = prompt.split("# 二、")[1].split("# 三、")[0];
  assert.ok(section.includes("`list_target_projects`"), "the tool is named only when attached");
  assert.ok(section.includes("recommendedFallback"), "its recommendation is used when attached");
  assert.equal(buildCrossHostPrompt(baseValues), prompt, "the default rendering keeps the tool guidance");
});

test("section eight closes accepted requirements immediately via the requirement checklist tools", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 八、")[1].split("# 九、")[0];
  assert.ok(section.includes("3. 若当前会话启用了需求清单工具"), "section eight must add item 3 for the requirement checklist");
  assert.ok(section.includes("`requirement_upsert`"), "section eight must name requirement_upsert");
  assert.ok(section.includes("`requirement_list`"), "section eight must name requirement_list");
  assert.ok(section.includes("`done`"), "accepted requirements must be marked done");
  assert.ok(section.includes("当轮向用户汇报前立即"), "closing must happen in the same turn before reporting to the user");
  assert.ok(section.includes("不要攒到全部任务结束再统一关闭"), "batch closing after all tasks is forbidden");
  assert.ok(section.includes("含用户自行完成经主控实测确认的单项"), "user-completed items verified by the controller are covered");
  assert.ok(section.includes("`changeNote`"), "a concise changeNote must be filled in");
});

test("section eight item 3 echoes the waiting rule for staged deliveries pausing on user confirmation", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 八、")[1].split("# 九、")[0];
  assert.ok(section.includes("若阶段性交付后停下来等用户确认、拍板或外部条件恢复"), "the waiting trigger must name staged delivery pauses");
  assert.ok(section.includes("当轮汇报前须改标 `waiting`"), "the pause must be marked waiting before the same-turn report");
  assert.ok(section.includes("在 `changeNote` 写清待确认事项"), "the pending confirmation must be written into changeNote");
  assert.ok(section.includes("不要一直挂着 `in_progress`"), "leaving the item in_progress while paused is forbidden");
  // The injected prompt and the settings preview share the same rendering path.
  const injected = buildCrossHostPrompt(baseValues);
  assert.ok(injected.includes("当轮汇报前须改标 `waiting`"), "the injected prompt must carry the waiting rule");
  assert.ok(injected.includes("不要一直挂着 `in_progress`"), "the injected prompt must forbid lingering in_progress");
});

// --- 派单 240-C / R93：独立小需求解耦发版与唤醒后的固定处理顺序 ---------------------------------

function renderedPromptVariants() {
  return [
    ORCHESTRATOR_CORE_RULES,
    buildCrossHostPrompt(baseValues),
    buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false }),
    buildCrossHostPrompt(baseValues, { includeArchiveRemoteAgentTool: false, includeArchiveRemoteWorkspaceTool: false }),
    buildCrossHostPrompt({ ...baseValues, notificationForceWaitSeconds: 90 }),
  ];
}

test("派单240-C/R93/R205 验收：无关联独立小需求或同批合并的同仓小需求过审后立即发版并逐条关闭，不等其他无关需求或大需求；仍保留当轮标 done 与等待时改标 waiting 的规则", () => {
  const smallRelease = "无关联的独立小需求或同批合并的同仓小需求过审后立即发版并逐条关闭，不等其他无关需求或大需求";
  for (const text of renderedPromptVariants()) {
    const section = text.split("# 八、")[1].split("# 九、")[0];
    const item3 = section.split("\n3. ")[1];
    assert.ok(item3.includes(smallRelease), "section eight item 3 must require unrelated standalone small requirements OR same-batch same-repo small requirements to be released and closed one by one right after passing review");
    assert.ok(!item3.includes("独立小需求过审后立即单独发版，不等其他需求"), "section eight item 3 must not keep the retired unconditional separate-release wording");
    assert.ok(item3.includes("须在当轮向用户汇报前立即标 `done` 并填 `changeNote`"), "accepted requirements are still closed in the same turn before reporting");
    assert.ok(item3.includes("不要攒到全部任务结束再统一关闭"), "closing several requirements together at the end stays forbidden");
    assert.ok(item3.includes("当轮汇报前须改标 `waiting`") && item3.includes("不要一直挂着 `in_progress`"), "the waiting rule for paused staged deliveries stays intact");
    // 位置：紧接验收关闭句之后、等待规则之前，归属验收环节而不是等待环节。
    const closePos = item3.indexOf("不要攒到全部任务结束再统一关闭");
    const releasePos = item3.indexOf(smallRelease);
    const waitPos = item3.indexOf("若阶段性交付后停下来等用户确认、拍板或外部条件恢复");
    assert.ok(closePos > 0 && closePos < releasePos && releasePos < waitPos, "immediate release and per-item closure must follow acceptance closure and precede the waiting paragraph");
  }
  const injected = buildCrossHostPrompt(baseValues);
  assert.ok(injected.includes(smallRelease), "the injected controller prompt must carry the revised immediate release-and-close rule");
});

test("派单240-C/R93 唤醒：收到子会话结果后按固定顺序先看哪条需求能立即发版实测关闭并汇报，再补派空出来的主机，最后才继续大需求；打断恢复同样按第3条处理", () => {
  const order = ["先看哪条需求能立即发版、实测、关闭并汇报", "再补派空出来的主机", "最后才继续大需求"];
  for (const text of renderedPromptVariants()) {
    const sectionNine = text.split("# 九、")[1].split("# 十、")[0];
    const item3 = sectionNine.split("\n3. ")[1].split("\n4. ")[0];
    assert.ok(item3.includes("收到子会话结果后按固定顺序处理："), "item 3 must open the fixed processing order right after a child result arrives");
    let previous = -1;
    for (const step of order) {
      const index = item3.indexOf(step);
      assert.notEqual(index, -1, `wake handling is missing an ordered step: ${step}`);
      assert.ok(index > previous, `wake handling steps are out of order at: ${step}`);
      previous = index;
    }
    assert.ok(item3.indexOf("收到子会话结果后按固定顺序处理：") < item3.indexOf(order[0]), "the fixed order is announced before its first step");
    assert.ok(item3.indexOf(order[2]) < item3.indexOf("归档本任务派出的全部执行会话"), "the fixed priority order comes before wrap-up/archiving");
    assert.ok(item3.includes("收到已关闭（closed）子会话完成通知后可直接 `send_agent_prompt` 续派恢复"), "the closed-child resume rule stays intact");
    // 第 2 条（被结果投递打断后的恢复）必须服从同一顺序，先按第 3 条优先处理，再回到被打断的任务。
    const item2 = sectionNine.split("\n2. ")[1].split("\n3. ")[0];
    const referPos = item2.indexOf("按第3条处理");
    const resumePos = item2.indexOf("再回到被打断的任务从现场继续");
    assert.ok(referPos > 0 && referPos < resumePos, "interrupt recovery must defer to item 3 before resuming the interrupted task");
    assert.ok(item2.includes("不得遗忘用户交代的任务"), "interrupt recovery still keeps the user's original task in scope");
  }
  const injected = buildCrossHostPrompt(baseValues);
  assert.ok(injected.includes("再补派空出来的主机"), "the injected prompt carries the refill step");
});

// --- R51 / dispatch 141: DSH is fixed to DeepSeek, AI only picks reasoning level ------

test("R51: actual rendered tier wording matches the fixed cross-repo SHA-256", () => {
  const rendered = [
    ORCHESTRATOR_CORE_RULES,
    buildCrossHostPrompt(baseValues),
    buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false }),
  ];
  for (const text of rendered) {
    assert.equal(sha256(renderedThinkingTiers(text)), DSH_THINKING_TIERS_SHA256, "actual rendered tier wording must match the shared cross-repo hash");
  }
  const sectionThree = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  assert.equal(sha256(renderedThinkingTiers(sectionThree)), DSH_THINKING_TIERS_SHA256, "section three grading口径 must stay in sync with dsh");
});

test("R51: explicit thinkingOptionId rule is scoped to create_agent dispatch and never claims omission yields high", () => {
  const rendered = [
    ORCHESTRATOR_CORE_RULES,
    buildCrossHostPrompt(baseValues),
    buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false }),
  ];
  for (const text of rendered) {
    assert.ok(!text.includes("省略时默认 high"), "CHO rendering must not carry the dsh_dispatch omission default");
    assert.ok(!text.includes("通过 dsh_dispatch 派发时省略则默认 high"), "CHO create_agent path must not inherit dsh_dispatch omission semantics");
    assert.ok(text.includes("仅适用于通过本插件 `create_agent` 派单时"), "explicit-only rule must be scoped to create_agent dispatch");
    assert.ok(text.includes("提交 DSH 派单时必须显式传目标主机该模型实时声明的 `thinkingOptionId`，不得省略或传 `auto`"), "explicit-only rule must stay a separate sentence");
    assert.ok(text.includes("省略/auto 会落到该模型最高档而非 high"), "the real dsh-managed manual-session risk must stay explained");
  }
});

test("R51/166: section three defaults DSH to the live DeepSeek model, lets AI decide only the reasoning level, and names the only two exceptions", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  assert.ok(section.includes("DSH 默认使用目标主机实时目录中的 DeepSeek 模型"), "must default DSH to the live DeepSeek model");
  assert.ok(section.includes("有多个 DeepSeek 版本时取最新版本"), "must pick latest when multiple DeepSeek versions exist");
  assert.ok(section.includes("唯一例外是第四节第 3 条的难题升级与用户当次明确指定其他模型"), "must name only the item-3 escalation and the explicit per-dispatch user choice as exceptions");
  assert.ok(section.includes("AI 只决定推理等级"), "AI only chooses reasoning level");
  assert.ok(section.includes("不自行选择或改选模型"), "AI still must not choose or switch models on its own");
  assert.ok(section.includes("不得写死带日期的模型名"), "must not hardcode dated model names");
  assert.ok(section.includes("按确定规则取最新"), "must state a deterministic latest-version rule");
  assert.ok(section.includes("连续数字段去掉前导零后按数值比较（数值大者优先"), "natural numeric version comparison must be stated");
  assert.ok(section.includes("连续数字段与连续非数字段交替分词"), "natural numeric/text tokenization must be stated");
  assert.ok(section.includes("连续数字段去掉前导零后按数值比较"), "leading-zero numeric comparison must be stated");
  assert.ok(section.includes("连续非数字段按字典序比较"), "text segment lexicographic order must be stated");
  assert.ok(section.includes("更长的段序列（多出的尾部段）更大"), "longer token sequence must be larger");
  assert.ok(section.includes("全部段比较完后仍相同再用原始大小写文本决胜"), "deterministic case-only tie-break must be stated");
  assert.ok(section.includes("与目录顺序无关"), "selection must be order-independent");
  assert.ok(section.includes("必须从该 DeepSeek 条目实际声明的 `thinkingOptions` 中"), "thinking options remain bound to actual model metadata");
  for (const stale of [
    "选综合能力最强的模型",
    "主力模型配",
    "响应更快的模型配",
    "按任务难度/性价比挑选",
    "综合评估任务难度",
    "不同模型支持的 `thinkingOptions` 不同",
    "选型理由",
  ]) {
    if (stale === "按任务难度/性价比挑选") {
      // Antigravity's Neon lock still forbids task-difficulty/value selection for that fallback.
      assert.ok(section.includes("或按任务难度/性价比挑选其他 Antigravity 模型"), "Neon lock wording stays intact");
      continue;
    }
    assert.ok(!section.includes(stale), `stale DSH model-choice wording must be gone: ${stale}`);
  }
  const datedModel = /\bdeepseek-[a-z0-9.-]*\d{4}\b/i;
  assert.doesNotMatch(section, datedModel, "no hardcoded dated DeepSeek model name");
  assert.ok(!section.includes("DSH 固定 DeepSeek"), "the old absolute fixed-model title is gone");
  assert.ok(!section.includes("DSH 固定使用"), "the old fixed-use wording is gone");
});

test("R51/166: section four fails over only among suppliers of the same DSH model; rework raises reasoning first and then escalates", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 四、")[1].split("# 五、")[0];
  assert.ok(section.includes("同一 DeepSeek 模型换供应商"), "provider failure keeps the same DeepSeek model and swaps supplier");
  assert.ok(section.includes("全部供应商均"), "all-supplier failure is the Antigravity trigger");
  assert.ok(section.includes("不再尝试 DSH 池内其他模型"), "must not retry other models in the DSH pool");
  assert.ok(section.includes("固定切换至目标主机上的 `antigravity/gemini-4-neon`（`Gemini Neon`）"), "existing Antigravity fallback now locks standard Gemini Neon");
  assert.ok(section.includes("**返工止损与升级**"), "rework heading stays item 3");
  assert.ok(section.includes("DeepSeek 未到最高档先提高推理等级"), "below the top tier, rework only raises the reasoning level first");
  assert.ok(section.includes("提高 `thinkingOptionId`"), "raising the reasoning level means raising thinkingOptionId");
  assert.ok(section.includes("DeepSeek 最高档连续两轮仍没完成主体"), "the escalation trigger is two consecutive top-tier rounds without completing the main body");
  assert.ok(section.includes("主控先检查派单是否过大、设计是否不够细"), "the controller first checks whether the dispatch is too large or the design lacks detail");
  assert.ok(section.includes("写交接"), "the controller writes a handoff before replacing the session");
  assert.ok(section.includes("**先归档旧会话再建新会话**"), "the old session is archived before the new one is created");
  assert.ok(section.includes("细化派单"), "the dispatch is refined for the new session");
  assert.ok(section.includes("新会话可改用目标主机实时目录最新的 qwen max"), "the new session may move to the latest live qwen max");
  assert.ok(section.includes("千问返工两轮仍不达标或不可用"), "two failed or unavailable qwen rework rounds leave qwen");
  assert.ok(section.includes("按第 2 条转 `antigravity/gemini-4-neon`"), "qwen failure falls through item 2 to antigravity/gemini-4-neon");
  assert.ok(section.includes("仍不行按第 2 条向用户汇报"), "the last resort is reporting to the user");
  assert.ok(section.includes("不再升级第三个 DSH 模型"), "no third DSH model enters the chain");
  assert.ok(section.includes("供应商故障不触发本升级"), "supplier faults never trigger qwen escalation");
  for (const stale of [
    "先尝试 DSH 池内",
    "其他能满足任务质量要求的可用模型",
    "升级到更强 DSH 模型",
    "DSH 最强档位",
    "换模型升级",
    "返工不更换 DSH 模型",
    "不更换 DSH 模型",
    "返工升级只提高推理等级，不更换 DSH 模型",
    "若已是最高档仍不达标或无进展",
    "由主控重审方案是否本身有缺陷",
    "按现有规则评估切换备选 Antigravity",
  ]) {
    assert.ok(!section.includes(stale), `stale retry/model-upgrade wording must be gone: ${stale}`);
  }
});

test("R51/166: sections five and six propagate default DeepSeek, the escalation chain, model-switch record and dispatch rationale", () => {
  const sectionFive = ORCHESTRATOR_CORE_RULES.split("# 五、")[1].split("# 六、")[0];
  assert.ok(sectionFive.includes("优先 DSH 按第三节第 1 条默认用实时目录最新 DeepSeek 并按统一推理等级口径选档"), "section five inherits default latest DeepSeek + unified reasoning grading");
  assert.ok(sectionFive.includes("无可用 DeepSeek、其全部供应商不可用，或千问不可用/全部失败/返工两轮不达标时，改备选 Antigravity"), "section five fallback covers unavailable DeepSeek and escalated qwen that is unavailable or still failing after two rework rounds");
  assert.ok(sectionFive.includes("不得自行改选其他 Antigravity 模型"), "Neon lock propagates to derived layers");
  assert.ok(sectionFive.includes("遵循同样的执行器选型、降级与难题升级原则"), "derived layers inherit the same selection, fallback and escalation principles");
  assert.ok(sectionFive.includes("难题仅按第四节第 3 条升级最新 qwen max"), "derived layers may escalate to the latest qwen max only through section four item 3");
  assert.ok(!sectionFive.includes("DSH 固定"), "the old absolute fixed wording is gone from section five");
  const sectionSix = ORCHESTRATOR_CORE_RULES.split("# 六、")[1].split("# 七、")[0];
  assert.ok(sectionSix.includes("所选执行器、模型与推理等级"), "dispatch still states executor, model and reasoning level");
  assert.ok(sectionSix.includes("理由只解释为什么选该等级"), "dispatch rationale only explains the reasoning level");
  assert.ok(sectionSix.includes("不写模型自选、更强/更快或擅长项理由"), "dispatch rationale must not explain self-selected/stronger/faster models");
  assert.ok(sectionSix.includes("DSH 默认 DeepSeek"), "section six restates the default DeepSeek policy");
  assert.ok(sectionSix.includes("常规理由只解释为什么选该等级"), "routine dispatch rationale is scoped to the reasoning level");
  assert.ok(sectionSix.includes("按第四节第 3 条难题升级或用户当次指定其他模型时，写明实际模型/档位、来源原会话（如有）及换模型原因"), "model-switch dispatches record the actual target model/tier, source session and reason");
  assert.ok(sectionSix.includes("换模型原因，任务结束时补结果：是否完成、返工轮数（供评估默认模型）"), "the registry records the model-switch reason and the task-end outcome for later default-model evaluation");
  assert.ok(!sectionSix.includes("以及一句选型理由"), "old generic model-selection rationale is gone");
});

// --- R51: Antigravity fallback is hard-locked to standard Gemini Neon (gemini-4-neon) ------

test("R8-V2: old free-choice and session-following wording is gone from core rules and every rendered prompt", () => {
  const oldWording = [
    "综合评估任务难度",
    "性价比与速度更均衡",
    "综合评估选型",
    "与当前主控会话完全相同",
    "当前主控会话上下文",
    "传入顶部「当前主控会话 ID」",
    "实时读取当前会话最新的",
    "antigravity/<sameModelId>",
  ];
  const rendered = [
    ORCHESTRATOR_CORE_RULES,
    buildCrossHostPrompt(baseValues),
    buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false }),
  ];
  for (const text of rendered) {
    for (const phrase of oldWording) {
      assert.ok(!text.includes(phrase), `old wording must be gone: ${phrase}`);
    }
  }
});

test("R51: every rendering locks standard Gemini Neon (gemini-4-neon) and never mentions the retired hybrid model", () => {
  const rendered = [
    ORCHESTRATOR_CORE_RULES,
    buildCrossHostPrompt(baseValues),
    buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false }),
    buildCrossHostPrompt(baseValues, { includeArchiveRemoteAgentTool: false, includeArchiveRemoteWorkspaceTool: false }),
  ];
  for (const text of rendered) {
    assert.ok(text.includes("Gemini Neon"), "standard Neon display name is locked");
    assert.ok(text.includes("gemini-4-neon"), "standard Neon model id is locked");
    assert.ok(text.includes("antigravity/gemini-4-neon"), "provider string uses standard Neon");
    assert.ok(!text.includes("gemini-pro-orchestrator-neon"), "retired hybrid model id must never appear in rendered prompts");
    assert.ok(!text.includes("Orchestrator (Neon)"), "retired hybrid display name must never appear in rendered prompts");
    assert.doesNotMatch(text, /gemini-pro-orchestrator/i, "no leftover hybrid orchestrator identifier");
  }
});

test("R51: section three hard-locks standard Gemini Neon and grades reasoning from actually declared thinkingOptions", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  assert.ok(section.includes("选型原则（硬性锁定 `Gemini Neon`）"), "the selection principle must name the locked standard Neon model");
  assert.ok(section.includes("固定只允许使用 `Gemini Neon`（模型 ID：`gemini-4-neon`）"), "the lock must name display name and standard model id");
  assert.ok(section.includes("标准 Neon 模型"), "the rule must identify Gemini Neon as the standard Neon model");
  assert.ok(section.includes("与当前主控会话使用什么执行器或模型无关"), "the lock must be independent of the controller session");
  assert.ok(section.includes("**严禁**自行改选、降级、升级、按主控会话模型跟随切换，或按任务难度/性价比挑选其他 Antigravity 模型"), "free re-selection and session-following must be forbidden");
  assert.ok(section.includes("混合/编排器类模型"), "other Antigravity models including hybrid/orchestrator variants must be forbidden");
  assert.ok(section.includes("每次降级前须核实目标主机 `paseo provider models antigravity --json`（本机可用 `list_models`）包含 `gemini-4-neon`"), "the target host model list must be verified to contain gemini-4-neon before fallback");
  assert.ok(section.includes("若目标主机不存在 `gemini-4-neon`，或该模型额度耗尽/需人工验证/不可用"), "stop conditions cover missing gemini-4-neon/exhausted/manual-verification/unavailable");
  assert.ok(section.includes("立即停止并向用户说明，由用户指定替代模型，不得自行更换模型"), "the user picks any alternative model");
  assert.ok(section.includes("`provider` 固定传 `antigravity/gemini-4-neon`"), "the call contract fixes the provider string to antigravity/gemini-4-neon");
  assert.ok(section.includes('modeId: "full-access"'), "full-access stays mandatory");
  assert.ok(section.includes("按与 DSH 调度相同的任务复杂度分级原则"), "Antigravity thinking follows the same task-complexity principle as DSH");
  assert.ok(section.includes("必须从目标主机该模型实时实际声明的 `thinkingOptions` 中选取"), "thinkingOptionId must come from actually declared thinkingOptions");
  assert.ok(section.includes("推理档位最高只允许 `high`"), "R200: Antigravity is capped at high in every dispatch");
  assert.ok(section.includes("严禁写 `xhigh`/`max` 或更高档位"), "R200: the prompt explicitly forbids xhigh/max");
  assert.ok(section.includes("默认 `high`"), "default thinking option is high");
  assert.ok(section.includes("只读/检索/机械修改用 `low`/`medium`/`high`"), "read-only/retrieval/mechanical edits map to low/medium/high");
  assert.ok(section.includes("常规实现/写测/排障用 `high`"), "routine implementation/tests/troubleshooting map to high");
  assert.ok(section.includes("根因未明的疑难排障/并发状态机/架构决策/高风险评审在临时 Antigravity 会话中也只用 `high`"), "R200: hard work on a temporary Antigravity session also stays at high");
  assert.ok(section.includes("只选不高于 `high` 的已声明档位，绝不选 `xhigh`/`max`"), "R200: only declared levels at or below high may be selected");
assert.ok(section.includes("带派发标签的 Antigravity 会话若传白名单 `none`/`minimal`/`low`/`medium`/`high` 以外的档位（含 `xhigh`/`max` 或未知值）会在创建/打开时被宿主硬拒"), "R200 A4: prompt documents create/open whitelist hard rejection");
assert.ok(section.includes("创建/打开硬拒不是静态硬上限"), "R200 A4: prompt no longer claims a static hard ceiling");
assert.ok(section.includes("严禁使用 `update_agent` 或任何设置接口把 `thinkingOptionId` 调高到 `high` 以上"), "R200 A4: prompt forbids raising dispatched AG via update_agent");
assert.ok(section.includes("立即自动改回 `high`、记录日志并计入策略视图的纠正次数"), "R200 A4: prompt documents immediate auto-correction and counting");
assert.ok(section.includes("短时间反复调高会触发防死循环暂停自动纠正并告警"), "R200 A4: prompt documents loop breaker");
  assert.ok(section.includes("拿不准用 `high`"), "when unsure use high");
  assert.ok(section.includes("若该模型 `thinkingOptions` 为空则不传"), "empty thinkingOptions means omit thinkingOptionId");
  assert.ok(!section.includes("gemini-pro-orchestrator-neon") && !section.includes("Orchestrator (Neon)"), "retired hybrid references are gone from section three");
  assert.ok(!section.includes("实时读取当前会话最新的"), "the live controller-model read step is gone");
});

test("R51: section four fallback switches to standard Gemini Neon and stops for the user when unavailable", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 四、")[1].split("# 五、")[0];
  assert.ok(section.includes("按第三节第 2 条核实目标主机存在 `gemini-4-neon`"), "section four must verify standard Gemini Neon on the target host");
  assert.ok(section.includes("固定切换至目标主机上的 `antigravity/gemini-4-neon`（`Gemini Neon`）"), "section four must switch to standard Gemini Neon");
  assert.ok(section.includes("与当前主控会话模型无关"), "the switch must be independent of the controller session model");
  assert.ok(section.includes("严禁自行改选其他 Antigravity 模型"), "section four must forbid re-selection");
  assert.ok(section.includes("包括混合/编排器类模型"), "section four must forbid other Antigravity models including hybrid variants");
  assert.ok(section.includes("若目标主机不存在 `gemini-4-neon`，或该模型额度耗尽、需人工验证或不可用"), "stop conditions cover missing gemini-4-neon/exhausted/manual-verification/unavailable");
  assert.ok(section.includes("推理等级沿用第三节第 2 条：仅从该模型实际声明的 `thinkingOptions` 按任务复杂度选取，为空则不传"), "section four inherits declared-thinkingOptions grading and empty omission");
  assert.ok(section.includes("试过哪些执行器/模型/供应商及各自报错"), "the stop report must carry the tried executors and errors");
  assert.ok(section.includes("当前进度与交接文件路径"), "the stop report must carry progress and the handoff path");
  assert.ok(section.includes("恢复后或用户指定替代模型后如何续做"), "the stop report must explain how to resume");
  assert.ok(!section.includes("get_agent_status"), "the live controller-model read step is gone from section four");
  assert.ok(!section.includes("gemini-pro-orchestrator-neon") && !section.includes("Orchestrator (Neon)"), "retired hybrid references are gone from section four");
});

test("R51: section five propagates standard Gemini Neon and declared-thinkingOptions grading to every derived subagent layer", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 五、")[1].split("# 六、")[0];
  assert.ok(section.includes("固定只允许使用 `antigravity/gemini-4-neon`（`Gemini Neon`）"), "section five must lock standard Gemini Neon");
  assert.ok(section.includes("不得自行改选其他 Antigravity 模型"), "subagents must not re-select");
  assert.ok(section.includes("含混合/编排器类等其他 Neon 变体"), "section five forbids hybrid/orchestrator variants");
  assert.ok(section.includes("推理等级同样只能从该模型实际声明的 `thinkingOptions` 中按第三节第 2 条任务复杂度口径选取（为空则不传）"), "section five inherits declared-thinkingOptions grading and empty omission");
  assert.ok(section.includes("遵循同样的执行器选型、降级与难题升级原则"), "subagents inherit the same selection/fallback/escalation principles (incl. session independence, model-list verification and stop-for-user)");
  assert.ok(section.includes("优先 DSH 按第三节第 1 条默认用实时目录最新 DeepSeek 并按统一推理等级口径选档"), "DSH-first default-latest-DeepSeek selection stays referenced");
  assert.ok(section.includes("难题仅按第四节第 3 条升级最新 qwen max"), "subagents inherit the item-3 qwen max escalation only");
  assert.ok(section.includes("无可用 DeepSeek、其全部供应商不可用，或千问不可用/全部失败/返工两轮不达标时，改备选 Antigravity"), "subagent fallback covers unavailable DeepSeek and an unavailable or still-failing escalated qwen");
  assert.ok(section.includes("按第三节第 4 条把权限开到最大"), "max permission propagation stays");
  assert.ok(!section.includes("gemini-pro-orchestrator-neon") && !section.includes("Orchestrator (Neon)"), "retired hybrid references are gone from section five");
});

test("R8-V2: no session-context block anywhere and core rules hardcode no IDs", () => {
  assert.doesNotMatch(buildCrossHostPrompt(baseValues), /# 当前主控会话上下文/);
  assert.doesNotMatch(buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false }), /# 当前主控会话上下文/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /# 当前主控会话上下文/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /agent-[0-9a-f-]{8,}/i);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /srv_[A-Za-z0-9_]+/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /cordis\.patch\.yml/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /DESKTOP-/);
});

test("R8-V2: buildCrossHostPrompt joins only the environment block and the core rules", () => {
  // Without controller info the environment block is empty, so the prompt is exactly the core rules.
  const bare = crossHostOrchestratorSettingsSchema.parse({ enabled: true, localHostPathStyle: "posix" });
  assert.equal(buildCrossHostPrompt(bare), ORCHESTRATOR_CORE_RULES);
  // With controller info the prompt is environment + core rules joined by one blank line — no third block.
  const prompt = buildCrossHostPrompt(baseValues);
  const env = renderHostEnvironmentBlock(baseValues);
  assert.ok(env.length > 0);
  assert.equal(prompt, [env, ORCHESTRATOR_CORE_RULES].join("\n\n"));
});
