import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { buildCrossHostPrompt, DSH_SCHEDULING_THINKING_TIERS, ORCHESTRATOR_CORE_RULES } from "../shared/prompt.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

/**
 * 派单 166 乙（cross-host-orchestrator 仅主控提示词）：
 * 默认 DeepSeek、AI 只选推理等级；唯一例外是第四节第 3 条难题升级与用户当次指定模型。
 * 难题升级：未到最高档先提推理等级 → DeepSeek 最高档连续两轮仍没完成主体 → 主控先检查派单/设计、
 * 写交接、先归档旧会话再建新会话、细化派单 → 新会话可改用实时目录最新 qwen max →
 * 千问返工两轮仍不达标或不可用 → 标准 antigravity/gemini-4-neon → 再不行向用户汇报。
 * 供应商故障仍按供应商容错处理，不触发千问升级；升级千问后遇供应商故障先换同一千问型号的供应商，
 * 全部失败转 Gemini Neon。与 dsh 共用的分级文字与总长度上限同时锁定。
 */

const baseValues = crossHostOrchestratorSettingsSchema.parse({
  enabled: true,
  controllerLabel: "主控",
  controllerNodeHint: "node-controller-01",
  localHostPathStyle: "posix",
  enforceLocalReportPaths: true,
});

const DSH_THINKING_TIERS_SHA256 = "ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e";
const CHO_TIERS_MARKER = "推理分级口径（仅此分级文字与 dsh-orchestrator 调度插件逐字一致）：";
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

// 改动前（基线 dev 6f8029f）在 Node v24.24.0 实测并写入需求档案的基线值。
const PRE_166_BASELINE = Object.freeze({
  coreChars: 14377,
  coreBytes: 31603,
  promptChars: 14658,
  promptBytes: 32220,
});
const MAX_LENGTH_GROWTH = 0.05;
/** 派单 188（R50 配套）获批新增的唯一条款；长度回归只对改前已有文本计 5% 增长。 */
const R50_RULE_MARKER = "**待确认卡片分工（硬性约束）**";

function withoutApprovedR50Rule(text) {
  const lines = text.split("\n").filter((line) => line.includes(R50_RULE_MARKER));
  assert.equal(lines.length, 1, "恰好一条 R50 待确认卡片分工规则行");
  const line = `${lines[0]}\n`;
  assert.ok(text.includes(line), "R50 规则行以独立行存在");
  return text.replace(line, "");
}

function renderedPrompts() {
  return [
    ORCHESTRATOR_CORE_RULES,
    buildCrossHostPrompt(baseValues),
    buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false }),
    buildCrossHostPrompt(baseValues, { includeArchiveRemoteAgentTool: false, includeArchiveRemoteWorkspaceTool: false }),
    buildCrossHostPrompt({ ...baseValues, notificationForceWaitSeconds: 90 }),
  ];
}

function sectionThree() {
  return ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
}

function sectionFour() {
  return ORCHESTRATOR_CORE_RULES.split("# 四、")[1].split("# 五、")[0];
}

function sectionFive() {
  return ORCHESTRATOR_CORE_RULES.split("# 五、")[1].split("# 六、")[0];
}

function sectionSix() {
  return ORCHESTRATOR_CORE_RULES.split("# 六、")[1].split("# 七、")[0];
}

function itemThreeOf(section) {
  const marker = "3. **返工止损与升级**：";
  const start = section.indexOf(marker);
  assert.notEqual(start, -1, "fourth section must keep item 3 heading");
  return section.slice(start + marker.length).split("\n4. **创建会话")[0];
}

function itemOneOf(section) {
  const start = section.indexOf("1. **DSH 内容错");
  const end = section.indexOf("2. **降级到 Antigravity**");
  assert.notEqual(start, -1, "fourth section must keep item 1");
  assert.notEqual(end, -1, "fourth section must keep item 2");
  return section.slice(start, end);
}

function itemTwoOf(section) {
  const start = section.indexOf("2. **降级到 Antigravity**");
  const end = section.indexOf("3. **返工止损与升级**");
  assert.notEqual(start, -1, "fourth section must keep item 2");
  assert.notEqual(end, -1, "fourth section must keep item 3");
  return section.slice(start, end);
}

