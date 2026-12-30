import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ORCHESTRATOR_CORE_RULES,
  buildCrossHostPrompt,
  formatForceWaitLabel,
  renderOrchestratorCoreRules,
} from "../shared/prompt.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

/**
 * R205（cross-host-orchestrator v0.13.2 主控提示词改造）：同仓小需求合并进同一子会话统一实现、
 * 测试、审查并同批发版，同时保留三类不硬合并例外、独立/同批小需求过审即发版逐条关闭，以及全部
 * 既有提示词不变量。
 */
const baseValues = crossHostOrchestratorSettingsSchema.parse({
  enabled: true,
  controllerLabel: "主控",
  controllerNodeHint: "node-controller-01",
  localHostPathStyle: "posix",
  enforceLocalReportPaths: true,
});

const MERGE_DEFAULT_TEXT = "默认每会话聚焦一项";
const MERGE_RULE_TEXT =
  "默认每会话聚焦一项，但同一主会话派发的同一仓库/同一功能的多个小需求（或紧密关联的中小需求）优先合并进同一个负责子会话，统一开发、测试、审查并同批发版";
const MERGE_METADATA_TEXT =
  "新建合并子会话时在create_agent的labels.requirement写逗号分隔多项，若需求工具支持assignees，则在需求上以assignees登记该会话完整agentId并标同一batch关联，各自保留独立验收条目；向开发中已有负责会话直接追加新需求时（复用send_agent_prompt不改labels）保持原会话旧标签不变，若需求工具支持assignees，则在对应需求上登记该会话完整agentId并用同一batch关联，无需求工具则在派单记录登记";
const MERGE_EXCEPTIONS_TEXT =
  "仅三类例外不硬合并：①跨仓库或互不相干模块仍分派不同子会话跨机并行；②前一个需求已进入终审/发版临界点时不中途加塞进原发布流，但有空闲主机时应立即基于已过审提交在独立克隆/worktree+新分支并行开工下一批（用新batch区分，合入前对齐最新main），严禁为单纯等前批终审/发版/上线挂blockedBy干等（blockedBy仅限已查代码的真实文件/接口强依赖）；③大需求不与紧急小修复混批，避免大需求拖死小修复上线。";
const NEW_RELEASE_TEXT =
  "无关联的独立小需求或同批合并的同仓小需求过审后立即发版并逐条关闭，不等其他无关需求或大需求。";
const RETIRED_ABSOLUTE = "每会话只做一项";
const RETIRED_RELEASE = "独立小需求过审后立即单独发版，不等其他需求";
/** R205 返工 #1 M-1：新建合并子会话与向开发中已有负责会话追加两条归属路径的批准口径。 */
const NEW_CHILD_ATTRIBUTION_TEXT =
  "新建合并子会话时在create_agent的labels.requirement写逗号分隔多项，若需求工具支持assignees，则在需求上以assignees登记该会话完整agentId并标同一batch关联，各自保留独立验收条目";
const EXISTING_RESPONSIBLE_APPEND_TEXT =
  "向开发中已有负责会话直接追加新需求时（复用send_agent_prompt不改labels）保持原会话旧标签不变，若需求工具支持assignees，则在对应需求上登记该会话完整agentId并用同一batch关联，无需求工具则在派单记录登记";
const EXISTING_REUSE_INVARIANT_TEXT =
  "复用会话做另一条需求时旧标签不变，若需求工具支持assignees，改在需求上登记该会话完整agentId";
const RETIRED_AMBIGUOUS_APPEND = "已有负责会话仍在开发阶段时直接追加要求";
/** R205 返工 #2：需求与派单划分的首要原则（单仓可写边界、严禁跨仓单条、追加前核对现状）。 */
const SINGLE_REPO_PRINCIPLE_TEXT =
  "需求与派单划分的首要原则：单仓可写边界优先于功能归类——1条需求只归属单个代码仓（单area），严禁把跨仓库改造合并成单条需求以防双会话同时写同一仓库互相覆盖；向同仓已有开发中负责会话追加新需求前，须先核对现状：需求工具返回的sameArea（status/assignees）或功能登记表FEATURES.md，确认该同仓负责会话未进入终审/发版临界。";

