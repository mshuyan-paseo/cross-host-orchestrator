import assert from "node:assert/strict";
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
 * R247（cross-host-orchestrator v0.14.2 前置功能分支）：与 session-workbench（R245）及工作区
 * AGENTS.md 三端统一「同仓终审/发版临界点时，不加塞原发布流，但有空机立即开独立克隆/worktree
 * + 新分支并行开工下一批；严禁为单纯等发版/上线挂 blockedBy 干等」契约。
 *
 * 本文件先在未改 shared/prompt.ts 的 v0.14.1 基线上落红，再以最小外科改动仅升级例外②。
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const baseValues = crossHostOrchestratorSettingsSchema.parse({
  enabled: true,
  controllerLabel: "主控",
  controllerNodeHint: "node-controller-01",
  localHostPathStyle: "posix",
  enforceLocalReportPaths: true,
});

const MERGE_DEFAULT_TEXT = "默认每会话聚焦一项";
const EXCEPTIONS_PREFIX = "仅三类例外不硬合并：";
const EXCEPTION_1_TEXT = "①跨仓库或互不相干模块仍分派不同子会话跨机并行；";
const OLD_EXCEPTION_2_TEXT = "②前一个需求已进入终审/发版临界点时不中途加塞，待当前趟收尾后承接；";
const NEW_EXCEPTION_2_TEXT =
  "②前一个需求已进入终审/发版临界点时不中途加塞进原发布流，但有空闲主机时应立即基于已过审提交在独立克隆/worktree+新分支并行开工下一批（用新batch区分，合入前对齐最新main），严禁为单纯等前批终审/发版/上线挂blockedBy干等（blockedBy仅限已查代码的真实文件/接口强依赖）；";
const EXCEPTION_3_TEXT = "③大需求不与紧急小修复混批，避免大需求拖死小修复上线。";
const R247_EXCEPTIONS_TEXT = `${EXCEPTIONS_PREFIX}${EXCEPTION_1_TEXT}${NEW_EXCEPTION_2_TEXT}${EXCEPTION_3_TEXT}`;
const RETIRED_WAIT_COPY = "待当前趟收尾后承接";
const REQUIRED_NEW_CLAUSES = [
  "不中途加塞进原发布流",
  "但有空闲主机时应立即基于已过审提交在独立克隆/worktree+新分支并行开工下一批",
  "用新batch区分，合入前对齐最新main",
  "严禁为单纯等前批终审/发版/上线挂blockedBy干等",
  "blockedBy仅限已查代码的真实文件/接口强依赖",
];
const RELEASE_TEXT =
  "无关联的独立小需求或同批合并的同仓小需求过审后立即发版并逐条关闭，不等其他无关需求或大需求。";

const TEST_TITLES = {
  prompt: "R247-01 例外②升级：终审/发版临界点不中途加塞进原发布流，有空闲主机立即基于已过审提交开独立克隆/worktree+新分支并行开工下一批，严禁为单纯等前批终审/发版/上线挂blockedBy干等",
  boundary:
    "R247-02 外科边界：仅升级例外②，三类例外结构、①③原文及既有单仓可写边界/合并归属/发版口径/工具门控零回退",
  docs: "R247-03 文档同步：OVERVIEW 现行摘要同步 R247 新例外②且不含 Unreleased，REQUIREMENTS 追加 REQ-36 与精准测试绑定，CHANGELOG 在 Unreleased 下记录 R247",
};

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
    coreWithoutListHostLoad: renderOrchestratorCoreRules(formatForceWaitLabel(120), { includeListHostLoadTool: false }),
  };
}

function sectionThreeOf(text) {
  return text.split("# 三、")[1].split("# 四、")[0];
}

function ruleLineOf(text) {
  return sectionThreeOf(text)
    .split("\n")
    .find((line) => line.includes(MERGE_DEFAULT_TEXT)) ?? "";
}

function exceptionsTextOf(text) {
  const start = text.indexOf(EXCEPTIONS_PREFIX);
  assert.notEqual(start, -1, "缺少三类例外引导");
  const end = text.indexOf("。", start);
  assert.ok(end > start, "三类例外须以句号收束");
  return text.slice(start, end + 1);
}