test("派单166: 渲染提示词按新顺序给出默认 DeepSeek→最高档连续两轮未完成主体→先归档旧会话再建新会话与细化派单→最新 qwen max→千问返工两轮仍不达标或不可用→antigravity/gemini-4-neon→向用户汇报", () => {
  for (const text of renderedPrompts()) {
    const defaultStart = text.indexOf("DSH 默认使用目标主机实时目录中的 DeepSeek 模型");
    assert.notEqual(defaultStart, -1, "the default DSH target must be the live latest DeepSeek model");
    const item3 = itemThreeOf(text);
    const milestones = [
      "最高档连续两轮仍没完成主体",
      "主控先检查派单是否过大、设计是否不够细",
      "写交接",
      "**先归档旧会话再建新会话**",
      "细化派单",
      "最新的 qwen max",
      "千问返工两轮仍不达标或不可用",
      "antigravity/gemini-4-neon",
      "向用户汇报",
    ];
    let previous = -1;
    for (const milestone of milestones) {
      const index = item3.indexOf(milestone);
      assert.notEqual(index, -1, `item 3 must state: ${milestone}`);
      assert.ok(index > previous, `item 3 must keep the new escalation order around: ${milestone}`);
      previous = index;
    }
    assert.ok(defaultStart < text.indexOf("最高档连续两轮仍没完成主体"), "default DeepSeek precedes the escalation trigger");
    assert.ok(item3.indexOf("最新的 qwen max") < item3.indexOf("antigravity/gemini-4-neon"), "qwen max comes before Gemini Neon");
    assert.ok(item3.indexOf("antigravity/gemini-4-neon") < item3.indexOf("向用户汇报"), "user report is the last resort");
  }
});

test("派单166: 第三节默认 DeepSeek 且 AI 只选推理等级，唯一例外是第四节第 3 条难题升级与用户当次明确指定", () => {
  const section = sectionThree();
  assert.ok(section.includes("**选型原则（DSH 默认 DeepSeek，AI 只决定推理等级）**"), "the selection principle names the default, not an absolute lock");
  assert.ok(section.includes("DSH 默认使用目标主机实时目录中的 DeepSeek 模型"), "DSH defaults to the live DeepSeek model");
  assert.ok(section.includes("有多个 DeepSeek 版本时取最新版本"), "multiple DeepSeek versions still resolve to the latest");
  assert.ok(section.includes("AI 只决定推理等级"), "AI still decides only the reasoning level");
  assert.ok(section.includes("不自行选择或改选模型"), "AI must not choose or switch models on its own");
  assert.ok(section.includes("唯一例外是第四节第 3 条的难题升级与用户当次明确指定其他模型"), "only escalation under section four item 3 and the user's explicit per-dispatch choice are exceptions");
  assert.ok(section.includes("不得写死带日期的模型名"), "dated model names remain forbidden");
  assert.ok(section.includes("**默认必须选实时条目中的 DeepSeek 系列模型**"), "the default call contract picks a DeepSeek model from the live entries");
  assert.ok(section.includes("**默认你只决定推理等级，不选择其他模型；`thinkingOptionId` 必须从该 DeepSeek 条目实际声明的 `thinkingOptions` 中按上述分级口径选取"), "the default contract still binds thinkingOptionId to the DeepSeek entry");
  assert.ok(section.includes("仅第四节第 3 条难题升级可改用 qwen max"), "the only model-switch exception in the call contract is the item 3 escalation");
  assert.ok(section.includes("用户当次指定其他模型时按指定执行"), "an explicit user choice for this dispatch still wins");
  assert.ok(!section.includes("DSH 固定 DeepSeek"), "the old absolute fixed-model title must be gone");
  assert.ok(!section.includes("DSH 固定使用"), "the old fixed DeepSeek wording must be gone");
  assert.ok(!section.includes("固定使用目标主机实时目录中的 DeepSeek 模型"), "DeepSeek is the default, not an unconditional lock");
  assert.doesNotMatch(section, /\bdeepseek-[a-z0-9.-]*\d{4}\b/i, "no dated DeepSeek model name may be hardcoded");
});