function renderedPromptVariants() {
  return {
    core: ORCHESTRATOR_CORE_RULES,
    base: buildCrossHostPrompt(baseValues),
    withoutListTargetProjects: buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false }),
    withoutRemoteArchive: buildCrossHostPrompt(baseValues, {
      includeArchiveRemoteAgentTool: false,
      includeArchiveRemoteWorkspaceTool: false,
    }),
    forceWait90: buildCrossHostPrompt({ ...baseValues, notificationForceWaitSeconds: 90 }),
    withoutListHostLoad: buildCrossHostPrompt(baseValues, { includeListHostLoadTool: false }),
  };
}

function sectionThreeOf(text) {
  return text.split("# 三、")[1].split("# 四、")[0];
}

function sectionEightItemThreeOf(text) {
  return text.split("# 八、")[1].split("# 九、")[0].split("\n3. ")[1];
}

function renderedThinkingTiersOf(text) {
  const marker = "推理分级口径（仅此分级文字与 dsh-orchestrator 调度插件逐字一致）：";
  const start = text.indexOf(marker);
  assert.notEqual(start, -1, "rendered prompt must carry the shared tier-wording marker");
  const rest = text.slice(start + marker.length);
  const end = rest.indexOf("\n");
  return (end === -1 ? rest : rest.slice(0, end)).trim();
}

test("R205-01 默认每会话聚焦一项：同仓/同功能多个小需求或紧密关联的中小需求优先合并进同一个负责子会话，统一开发、测试、审查并同批发版，写清 requirement 多项与 batch 关联及独立验收条目，不留绝对化旧口径", () => {
  for (const [label, text] of Object.entries(renderedPromptVariants())) {
    assert.ok(!text.includes(RETIRED_ABSOLUTE), `${label} 不得残留绝对化旧口径：${RETIRED_ABSOLUTE}`);
    assert.ok(!text.includes(RETIRED_RELEASE), `${label} 不得残留旧发版口径：${RETIRED_RELEASE}`);
    assert.ok(text.includes(MERGE_RULE_TEXT), `${label} 缺少同仓/同功能小需求合并规则`);
    assert.ok(text.includes(MERGE_METADATA_TEXT), `${label} 缺少合并后的归属标签、batch 关联或独立验收要求`);
    assert.ok(text.includes(MERGE_EXCEPTIONS_TEXT), `${label} 缺少完整的三类不硬合并例外`);
    assert.ok(text.includes(NEW_RELEASE_TEXT), `${label} 缺少新的验收发版口径`);
  }
  for (const text of [ORCHESTRATOR_CORE_RULES, buildCrossHostPrompt(baseValues)]) {
    const sectionThree = sectionThreeOf(text);
    assert.equal(sectionThree.split(MERGE_DEFAULT_TEXT).length - 1, 1, "合并规则只在第三节会话归属与复用条出现一次");
    assert.equal(text.split("labels.requirement写逗号分隔多项").length - 1, 1, "labels.requirement 多项写法只出现一次");
    assert.equal(text.split("标同一batch关联").length - 1, 1, "同一 batch 关联只出现一次");
    const ruleLine = sectionThree.split("\n").find((line) => line.includes(MERGE_DEFAULT_TEXT)) ?? "";
    assert.ok(ruleLine.trimStart().startsWith("- 远程/非 dsh-orchestrator：并行不限"), "新规则原位落在第三节第 3 条既有列表条内");
    assert.ok(ruleLine.includes("统一开发、测试、审查并同批发版"), "合并后须一起完成开发、测试、审查并同批发版");
    assert.ok(ruleLine.includes("各自保留独立验收条目"), "合并后每项仍各自保留独立验收条目");
    assert.ok(ruleLine.includes("向开发中已有负责会话直接追加新需求时（复用send_agent_prompt不改labels）保持原会话旧标签不变"), "向开发中已有负责会话追加时保持原会话旧标签不变");
    assert.ok(ruleLine.includes("无需求工具则在派单记录登记"), "无需求工具时在派单记录登记归属");
  }
});