function docLines(name) {
  return readFileSync(resolve(repoRoot, name), "utf8").replace(/\r\n/g, "\n").split("\n");
}

test("R247-01 例外②升级：终审/发版临界点不中途加塞进原发布流，有空闲主机立即基于已过审提交开独立克隆/worktree+新分支并行开工下一批，严禁为单纯等前批终审/发版/上线挂blockedBy干等", () => {
  assert.equal(RETIRED_WAIT_COPY.length > 0, true);
  for (const clause of REQUIRED_NEW_CLAUSES) {
    assert.ok(NEW_EXCEPTION_2_TEXT.includes(clause), `R247 批准文案必须包含要点：${clause}`);
  }
  for (const [label, text] of Object.entries(renderedPromptVariants())) {
    const exceptions = exceptionsTextOf(text);
    assert.equal(exceptions, R247_EXCEPTIONS_TEXT, `${label} 三类例外须逐字呈现 R247 升级后的例外②且 ①③ 原文不变`);
    assert.equal(text.split(NEW_EXCEPTION_2_TEXT).length - 1, 1, `${label} 新例外②全文恰出现一次`);
    assert.equal(exceptions.split("②").length - 1, 1, `${label} 例外②恰好一条`);
    assert.equal(exceptions.split("①").length - 1, 1, `${label} 例外①恰好一条`);
    assert.equal(exceptions.split("③").length - 1, 1, `${label} 例外③恰好一条`);
    assert.ok(!exceptions.includes("④"), `${label} 仅允许三类例外，不得增加第四类`);
    for (const clause of REQUIRED_NEW_CLAUSES) {
      assert.ok(exceptions.includes(clause), `${label} 新例外②缺少要点：${clause}`);
    }
    assert.ok(!text.includes(OLD_EXCEPTION_2_TEXT), `${label} 不得残留旧例外②全文`);
    assert.ok(!text.includes(RETIRED_WAIT_COPY), `${label} 不得残留易误导的旧等待口径：${RETIRED_WAIT_COPY}`);
    const ruleLine = ruleLineOf(text);
    assert.ok(ruleLine.length > 0, `${label} 缺少第三节并行派单/会话归属条`);
    assert.ok(ruleLine.trimStart().startsWith("- 远程/非 dsh-orchestrator：并行不限"), `${label} 规则仍原位落在第三节既有列表条内`);
    assert.ok(ruleLine.includes(NEW_EXCEPTION_2_TEXT), `${label} 新例外②须位于第三节第 3 条会话归属与复用规则内`);
    assert.equal(sectionThreeOf(text).split(EXCEPTIONS_PREFIX).length - 1, 1, `${label} 三类例外在第三节只声明一次`);
  }
});