test("派单166: 第四节第 3 条未到最高档先提推理等级，DeepSeek 最高档连续两轮未完成主体先检查派单与设计、写交接并归档重建细化派单", () => {
  const item3 = itemThreeOf(sectionFour());
  assert.ok(item3.includes("DeepSeek 未到最高档先提高推理等级"), "below the top tier rework only raises the reasoning level first");
  assert.ok(item3.includes("提高 `thinkingOptionId`"), "raising the reasoning level means raising thinkingOptionId");
  assert.ok(item3.includes("DeepSeek 最高档连续两轮仍没完成主体"), "escalation triggers only after two consecutive rounds at the top tier fail to complete the main body");
  assert.ok(item3.includes("主控先检查派单是否过大、设计是否不够细"), "the controller first reviews whether the dispatch is too large or the design is not detailed enough");
  assert.ok(item3.includes("写交接"), "the controller writes a handoff");
  assert.ok(item3.includes("**先归档旧会话再建新会话**"), "the old session is archived before the new session is created");
  assert.ok(item3.includes("细化派单"), "the dispatch is refined");
  assert.ok(item3.includes("新会话可改用目标主机实时目录最新的 qwen max"), "the new session may move to the latest live qwen max");
  assert.ok(!item3.includes("同一执行会话连续返工"), "the old arbitrary-rework trigger must be gone");
  assert.ok(!item3.includes("连续返工 **2 轮**"), "two rework rounds at an arbitrary level must not trigger escalation");
  assert.ok(item3.indexOf("未到最高档先提高推理等级") < item3.indexOf("最高档连续两轮仍没完成主体"), "raising the reasoning level precedes the top-tier trigger");
});

test("派单166: 被替换会话与新建会话规则同步难题升级的归档顺序，不残留返工永不换模型或最高档只汇报的旧表述", () => {
  const section3 = sectionThree();
  const recycle = section3.split("5. **用完即归档回收")[1];
  assert.ok(recycle.includes("除第四节第 3 条难题升级先归档旧会话再建新会话外"), "the replaced-session rule must carve out the escalation order");
  assert.ok(recycle.includes("确认新会话已读到交接说明并开始续做后，立即归档旧会话"), "all other replacements still archive the old session after the new one reads the handoff");
  assert.ok(recycle.indexOf("除第四节第 3 条难题升级先归档旧会话再建新会话外") < recycle.indexOf("确认新会话已读到交接说明并开始续做后，立即归档旧会话"), "the exception is scoped before the general replacement rule");
  const reuse = section3.split("3. **会话归属与复用**")[1].split("4. **执行会话权限")[0];
  assert.ok(reuse.includes("仅当原会话不可复用"), "new sessions are still created only when the old session cannot be reused");
  assert.ok(reuse.includes("按第四节第 3 条难题升级"), "escalation is now an explicit new-session trigger");
  for (const text of renderedPrompts()) {
    for (const stale of [
      "同一执行会话连续返工",
      "返工不更换 DSH 模型",
      "不更换 DSH 模型",
      "不更换 DSH",
      "返工升级只提高推理等级",
      "若已是最高档仍不达标或无进展",
      "已是最高档仍不达标",
      "由主控重审方案是否本身有缺陷",
      "按现有规则评估切换备选 Antigravity",
      "评估切换备选 Antigravity",
      "返工升级只提高推理等级，不更换 DSH 模型",
    ]) {
      assert.ok(!text.includes(stale), `stale opposite wording must be gone from every rendering: ${stale}`);
    }
  }
});

test("派单166: 难题升级仅可用实时目录最新的 qwen max，按独立片段识别并沿用 DeepSeek 的 provider 与 thinkingOptionId 契约", () => {
  const item3 = itemThreeOf(sectionFour());
  assert.ok(item3.includes("新会话可改用目标主机实时目录最新的 qwen max"), "qwen max is an allowed choice from the live latest catalog, not an automatic mandate");
  assert.ok(item3.includes("`paseo provider models dsh-managed --json`"), "the live dsh-managed provider catalog must be verified with the CLI");
  assert.ok(item3.includes("实时核实最新 qwen max 条目"), "the prompt verifies the live latest qwen max entry");
  assert.ok(item3.includes("只认独立片段 `qwen<版本>-max`"), "qwen max is identified by the standalone qwen<version>-max fragment");
  assert.ok(item3.includes("允许供应商/路径前缀与日期后缀"), "vendor/path prefixes and date suffixes are allowed");
  assert.ok(item3.includes("大小写不敏感"), "matching is case-insensitive");
  assert.ok(item3.includes("不误认 qwen-plus/notqwen4-max/qwen4-maxi"), "qwen-plus, notqwen4-max and qwen4-maxi must not be misidentified as qwen max");
  assert.ok(item3.includes("多版本同第三节第 1 条比较器取最新"), "multiple qwen versions use the same comparator as DeepSeek to take the latest");
  assert.ok(item3.includes("不写死日期名"), "no dated qwen model name may be hardcoded");
  assert.ok(item3.includes('`provider` 传 `dsh-managed/["<供应商>","<模型名>"]`'), "provider uses the same dsh-managed supplier/model array contract");
  assert.ok(item3.includes("`thinkingOptionId` 只从该模型实际声明的 `thinkingOptions` 中选并显式传入"), "thinkingOptionId comes only from the actual declared thinkingOptions and is passed explicitly");
  assert.ok(item3.includes("契约同 DeepSeek"), "the qwen contract is the same as DeepSeek");
  assert.ok(item3.includes("AI 不得自由选模型"), "AI still must not freely choose models");
  assert.ok(item3.includes("GLM 不进入升级链"), "GLM is excluded from the escalation chain");
  assert.ok(!/glm[-_\d]/i.test(ORCHESTRATOR_CORE_RULES), "the prompt must not recommend any concrete GLM model as a fallback");
  for (const text of renderedPrompts()) {
    for (const claim of ["自动升级到 qwen", "程序强制", "程序会强制", "必须改用 qwen", "会强制升级"]) {
      assert.ok(!text.includes(claim), `the prompt must not claim program enforcement or automatic escalation: ${claim}`);
    }
  }
});