test("R205-02 仅三类例外不硬合并：跨仓库/互不相干模块跨机并行、终审/发版临界不中途加塞进原发布流但有空闲主机立即开独立克隆/worktree+新分支并行开工下一批且严禁为单纯等发版挂blockedBy干等（R247 升级例外②）、大需求不与紧急小修复混批", () => {
  for (const [label, text] of Object.entries(renderedPromptVariants())) {
    const start = text.indexOf("仅三类例外不硬合并：");
    assert.notEqual(start, -1, `${label} 缺少三类例外引导`);
    const end = text.indexOf("。", start);
    assert.ok(end > start, `${label} 三类例外须以句号收束`);
    const exceptions = text.slice(start, end + 1);
    assert.equal(exceptions, MERGE_EXCEPTIONS_TEXT, `${label} 三类例外须完整、按批准口径且不遗漏`);
    for (const marker of ["①", "②", "③"]) {
      assert.equal(exceptions.split(marker).length - 1, 1, `${label} 例外 ${marker} 恰好一条`);
    }
    assert.ok(!exceptions.includes("④"), `${label} 仅允许三类例外，不得擅自增加`);
    assert.ok(exceptions.includes("跨仓库或互不相干模块仍分派不同子会话跨机并行"), "例外一：跨仓库/无关模块仍跨机并行");
    assert.ok(exceptions.includes("前一个需求已进入终审/发版临界点时不中途加塞进原发布流，但有空闲主机时应立即基于已过审提交在独立克隆/worktree+新分支并行开工下一批（用新batch区分，合入前对齐最新main），严禁为单纯等前批终审/发版/上线挂blockedBy干等（blockedBy仅限已查代码的真实文件/接口强依赖）；"), "例外二（R247）：终审/发版临界不中途加塞进原发布流，有空闲主机立即开独立克隆/worktree+新分支并行开工下一批，严禁为单纯等发版挂blockedBy干等");
    assert.ok(exceptions.includes("大需求不与紧急小修复混批，避免大需求拖死小修复上线"), "例外三：大需求与紧急小修复不混批");
  }
});

test("R205-03 发版口径：无关联独立小需求或同批合并的同仓小需求过审后立即发版并逐条关闭，不等其他无关需求或大需求，位置仍在验收关闭后等待规则前", () => {
  for (const [label, text] of Object.entries(renderedPromptVariants())) {
    const item3 = sectionEightItemThreeOf(text);
    assert.ok(item3.includes(NEW_RELEASE_TEXT), `${label} 第八节第 3 条缺少新的验收发版口径`);
    assert.ok(!item3.includes(RETIRED_RELEASE), `${label} 第八节第 3 条仍残留旧发版口径`);
    assert.ok(item3.includes("须在当轮向用户汇报前立即标 `done` 并填 `changeNote`"), `${label} 仍须验收通过当轮立即标 done 并填 changeNote`);
    assert.ok(item3.includes("不要攒到全部任务结束再统一关闭"), `${label} 仍禁止攒到最后统一关闭`);
    assert.ok(item3.includes("当轮汇报前须改标 `waiting`") && item3.includes("不要一直挂着 `in_progress`"), `${label} 暂停等待时改标 waiting 规则保持`);
    const closePos = item3.indexOf("不要攒到全部任务结束再统一关闭");
    const releasePos = item3.indexOf(NEW_RELEASE_TEXT);
    const waitPos = item3.indexOf("若阶段性交付后停下来等用户确认、拍板或外部条件恢复");
    assert.ok(closePos > 0 && closePos < releasePos && releasePos < waitPos, `${label} 发版口径须紧随验收关闭句、位于等待规则之前`);
  }
});