test("R247-02 外科边界：仅升级例外②，三类例外结构、①③原文及既有单仓可写边界/合并归属/发版口径/工具门控零回退", () => {
  const preservedRuleSegments = [
    "需求与派单划分的首要原则：单仓可写边界优先于功能归类——1条需求只归属单个代码仓（单area），严禁把跨仓库改造合并成单条需求以防双会话同时写同一仓库互相覆盖；向同仓已有开发中负责会话追加新需求前，须先核对现状：需求工具返回的sameArea（status/assignees）或功能登记表FEATURES.md，确认该同仓负责会话未进入终审/发版临界。",
    "默认每会话聚焦一项，但同一主会话派发的同一仓库/同一功能的多个小需求（或紧密关联的中小需求）优先合并进同一个负责子会话，统一开发、测试、审查并同批发版：",
    "新建合并子会话时在create_agent的labels.requirement写逗号分隔多项，若需求工具支持assignees，则在需求上以assignees登记该会话完整agentId并标同一batch关联，各自保留独立验收条目；",
    "向开发中已有负责会话直接追加新需求时（复用send_agent_prompt不改labels）保持原会话旧标签不变，若需求工具支持assignees，则在对应需求上登记该会话完整agentId并用同一batch关联，无需求工具则在派单记录登记；",
  ];
  const preservedAfterExceptions = [
    "派单前比较设置中登记的全部在线目标主机余量，能分担就分担，不默认集中到一台",
    "有可独立推进的需求且某主机有余量，当轮就派给它",
    "跨机开发须从远端仓库取指定提交，在独立分支上开发并推送，禁止两台主机同时改同一分支",
    "大需求先设计再并行，质控不减",
    "派单须在labels写requirement=R编号（多项逗号）",
    "复用会话做另一条需求时旧标签不变，若需求工具支持assignees，改在需求上登记该会话完整agentId",
    "禁止自带全局锁",
    "重型套件只走测试调度器，超限即回报",
  ];
  for (const [label, text] of Object.entries(renderedPromptVariants())) {
    const exceptions = exceptionsTextOf(text);
    assert.ok(exceptions.startsWith(`${EXCEPTIONS_PREFIX}${EXCEPTION_1_TEXT}${NEW_EXCEPTION_2_TEXT}`), `${label} 例外①原文保留，仅例外②升级为新契约`);
    assert.ok(exceptions.endsWith(EXCEPTION_3_TEXT), `${label} 例外③原文与收束句号保留`);
    assert.ok(!exceptions.includes(OLD_EXCEPTION_2_TEXT), `${label} 三类例外块内不得残留旧例外②`);
    assert.ok(!exceptions.includes(RETIRED_WAIT_COPY), `${label} 三类例外块内不得残留“${RETIRED_WAIT_COPY}”`);
    const ruleLine = ruleLineOf(text);
    const exceptionsPos = ruleLine.indexOf(EXCEPTIONS_PREFIX);
    assert.ok(exceptionsPos > 0, `${label} 例外须位于并行派单条`);
    for (const segment of preservedRuleSegments) {
      const pos = ruleLine.indexOf(segment);
      assert.ok(pos > 0 && pos < exceptionsPos, `${label} 例外之前的既有规则须原文保留且顺序不变：${segment}`);
    }
    assert.ok(ruleLine.includes(R247_EXCEPTIONS_TEXT), `${label} 并行条须完整携带升级后的三类例外`);
    const afterPos = exceptionsPos + R247_EXCEPTIONS_TEXT.length;
    const tail = ruleLine.slice(afterPos);
    let previous = -1;
    for (const segment of preservedAfterExceptions) {
      const pos = tail.indexOf(segment);
      assert.ok(pos > previous, `${label} 例外之后的既有派单/归属/调度不变量须原文保留且顺序不变：${segment}`);
      previous = pos;
    }
    assert.ok(text.includes(RELEASE_TEXT), `${label} 既有 R205 发版口径须原文保留`);
    if (label === "withoutListHostLoad" || label === "coreWithoutListHostLoad") {
      assert.equal(text.includes("list_host_load"), false, `${label} 未挂载 list_host_load 时任何渲染都不得点名该工具`);
      assert.ok(tail.includes("派单前比较设置中登记的全部在线目标主机余量"), `${label} 未挂载时仍保留原余量比较规则`);
    } else {
      assert.ok(tail.includes("`list_host_load`"), `${label} 挂载版须保留 list_host_load 指引`);
      assert.ok(tail.includes("派单前先调用 `list_host_load` 查看各在线主机实时负载"), `${label} list_host_load 指引须紧随升级后的例外块`);
    }
  }
});