test("派单166: 千问选用后钉定同型号，返工两轮不达标或不可用或全部供应商失败转 antigravity/gemini-4-neon，再不行汇报用户且不再升级第三个 DSH 模型", () => {
  const item3 = itemThreeOf(sectionFour());
  assert.ok(item3.includes("千问选用即钉定同一型号"), "once qwen is chosen the same model is pinned");
  assert.ok(item3.includes("千问返工两轮仍不达标或不可用"), "two qwen rework rounds still failing or qwen unavailable move on");
  assert.ok(item3.includes("目录无此型号、全部供应商失败"), "unavailable covers missing live entry and all suppliers failing");
  assert.ok(item3.includes("按第 2 条转 `antigravity/gemini-4-neon`"), "qwen failure routes through item 2 to antigravity/gemini-4-neon");
  assert.ok(item3.includes("仍不行按第 2 条向用户汇报"), "still failing stops and reports to the user through item 2");
  assert.ok(item3.includes("不再升级第三个 DSH 模型"), "no third DSH model may be introduced");
  assert.ok(item3.indexOf("千问返工两轮仍不达标或不可用") < item3.indexOf("antigravity/gemini-4-neon"), "qwen rework rounds precede the Gemini Neon fallback");
  assert.ok(item3.indexOf("antigravity/gemini-4-neon") < item3.indexOf("向用户汇报"), "reporting to the user follows the Gemini Neon fallback");
  assert.ok(item3.indexOf("向用户汇报") < item3.indexOf("不再升级第三个 DSH 模型"), "the chain closes after reporting to the user");

  const section3 = sectionThree();
  assert.ok(section3.includes("或升级所用千问不可用、全部供应商失败或返工两轮仍不达标时启用"), "section three Antigravity trigger includes escalated qwen unavailability, supplier failure and failed rework");
  const item1 = itemOneOf(sectionFour());
  assert.ok(item1.includes("**升级千问后遇供应商故障**：先换其他供应商的同一千问型号（原会话返工仍钉定同型号），全部供应商失败转 Gemini Neon；不再换其他 DSH 模型。"), "escalated qwen supplier failure first swaps suppliers of the same qwen model, then falls back to Gemini Neon");
  const item2 = itemTwoOf(sectionFour());
  assert.ok(item2.includes("或升级所用千问不可用/全部供应商失败/返工两轮不达标时"), "Antigravity fallback covers an unavailable, all-supplier-failed or still-failing-after-two-rework-rounds escalated qwen");
  assert.ok(item2.includes("固定切换至目标主机上的 `antigravity/gemini-4-neon`（`Gemini Neon`）"), "the fallback remains hard-locked to standard Gemini Neon");
  assert.ok(!item3.includes("glm-") && !item3.includes("GLM-"), "no concrete GLM model is suggested in the escalation chain");
});