test("R205-04 既有提示词不变量回归：十节结构、远程/非 dsh-orchestrator 作用域、归属与调度器约束、reasoning hash、挂载/未挂载工具边界及唤醒固定顺序全部保持", () => {
  const allowed = renderedPromptVariants();
  for (const [label, text] of Object.entries(allowed)) {
    const headings = text.match(/^# [一二三四五六七八九十]+、/gm) ?? [];
    assert.equal(headings.length, 10, `${label} 仍须保持十节结构`);
    assert.equal(sectionThreeOf(text).split("远程/非 dsh-orchestrator：并行不限").length - 1, 1, `${label} 并行规则仍只有一条且限定远程/非 dsh-orchestrator`);
    assert.ok(!sectionThreeOf(text).split("\n").find((line) => line.includes("远程/非 dsh-orchestrator：并行不限")).includes("控制器本机"), `${label} 并行规则不宣称适用于控制器本机 DSH`);
    for (const preserved of [
      "按CPU、内存、磁盘和额度看余量",
      "变慢先换盘或换机，无解才减并行",
      "资源紧张时按需求顺序派",
      "派单前比较设置中登记的全部在线目标主机余量，能分担就分担，不默认集中到一台",
      "有可独立推进的需求且某主机有余量，当轮就派给它",
      "开发、测试、审查、核查、实测只要可独立完成，都可分担给其他主机",
      "跨机开发须从远端仓库取指定提交，在独立分支上开发并推送，禁止两台主机同时改同一分支",
      "依赖共享目录、专属环境或登录态的任务留在对应主机",
      "大需求先设计再并行，质控不减",
      "派单须在labels写requirement=R编号（多项逗号）",
      "复用会话做另一条需求时旧标签不变",
      "若需求工具支持assignees，改在需求上登记该会话完整agentId",
      "禁止自带全局锁",
      "重型套件只走测试调度器，超限即回报",
    ]) {
      assert.ok(text.includes(preserved), `${label} 丢失既有派单不变量：${preserved}`);
    }
    const sectionNine = text.split("# 九、")[1].split("# 十、")[0];
    const item3 = sectionNine.split("\n3. ")[1].split("\n4. ")[0];
    let previous = -1;
    for (const step of ["先看哪条需求能立即发版、实测、关闭并汇报", "再补派空出来的主机", "最后才继续大需求"]) {
      const index = item3.indexOf(step);
      assert.ok(index > previous, `${label} 唤醒固定顺序不变量被破坏：${step}`);
      previous = index;
    }
    assert.ok(text.includes("已进入终审/发版临界点时不中途加塞"), `${label} 新例外须清晰可读`);
    if (label === "withoutListHostLoad") {
      assert.equal(text.includes("list_host_load"), false, `${label} 未挂载 list_host_load 时任何渲染都不得点名该工具`);
      assert.ok(text.includes("派单前比较设置中登记的全部在线目标主机余量"), `${label} 保留原余量比较规则`);
    } else {
      assert.ok(text.includes("`list_host_load`"), `${label} 挂载版必须保留 list_host_load 指引`);
    }
    assert.equal(
      createHash("sha256").update(renderedThinkingTiersOf(text), "utf8").digest("hex"),
      "ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e",
      `${label} 共享推理分级文字哈希保持不变`,
    );
  }
  const unmountedCore = renderOrchestratorCoreRules(formatForceWaitLabel(120), { includeListHostLoadTool: false });
  assert.equal(unmountedCore.includes("list_host_load"), false, "核心规则未挂载版同样不点名 list_host_load");
  assert.ok(unmountedCore.includes(MERGE_RULE_TEXT), "核心规则未挂载版同样保留合并规则");
  assert.ok(allowed.withoutListHostLoad.includes(MERGE_RULE_TEXT), "未挂载 list_host_load 也不得丢失合并规则");
  assert.ok(ORCHESTRATOR_CORE_RULES.includes("`list_host_load`"), "默认核心规则仍携带已挂载的 list_host_load 指引");
});

test("R205-05 返工1 M-1 标签口径自洽：新建合并子会话在create_agent的labels.requirement写逗号多项并以assignees+batch关联，向开发中已有负责会话直接追加时保持原会话旧标签不变、改按需求登记assignees并用同一batch（无工具则派单记录），与后句既有复用不变量顺序一致", () => {
  for (const [label, text] of Object.entries(renderedPromptVariants())) {
    assert.ok(!text.includes(RETIRED_AMBIGUOUS_APPEND), `${label} 不得残留会与后句冲突的笼统追加口径：${RETIRED_AMBIGUOUS_APPEND}`);
    const ruleLine = sectionThreeOf(text).split("\n").find((line) => line.includes(MERGE_DEFAULT_TEXT)) ?? "";
    assert.ok(ruleLine.length > 0, `${label} 缺少合并规则所在条`);
    assert.ok(ruleLine.includes(NEW_CHILD_ATTRIBUTION_TEXT), `${label} 新建合并子会话路径须明确 create_agent 的 labels.requirement 逗号多项、assignees 完整 agentId、同一 batch 关联与独立验收条目`);
    assert.ok(ruleLine.includes(EXISTING_RESPONSIBLE_APPEND_TEXT), `${label} 向开发中已有负责会话追加路径须明确复用 send_agent_prompt 不改 labels、旧标签不变、按对应需求登记 assignees 完整 agentId、同一 batch 关联、无工具记派单记录`);
    assert.ok(ruleLine.includes(EXISTING_REUSE_INVARIANT_TEXT), `${label} 后句既有宿主复用不变量必须原文保留`);
    const newChildPos = ruleLine.indexOf(NEW_CHILD_ATTRIBUTION_TEXT);
    const appendPos = ruleLine.indexOf(EXISTING_RESPONSIBLE_APPEND_TEXT);
    const exceptionsPos = ruleLine.indexOf("仅三类例外不硬合并");
    const existingInvariantPos = ruleLine.indexOf(EXISTING_REUSE_INVARIANT_TEXT);
    assert.ok(newChildPos > 0 && newChildPos < appendPos, `${label} 必须先写新建合并子会话的 labels 写法，再写向已有会话追加的归属写法`);
    assert.ok(appendPos < exceptionsPos, `${label} 两条路径归属说明须位于三类例外之前`);
    assert.ok(exceptionsPos < existingInvariantPos, `${label} 后句既有复用不变量须保留在合并规则之后`);
    const newChildOnly = ruleLine.slice(newChildPos, appendPos);
    assert.ok(newChildOnly.includes("labels.requirement写逗号分隔多项"), `${label} 仅新建合并子会话路径写 labels.requirement 多项`);
    assert.ok(newChildOnly.includes("同一batch关联") && newChildOnly.includes("各自保留独立验收条目"), `${label} 新建合并路径须保留 batch 与独立验收条目`);
    const appendOnly = ruleLine.slice(appendPos, exceptionsPos);
    assert.ok(appendOnly.includes("复用send_agent_prompt不改labels"), `${label} 追加路径须说明复用 send_agent_prompt 不改 labels`);
    assert.ok(appendOnly.includes("保持原会话旧标签不变"), `${label} 追加路径须保持原会话旧标签不变`);
    assert.ok(appendOnly.includes("在对应需求上登记该会话完整agentId"), `${label} 追加路径须在对应需求登记完整 agentId`);
    assert.ok(appendOnly.includes("用同一batch关联"), `${label} 追加路径须用同一 batch 关联`);
    assert.ok(appendOnly.includes("无需求工具则在派单记录登记"), `${label} 无需求工具时须在派单记录登记`);
    assert.ok(!appendOnly.includes("labels.requirement") && !appendOnly.includes("写逗号分隔多项"), `${label} 追加路径不得再要求改已有会话的 labels`);
  }
});

test("R205-06 返工1 S-1 文档同步：OVERVIEW.md 现行摘要不再残留旧绝对化单项或单独发版口径，已写明同仓小需求合并/三类例外/新发版口径，且不新增 Unreleased 标题或字样", () => {
  const overviewPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "OVERVIEW.md");
  const overview = readFileSync(overviewPath, "utf8").replace(/\r\n/g, "\n");
  const lines = overview.split("\n");
  const currentSummary = lines.slice(37, 39).join("\n");
  for (const retired of [
    "每会话只做一项",
    "每会话一项",
    "独立小需求即时单独发版",
    "独立小需求过审后立即单独发版，不等其他需求",
    "逐个单独发版",
  ]) {
    assert.ok(!overview.includes(retired), `OVERVIEW.md 不得残留旧口径：${retired}`);
  }
  for (const required of [
    "默认每会话聚焦一项",
    "同一仓库/同一功能的多个小需求（或紧密关联的中小需求）优先合并进同一个负责子会话，统一开发、测试、审查并同批发版",
    "仅三类例外不硬合并",
    "新建合并子会话时",
    "向开发中已有负责会话直接追加新需求时",
    "保持原会话旧标签不变",
    "无需求工具则在派单记录登记",
    "无关联的独立小需求或同批合并的同仓小需求过审后立即发版并逐条关闭，不等其他无关需求或大需求",
  ]) {
    assert.ok(overview.includes(required), `OVERVIEW.md 现行摘要缺少 R205 口径：${required}`);
    assert.ok(currentSummary.includes(required), `R205 口径须位于 OVERVIEW.md 第 38–39 行现行摘要：${required}`);
  }
  assert.ok(!currentSummary.includes("Unreleased"), "更新后的 OVERVIEW.md 第 38–39 行不得出现 Unreleased 字样");
  assert.doesNotMatch(overview, /^#{2,3}[ \t]+Unreleased\b/im, "OVERVIEW.md 不得新增或保留 Unreleased 标题（版本历史唯一源在根 CHANGELOG.md）");
});

test("R205-07 返工2 需求与派单划分首要原则：单仓可写边界优先于功能归类，1条需求只归属单个代码仓（单area），严禁把跨仓库改造合并成单条需求以防双会话同时写同一仓库互相覆盖，向同仓已有开发中负责会话追加前核对需求工具返回的sameArea（status/assignees）或功能登记表FEATURES.md并确认未进入终审/发版临界，OVERVIEW现行摘要同步", () => {
  for (const [label, text] of Object.entries(renderedPromptVariants())) {
    assert.ok(text.includes(SINGLE_REPO_PRINCIPLE_TEXT), `${label} 缺少完整单仓可写边界与追加前核对现状原则`);
    const ruleLine = sectionThreeOf(text).split("\n").find((line) => line.includes(MERGE_DEFAULT_TEXT)) ?? "";
    assert.ok(ruleLine.includes(SINGLE_REPO_PRINCIPLE_TEXT), `${label} 首要原则须与同仓合并规则位于同一条`);
    const principlePos = ruleLine.indexOf("需求与派单划分的首要原则");
    const defaultPos = ruleLine.indexOf(MERGE_DEFAULT_TEXT);
    const newChildPos = ruleLine.indexOf(NEW_CHILD_ATTRIBUTION_TEXT);
    const appendPos = ruleLine.indexOf(EXISTING_RESPONSIBLE_APPEND_TEXT);
    const exceptionsPos = ruleLine.indexOf("仅三类例外不硬合并");
    const existingInvariantPos = ruleLine.indexOf(EXISTING_REUSE_INVARIANT_TEXT);
    assert.ok(principlePos > 0 && principlePos < defaultPos, `${label} 首要原则须写在“默认每会话聚焦一项”同仓合并规则之前`);
    assert.ok(defaultPos < newChildPos && newChildPos < appendPos && appendPos < exceptionsPos && exceptionsPos < existingInvariantPos, `${label} 新增首要原则不得破坏既有合并/两类归属/三类例外/后句不变量的顺序`);
    for (const required of [
      "单仓可写边界优先于功能归类",
      "1条需求只归属单个代码仓（单area）",
      "严禁把跨仓库改造合并成单条需求以防双会话同时写同一仓库互相覆盖",
      "向同仓已有开发中负责会话追加新需求前，须先核对现状",
      "需求工具返回的sameArea（status/assignees）",
      "功能登记表FEATURES.md",
      "确认该同仓负责会话未进入终审/发版临界",
    ]) {
      assert.ok(ruleLine.includes(required), `${label} 首要原则缺少要点：${required}`);
    }
    assert.ok(ruleLine.indexOf("严禁把跨仓库改造合并成单条需求") < ruleLine.indexOf("功能登记表FEATURES.md"), `${label} 单仓边界须先于追加前核对要求`);
  }
  const overview = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "OVERVIEW.md"), "utf8").replace(/\r\n/g, "\n");
  const lines = overview.split("\n");
  const currentSummary = lines.slice(37, 39).join("\n");
  assert.ok(currentSummary.includes(SINGLE_REPO_PRINCIPLE_TEXT), "OVERVIEW.md 第 38–39 行现行摘要须同步单仓可写边界与追加前核对现状原则");
  assert.ok(lines[37].indexOf("单仓可写边界优先于功能归类") < lines[37].indexOf("默认每会话聚焦一项"), "OVERVIEW 现行摘要须将首要原则写在同仓合并规则之前");
});