test("R247-03 文档同步：OVERVIEW 现行摘要同步 R247 新例外②且不含 Unreleased，REQUIREMENTS 追加 REQ-36 与精准测试绑定，CHANGELOG 在 Unreleased 下记录 R247", () => {
  const overview = readFileSync(resolve(repoRoot, "OVERVIEW.md"), "utf8").replace(/\r\n/g, "\n");
  const overviewLines = overview.split("\n");
  const summaryLines = overviewLines.slice(37, 39).join("\n");
  assert.ok(summaryLines.includes(NEW_EXCEPTION_2_TEXT), "OVERVIEW.md 第 38–39 行现行摘要须逐字同步 R247 新例外②");
  for (const clause of REQUIRED_NEW_CLAUSES) {
    assert.ok(summaryLines.includes(clause), `OVERVIEW 现行摘要缺少 R247 新口径：${clause}`);
  }
  assert.ok(!overview.includes(RETIRED_WAIT_COPY), `OVERVIEW.md 不得残留旧例外②等待口径：${RETIRED_WAIT_COPY}`);
  assert.equal(summaryLines.includes("Unreleased"), false, "OVERVIEW.md 第 38–39 行现行摘要不得出现 Unreleased 字样");
  assert.doesNotMatch(overview, /^#{2,3}[ \t]+Unreleased\b/im, "OVERVIEW.md 不得新增或保留 Unreleased 标题（版本历史唯一源在根 CHANGELOG.md）");

  const requirements = readFileSync(resolve(repoRoot, "REQUIREMENTS.md"), "utf8").replace(/\r\n/g, "\n");
  const heading = "### REQ-36：R247";
  const reqStart = requirements.indexOf(heading);
  assert.notEqual(reqStart, -1, "REQUIREMENTS.md 须追加 REQ-36 R247 条目");
  const rest = requirements.slice(reqStart + heading.length);
  const next = rest.search(/\n(?:### REQ-\d+：|## )/);
  const reqBlock = next === -1 ? rest : rest.slice(0, next);
  for (const required of [
    "- 状态：`active`",
    "- 验证级别：`auto`",
    NEW_EXCEPTION_2_TEXT,
    "`tests/r247-same-area-pipeline-contract.test.mjs`",
    "`tests/r205-merge-small-reqs-same-subagent.test.mjs`",
    "`tests/requirement-order-prompt.test.mjs`",
    TEST_TITLES.prompt,
    TEST_TITLES.boundary,
    TEST_TITLES.docs,
  ]) {
    assert.ok(reqBlock.includes(required), `REQ-36 缺少必需内容或精准测试绑定：${required}`);
  }
  const bindingRows = reqBlock.split("\n").filter((line) => line.trimStart().startsWith("- `tests/"));
  for (const title of Object.values(TEST_TITLES)) {
    assert.ok(
      bindingRows.some((row) => row.includes("tests/r247-same-area-pipeline-contract.test.mjs") && row.includes(title)),
      `REQ-36 自动化验证须存在指向 R247 测试的绑定行：${title}`,
    );
  }

  const changelog = readFileSync(resolve(repoRoot, "CHANGELOG.md"), "utf8").replace(/\r\n/g, "\n");
  // release.mjs promotes "## Unreleased" to "## v0.14.2（…）" in its temporary target tree before
  // running tests; accept either heading while still requiring the R247 records inside this section
  // and before the previous released section ## v0.14.1. A newer development `## Unreleased`
  // section may sit above the released `## v0.14.2` (R247) notes, so select the matching heading
  // whose own section actually carries the R247 record.
  let releaseNotesIndex = -1;
  let releaseNotesSection = null;
  for (const headingMatch of changelog.matchAll(/^## (?:Unreleased|v0\.14\.2(?:（[^）\r\n]+）)?)[ \t]*$/gm)) {
    const afterHeading = changelog.slice(headingMatch.index + headingMatch[0].length);
    const nextHeading = afterHeading.search(/^## /m);
    const section = nextHeading === -1 ? afterHeading : afterHeading.slice(0, nextHeading);
    if (section.includes("R247")) {
      releaseNotesIndex = headingMatch.index;
      releaseNotesSection = section;
      break;
    }
  }
  assert.ok(releaseNotesSection !== null, "CHANGELOG.md 须包含独立二级标题 ## Unreleased 或 ## v0.14.2（可带发布日期）并记录 R247");
  const priorReleaseIndex = changelog.search(/^## v0\.14\.1(?:[ \t（]|$)/m);
  assert.ok(priorReleaseIndex > releaseNotesIndex, "CHANGELOG.md 的 R247 发布记录标题须位于上一已发布版本 ## v0.14.1 之前");
  assert.ok(releaseNotesSection.includes("R247"), "CHANGELOG.md ## Unreleased 或 ## v0.14.2 段须记录 R247");
  assert.ok(releaseNotesSection.includes("不中途加塞进原发布流"), "CHANGELOG.md R247 记录须写明“不中途加塞进原发布流”");
  for (const clause of REQUIRED_NEW_CLAUSES) {
    assert.ok(releaseNotesSection.includes(clause), `CHANGELOG.md Unreleased|v0.14.2 R247 记录缺少要点：${clause}`);
  }
});