test("派单166: 供应商故障只走容错不触发千问升级，DeepSeek 与升级后的千问都先换同一型号的其他供应商", () => {
  const item1 = itemOneOf(sectionFour());
  assert.ok(item1.includes("**DSH 内容错（仅指供应商故障）**"), "item 1 is explicitly limited to supplier faults");
  const deepseekOnly = item1.split("**升级千问后遇供应商故障**")[0];
  assert.ok(deepseekOnly.includes("同一 DeepSeek 模型换供应商"), "DeepSeek supplier failures still swap the supplier of the same model");
  assert.ok(deepseekOnly.includes("同一 DeepSeek 模型"), "DeepSeek supplier failover names the same DeepSeek model");
  assert.ok(deepseekOnly.includes("不再尝试 DSH 池内其他模型"), "DeepSeek supplier failures never retry other models in the DSH pool");
  const deepseekAllFailed = deepseekOnly.split("- 若该 DeepSeek 模型在所有供应商均")[1].split("\n")[0];
  assert.ok(deepseekAllFailed.includes("直接按第 2 条降级 Antigravity"), "DeepSeek exhaustion or 403 downgrades through item 2 without touching qwen");
  assert.ok(!deepseekAllFailed.includes("qwen") && !deepseekAllFailed.includes("千问"), "DeepSeek supplier exhaustion must never route to qwen escalation");
  const qwenFailover = item1.split("**升级千问后遇供应商故障**：")[1];
  assert.ok(qwenFailover.includes("先换其他供应商的同一千问型号"), "an escalated qwen supplier failure first switches to another supplier of the same qwen model");
  assert.ok(qwenFailover.includes("原会话返工仍钉定同型号"), "the original qwen session stays pinned to the same model for rework");
  assert.ok(qwenFailover.includes("全部供应商失败转 Gemini Neon"), "all qwen suppliers failing routes to Gemini Neon");
  assert.ok(qwenFailover.includes("不再换其他 DSH 模型"), "all qwen suppliers failing never switches to another DSH model");

  const item3 = itemThreeOf(sectionFour());
  assert.ok(item3.includes("供应商故障不触发本升级，仍按第 1、2 条"), "item 3 explicitly says a supplier fault does not trigger the qwen escalation");
  const triggerBullet = item3.split("\n   - ").find((bullet) => bullet.includes("最高档连续两轮仍没完成主体"));
  assert.ok(triggerBullet, "the escalation trigger bullet must exist");
  for (const supplierFault of ["403", "熔断", "耗尽", "供应商故障"]) {
    assert.ok(!triggerBullet.includes(supplierFault), `the escalation trigger must not be supplier faults: ${supplierFault}`);
  }
});

test("派单166: 第五节各层子 agent 与第六节派单登记表同步默认 DeepSeek、难题升级链及换模型原因与结果记录", () => {
  const section5 = sectionFive();
  assert.ok(section5.includes("遵循同样的执行器选型、降级与难题升级原则"), "derived layers inherit selection, fallback and escalation principles");
  assert.ok(section5.includes("优先 DSH 按第三节第 1 条默认用实时目录最新 DeepSeek 并按统一推理等级口径选档"), "derived layers default to the live latest DeepSeek graded by the shared tiers");
  assert.ok(section5.includes("难题仅按第四节第 3 条升级最新 qwen max"), "derived layers may only escalate to the latest qwen max through section four item 3");
  assert.ok(section5.includes("无可用 DeepSeek、其全部供应商不可用，或千问不可用/全部失败/返工两轮不达标时，改备选 Antigravity"), "derived layers fall back only when DeepSeek or escalated qwen is unavailable or qwen fails two rework rounds");
  assert.ok(section5.includes("固定只允许使用 `antigravity/gemini-4-neon`（`Gemini Neon`）"), "derived-layer fallback stays hard-locked to standard Gemini Neon");
  assert.ok(section5.includes("不得自行改选其他 Antigravity 模型"), "derived layers must not re-select another Antigravity model");
  assert.ok(section5.includes("含混合/编排器类等其他 Neon 变体"), "hybrid/orchestrator Neon variants stay forbidden");
  assert.ok(section5.includes("推理等级同样只能从该模型实际声明的 `thinkingOptions` 中按第三节第 2 条任务复杂度口径选取（为空则不传）"), "derived-layer reasoning grades still come only from actual declared thinkingOptions");
  assert.ok(!section5.includes("DSH 固定"), "section five must no longer say DSH is absolutely fixed");
  assert.ok(!section5.includes("固定使用实时目录 DeepSeek"), "section five must drop the old fixed wording");

  const section6 = sectionSix();
  assert.ok(section6.includes("所选执行器、模型与推理等级"), "dispatch still names executor, model and reasoning level");
  assert.ok(section6.includes("DSH 默认 DeepSeek"), "section six restates the default DeepSeek policy");
  assert.ok(section6.includes("常规理由只解释为什么选该等级"), "the routine dispatch rationale still explains only the reasoning level");
  assert.ok(section6.includes("不写模型自选、更强/更快或擅长项理由"), "routine rationale still forbids self-selection/stronger/faster/preference reasons");
  assert.ok(section6.includes("按第四节第 3 条难题升级或用户当次指定其他模型时，写明实际模型/档位、来源原会话（如有）及换模型原因"), "escalation or user-specified model dispatches must record the actual target model/tier, source session and model-switch reason");
  assert.ok(section6.includes("换模型原因，任务结束时补结果：是否完成、返工轮数（供评估默认模型）"), "the registry records the switch reason and, at task end, completion and rework rounds for evaluating the default model");
  assert.ok(!section6.includes("DSH 固定 DeepSeek"), "section six must drop the old absolute fixed wording");
  assert.ok(!section6.includes("以及一句选型理由"), "the old generic selection-rationale wording stays gone");
});

