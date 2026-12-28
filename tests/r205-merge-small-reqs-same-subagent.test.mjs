import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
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
  "在labels.requirement写逗号分隔多项，若需求工具支持则标同一batch关联并各自保留独立验收条目，已有负责会话仍在开发阶段时直接追加要求";
const MERGE_EXCEPTIONS_TEXT =
  "仅三类例外不硬合并：①跨仓库或互不相干模块仍分派不同子会话跨机并行；②前一个需求已进入终审/发版临界点时不中途加塞，待当前趟收尾后承接；③大需求不与紧急小修复混批，避免大需求拖死小修复上线。";
const NEW_RELEASE_TEXT =
  "无关联的独立小需求或同批合并的同仓小需求过审后立即发版并逐条关闭，不等其他无关需求或大需求。";
const RETIRED_ABSOLUTE = "每会话只做一项";
const RETIRED_RELEASE = "独立小需求过审后立即单独发版，不等其他需求";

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
    assert.ok(ruleLine.includes("已有负责会话仍在开发阶段时直接追加要求"), "已有负责会话仍在开发阶段时直接追加要求");
  }
});

test("R205-02 仅三类例外不硬合并：跨仓库/互不相干模块跨机并行、终审/发版临界点不中途加塞待收尾承接、大需求不与紧急小修复混批", () => {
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
    assert.ok(exceptions.includes("前一个需求已进入终审/发版临界点时不中途加塞，待当前趟收尾后承接"), "例外二：终审/发版临界不中途加塞，收尾后承接");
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