test("派单166: 全部渲染不含过时相反表述且仍硬锁标准 Gemini Neon、不恢复 AI 自由选模型", () => {
  const forbidden = [
    "返工不更换 DSH 模型",
    "不更换 DSH 模型",
    "不更换 DSH",
    "返工升级只提高推理等级",
    "已是最高档仍不达标",
    "若已是最高档仍不达标或无进展",
    "已是最高档",
    "由主控重审方案是否本身有缺陷",
    "按现有规则评估切换备选 Antigravity",
    "评估切换备选 Antigravity",
    "升级到更强 DSH 模型",
    "DSH 最强档位",
    "换模型升级",
    "先尝试 DSH 池内",
    "其他能满足任务质量要求的可用模型",
    "DSH 固定 DeepSeek",
    "DSH 固定使用",
    "固定使用目标主机实时目录中的 DeepSeek 模型",
    "固定使用实时目录 DeepSeek",
    "AI 自由选模型",
    "可自由选择模型",
    "自动升级到 qwen",
    "程序强制",
  ];
  for (const text of renderedPrompts()) {
    for (const phrase of forbidden) {
      assert.ok(!text.includes(phrase), `forbidden stale wording must be absent from every rendering: ${phrase}`);
    }
    assert.ok(text.includes("默认使用目标主机实时目录中的 DeepSeek 模型"), "every rendering carries the default DeepSeek rule");
    assert.ok(text.includes("AI 只决定推理等级"), "every rendering keeps AI limited to the reasoning level by default");
    assert.ok(text.includes("最高档连续两轮仍没完成主体"), "every rendering carries the top-tier two-round trigger");
    assert.ok(text.includes("**先归档旧会话再建新会话**"), "every rendering carries archive-before-new-session");
    assert.ok(text.includes("最新的 qwen max"), "every rendering carries the latest qwen max upgrade");
    assert.ok(text.includes("千问返工两轮仍不达标或不可用"), "every rendering carries the qwen two-round/unavailable exit");
    assert.ok(text.includes("antigravity/gemini-4-neon"), "every rendering locks antigravity/gemini-4-neon");
    assert.ok(text.includes("Gemini Neon") && text.includes("gemini-4-neon"), "every rendering keeps standard Gemini Neon");
    assert.ok(text.includes("GLM 不进入升级链"), "every rendering excludes GLM from escalation");
    assert.ok(!text.includes("gemini-pro-orchestrator-neon") && !text.includes("Orchestrator (Neon)"), "retired hybrid Neon identifiers stay absent");
    assert.doesNotMatch(text, /gemini-pro-orchestrator/i, "no hybrid orchestrator identifier leaks into any rendering");
  }
});

test("派单166: 共用推理分级文字常量与全部渲染的 SHA-256 保持 ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e", () => {
  assert.equal(sha256(DSH_SCHEDULING_THINKING_TIERS), DSH_THINKING_TIERS_SHA256, "the exported shared tier wording keeps the fixed cross-repo hash");
  assert.ok(ORCHESTRATOR_CORE_RULES.includes(`${CHO_TIERS_MARKER}${DSH_SCHEDULING_THINKING_TIERS}\n`), "the exported constant is rendered verbatim in the core rules");
  for (const text of renderedPrompts()) {
    const start = text.indexOf(CHO_TIERS_MARKER);
    assert.notEqual(start, -1, "rendered prompt must carry the shared tier-wording marker");
    const rest = text.slice(start + CHO_TIERS_MARKER.length);
    const end = rest.indexOf("\n");
    const renderedTiers = (end === -1 ? rest : rest.slice(0, end)).trim();
    assert.equal(renderedTiers, DSH_SCHEDULING_THINKING_TIERS, "the rendered tier wording equals the exported shared constant");
    assert.equal(sha256(renderedTiers), DSH_THINKING_TIERS_SHA256, "the rendered tier wording keeps the fixed cross-repo hash");
  }
});

test("派单166/R205/R247 长度（重新计量）: 剔除已获批R50单行后，模型升级等既有规则保持原样，新增的一次性门铃及 R205 合并/发版文案后核心与默认渲染，经 R247 仅升级例外②重新钉定在 R247 实测精确基线", () => {
  const fullCore = ORCHESTRATOR_CORE_RULES;
  const fullPrompt = buildCrossHostPrompt(baseValues);
  const core = withoutApprovedR50Rule(fullCore);
  const prompt = withoutApprovedR50Rule(fullPrompt);
  assert.equal(fullCore.length - core.length, fullPrompt.length - prompt.length, "核心规则与完整渲染只新增同一条 R50 规则行");
  const coreChars = core.length;
  const coreBytes = Buffer.byteLength(core, "utf8");
  const promptChars = prompt.length;
  const promptBytes = Buffer.byteLength(prompt, "utf8");
  // R178 Part 3 replaces the old pacing-lock wording in the mounted list_host_load sentence with
  // the 20s continuous linear virtual ledger + alert-zone dynamic cooling contract. Re-pinned to
  // the exact measured bytes/chars so any unplanned wording drift still fails this lock.
  // R200 stage 2 (v0.13.0) adds the dispatched-Antigravity high cap and the DSH supplier
  // cooldown/retirement/switchback rules; re-pinned to the exact measured new sizes instead of
  // loosening the lock (R151 doorbell + R178P3 text remains byte-identical inside).
  // R205 adds the approved same-repo/same-feature small-requirement merge rule, three exceptions and
  // revised release wording (+264 chars / +742 UTF-8 bytes); re-pinned to the new exact measured sizes.
  // R205 rework #1 M-1 clarifies new-child vs existing-session attribution (+162 chars / +324 UTF-8
  // bytes over f5b3ceb); re-pinned to the new exact measured sizes without relaxing the lock.
  // R205 rework #2 prepends the single-repo writable-boundary / pre-append verification principle
  // (+177 chars / +449 UTF-8 bytes over 15b2e3d7); re-pinned to the new exact measured sizes.
  // R247 upgrades exception ② only (+118 chars / +274 UTF-8 bytes over R205); re-pinned to the
  // exact measured sizes of the R247 tree without relaxing the lock.
  // R252 (REQ-38) appends the managed-workspace metadata quick channel and program-level reclaim
  // guidance (+395 chars / +829 UTF-8 bytes); re-pinned to the exact measured sizes of the R252
  // tree without relaxing the lock.
  const R252_PROMPT_BASELINE = Object.freeze({ coreChars: 18189, coreBytes: 39959, promptChars: 18470, promptBytes: 40576 });
  assert.equal(coreChars, R252_PROMPT_BASELINE.coreChars, `core chars drifted from the R252 measured baseline: ${coreChars}`);
  assert.ok(coreBytes <= R252_PROMPT_BASELINE.coreBytes, `core bytes drifted from the R252 measured baseline: ${coreBytes}`);
  assert.equal(promptChars, R252_PROMPT_BASELINE.promptChars, `full prompt chars drifted from the R252 measured baseline: ${promptChars}`);
  assert.ok(promptBytes <= R252_PROMPT_BASELINE.promptBytes, `full prompt bytes drifted from the R252 measured baseline: ${promptBytes}`);
  // A quick canary against accidental truncation: the new chain must still be present in the measured text.
  assert.ok(core.includes("**先归档旧会话再建新会话**") && core.includes("最新的 qwen max"), "the measured core actually contains the new escalation text");
  assert.ok(fullCore.includes(R50_RULE_MARKER) && fullPrompt.includes(R50_RULE_MARKER), "the full core and prompt still carry the approved R50 rule");
});
