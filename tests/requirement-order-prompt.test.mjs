import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCrossHostPrompt, ORCHESTRATOR_CORE_RULES } from "../shared/prompt.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

/**
 * 派单 169 乙（R66，基线 origin/main v0.7.3 7dd15d4）：跨主机派单并行与瓶颈规则。
 * 仅提示词改动：不设同时进行数量上限，有余量继续并行派发互不冲突任务；按需观察 CPU/内存/磁盘/模型额度，
 * 变慢先定位并解决瓶颈（换盘、分到其他主机），解决不了才减少并行；资源不够按需求清单顺序；
 * 大需求先定设计再并行，质量门禁不减少。删除/合并冲突旧句，提示词总长度不增加。
 *
 * 派单 231-丙（R88 配套）：同一并行派单条合并补充两点——派单 labels 写 requirement=R编号（多项逗号），
 * 禁止自带全局锁、重型套件只走测试调度器且超限即回报；压缩同条既有措辞抵消新增字数，
 * 条目含列表符号 "- " 仍为 151 字（不增不减），核心规则与基准渲染总字数不增加。
 *
 * 派单 240-C（R93）：并行派单条改写为清楚的完整句子，保留资源判断、每会话一项、调度器、
 * 禁止自带全局锁、大需求先设计等全部既有约束，并写明：有可独立推进的需求且某主机有余量时
 * 当轮就派到那台主机；不同主机优先分担只读审查、核查和实测；派单必须在 labels 写 requirement=R编号，
 * 复用会话做另一条需求时旧标签不会变，若需求工具支持 assignees，改在需求上登记该会话完整 agentId。
 * 新增文字全部由同文件既有措辞精简抵消：核心规则仍 15399 字符（字节 33766→33756）、
 * 基准渲染仍 15680 字符（字节 34429→34373 的 231-C 基线基础上再降 10），既有预算上限未调高，
 * 该条含 "- " 为 253 字符 / 643 UTF-8 字节。
 *
 * 派单 240-L 追加（R105）：并行派单条扩展为多机合理分担——派单前比较设置中登记的全部在线
 * 目标主机余量，能分担就分担、不默认集中到一台；开发、测试、审查、核查、实测只要能独立完成
 * 都可分担；跨机开发从远端仓库取指定提交、在独立分支上开发并推送、禁止两台主机同时改同一分支；
 * 依赖共享目录、专属环境或登录态的任务留在对应主机。不写死主机名，保留全部原约束；新增文字
 * 全部由同文件其他措辞等义精简抵消，核心/基准渲染仍 15399/15680 字符、33812/34429 字节。
 *
 * R205（v0.13.2 主控提示词改造）：用户明确批准以「默认每会话聚焦一项，但同仓/同功能多个小需求
 * （或紧密关联的中小需求）优先合并进同一个负责子会话统一开发、测试、审查并同批发版，仅三类例外
 * 不硬合并」取代绝对化「每会话只做一项」，并把验收发版改为「无关联独立小需求或同批合并的同仓
 * 小需求过审后立即发版并逐条关闭，不等其他无关需求或大需求」。这是显式新增契约，旧「字数/字节
 * 不增」钉值按 R205 实测精确基线重新校准，不删除总预算回归锁。返工 #1（M-1）把两条归属路径写清
 * （新建合并子会话写 labels.requirement 多项；向开发中已有负责会话追加保持旧标签不变并按需求登记
 * assignees）；返工 #2 在同条同仓合并规则前补齐需求与派单划分首要原则（单仓可写边界优先、严禁跨仓
 * 单条需求、追加前核对 sameArea/status/assignees 或 FEATURES.md），再 +177 字符/+449 字节。
 * 现行并行条含 "- " 648→1227 字符 / 1704→3147 字节，核心规则 17380→17983 字符 / 38101→39616 字节，
 * 基准渲染 17661→18264 字符 / 38718→40233 字节。
 *
 * R247（v0.14.2 前置功能分支，与 session-workbench R245 及工作区 AGENTS.md 三端统一）：
 * 仅将第三节第 3 条并行派单规则的例外②升级为「不中途加塞进原发布流，但有空闲主机时应立即
 * 基于已过审提交在独立克隆/worktree+新分支并行开工下一批（用新batch区分，合入前对齐最新main），
 * 严禁为单纯等前批终审/发版/上线挂blockedBy干等（blockedBy仅限已查代码的真实文件/接口强依赖）」；
 * 其余文字逐字不变。相对 R205 最终基线增量 +118 字符/+274 UTF-8 字节，全部来自例外②一处。
 * 按同一精确回归锁口径重钉实测值：并行条含 "- " 1345 字符/3421 字节，核心规则 18101/39890，
 * 基准渲染 18382/40507，剔 R50 后核心 17794/39130、基准渲染 18075/39747。
 */

const baseValues = crossHostOrchestratorSettingsSchema.parse({
  enabled: true,
  controllerLabel: "主控",
  controllerNodeHint: "node-controller-01",
  localHostPathStyle: "posix",
  enforceLocalReportPaths: true,
});
/** v0.7.3（7dd15d4）派单前实测：ORCHESTRATOR_CORE_RULES 与 base 渲染后提示词字符数。 */
const V073_CORE_CHARS = 15033;
const V073_RENDERED_CHARS = 15314;
/**
 * 派单 207-B（CHO-03/04）获批的提示词校正实测：把本机 DSH 边界与 0.22.4 审批口径写准，
 * 同时压缩第三节引言冗余措辞抵消新增字数。剔除 R50 单行后核心 15092 字符（较 v0.7.3 +59，
 * 仍低于派单 166 既有 5% 上限 15096 字符 / 33184 字节），渲染 15373 字符（+59）。
 */
const DISPATCH_207B_CORE_CHARS = 15092;
const DISPATCH_207B_RENDERED_CHARS = 15373;
const DISPATCH_207B_MAX_CORE_CHARS = 15096;
/**
 * 派单 231-丙（R88 配套）改前基线实测（仅改 shared/prompt.ts 并行派单条之前）：
 * 核心规则 15399 字符 / 33812 UTF-8 字节，基准渲染 15680 字符 / 34429 字节；
 * 该条含 "- " 151 字符 / 407 字节。改后同字数为 151 字符 / 361 字节，两条总字数均保持不变。
 */
// R151 requirement change: the injected prompt now carries the one-shot doorbell contract and the
// anti-misuse red line. Re-pinned to the exact measured sizes on the final R178 Part 3 tree
// (20s continuous linear virtual ledger + alert-zone dynamic cooling wording in the mounted rule).
// R200 stage 2 re-pinned to the exact measured sizes (delta = Antigravity high cap + DSH policy).
// R205 re-pins the exact measured sizes again (delta = approved same-repo/same-feature small-requirement
// merging rule + three exceptions + revised release wording; no unrelated assertion is relaxed).
// R205 rework #1 (M-1) re-pins once more after clarifying new-child vs existing-session attribution
// (+162 chars / +324 UTF-8 bytes over f5b3ceb; no other wording changed).
// R205 rework #2 prepends the single-repo writable-boundary / pre-append verification principle
// (+177 chars / +449 UTF-8 bytes over 15b2e3d7; existing content is preserved verbatim).
// R247 re-pins once more after upgrading exception ② only (+118 chars / +274 UTF-8 bytes over R205;
// every other character of the approved prompt is unchanged).
// R252 (REQ-38) re-pins the exact measured sizes after appending the managed-workspace metadata
// quick channel and program-level reclaim guidance (+395 chars / +829 UTF-8 bytes); the parallel
// dispatch rule, R50 line and every other approved rule remain verbatim.
const R247_CORE_CHARS = 18496;
const R247_RENDERED_CHARS = 18777;
const R247_CORE_BYTES = 40719;
const R247_RENDERED_BYTES = 41336;
/** 并行派单条唯一标记；派单 231-丙起由 requirement 标签约束定位该条。 */
const PARALLEL_RULE_MARKER = "labels写requirement=R编号";
/** R105 多机分担扩展经 R205 追加同仓小需求合并规则、R247 升级例外②后的并行派单条完整渲染文本（含列表符号 "- "，不含行首 3 空格缩进）。 */
const PARALLEL_RULE_TEXT_R247 = "- 远程/非 dsh-orchestrator：并行不限，按CPU、内存、磁盘和额度看余量；变慢先换盘或换机，无解才减并行；资源紧张时按需求顺序派。需求与派单划分的首要原则：单仓可写边界优先于功能归类——1条需求只归属单个代码仓（单area），严禁把跨仓库改造合并成单条需求以防双会话同时写同一仓库互相覆盖；向同仓已有开发中负责会话追加新需求前，须先核对现状：需求工具返回的sameArea（status/assignees）或功能登记表FEATURES.md，确认该同仓负责会话未进入终审/发版临界。默认每会话聚焦一项，但同一主会话派发的同一仓库/同一功能的多个小需求（或紧密关联的中小需求）优先合并进同一个负责子会话，统一开发、测试、审查并同批发版：新建合并子会话时在create_agent的labels.requirement写逗号分隔多项，若需求工具支持assignees，则在需求上以assignees登记该会话完整agentId并标同一batch关联，各自保留独立验收条目；向开发中已有负责会话直接追加新需求时（复用send_agent_prompt不改labels）保持原会话旧标签不变，若需求工具支持assignees，则在对应需求上登记该会话完整agentId并用同一batch关联，无需求工具则在派单记录登记；仅三类例外不硬合并：①跨仓库或互不相干模块仍分派不同子会话跨机并行；②前一个需求已进入终审/发版临界点时不中途加塞进原发布流，但有空闲主机时应立即基于已过审提交在独立克隆/worktree+新分支并行开工下一批（用新batch区分，合入前对齐最新main），严禁为单纯等前批终审/发版/上线挂blockedBy干等（blockedBy仅限已查代码的真实文件/接口强依赖）；③大需求不与紧急小修复混批，避免大需求拖死小修复上线。派单前先调用 `list_host_load` 查看各在线主机实时负载，优先派给推荐/低负载可承接主机，勿自行轮询 `list_agents`；派单前比较设置中登记的全部在线目标主机余量，能分担就分担，不默认集中到一台；有可独立推进的需求且某主机有余量，当轮就派给它；开发、测试、审查、核查、实测只要可独立完成，都可分担给其他主机；跨机开发须从远端仓库取指定提交，在独立分支上开发并推送，禁止两台主机同时改同一分支；依赖共享目录、专属环境或登录态的任务留在对应主机。大需求先设计再并行，质控不减。派单须在labels写requirement=R编号（多项逗号）；复用会话做另一条需求时旧标签不变，若需求工具支持assignees，改在需求上登记该会话完整agentId。禁止自带全局锁；重型套件只走测试调度器，超限即回报。该工具已整合纯内存物理事实（CPU短窗与60s均线）、真实硬件余量、20s线性衰减虚拟账本（待派任务与未核销占位全额记账，在跑会话按热身进度100%→0%平滑衰减；同一投影驱动硬准入、警惕区动态冷却与净余排名）及推荐理由；充裕区0秒冷却直接放行，仅警惕区或半开冷却，5s短窗突发只减速不硬停；派单前用claim:true调用一次，不调用时观测推导仍在下次扫描生效；需要等主机空位时按第九节第5条使用一次性门铃。";
const PARALLEL_RULE_CHARS_R247 = 1345;
const PARALLEL_RULE_BYTES_R247 = 3421;
const BASE_RENDERED = buildCrossHostPrompt(baseValues);
const SECTION_THREE = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
/** 派单 188（R50 配套）唯一获批新增的单行；剔除它后，其余文本仍不得比 v0.7.3 更长。 */
const R50_RULE_MARKER = "**待确认卡片分工（硬性约束）**";

function r50RuleLineOf(text) {
  const lines = text.split("\n").filter((line) => line.includes(R50_RULE_MARKER));
  assert.equal(lines.length, 1, "派单188仅批准一条 R50 待确认卡片分工规则行");
  return lines[0];
}

function withoutR50Rule(text) {
  const line = r50RuleLineOf(text);
  assert.ok(text.includes(`${line}\n`), "R50 规则行以独立行存在");
  return text.replace(`${line}\n`, "");
}

function parallelRuleItemOf(text) {
  const lines = text.split("\n").filter((line) => line.includes(PARALLEL_RULE_MARKER));
  assert.equal(lines.length, 1, "并行派单条在核心规则/渲染结果中恰好一条");
  return lines[0].trim();
}

test("R66/231丙/240-C/240-L追加R105/R205 跨主机并行派单：远程/非 dsh-orchestrator 并行不限，按需判断资源余量并优先解决瓶颈，默认每会话聚焦一项且同仓小需求优先合并同一负责子会话同批发版（仅三类例外），有独立需求且主机有余量时当轮就派，比较全部在线目标主机余量合理分担，大需求先设计，质控不减", () => {
  console.log(`[R66-METRIC-CHO] prompt chars core=${ORCHESTRATOR_CORE_RULES.length} rendered=${BASE_RENDERED.length}`);
  for (const required of [
    "远程/非 dsh-orchestrator：并行不限",
    "按CPU、内存、磁盘和额度看余量",
    "变慢先换盘或换机",
    "无解才减并行",
    "资源紧张时按需求顺序派",
    "默认每会话聚焦一项",
    "优先合并进同一个负责子会话，统一开发、测试、审查并同批发版",
    "仅三类例外不硬合并",
    "有可独立推进的需求且某主机有余量，当轮就派给它",
    "派单前比较设置中登记的全部在线目标主机余量",
    "能分担就分担",
    "不默认集中到一台",
    "开发、测试、审查、核查、实测只要可独立完成",
    "都可分担给其他主机",
    "跨机开发须从远端仓库取指定提交",
    "在独立分支上开发并推送",
    "禁止两台主机同时改同一分支",
    "依赖共享目录、专属环境或登录态的任务留在对应主机",
    "大需求先设计再并行",
    "质控不减",
    "禁止自带全局锁",
    "重型套件只走测试调度器，超限即回报",
    "派单须在labels写requirement=R编号（多项逗号）",
    "复用会话做另一条需求时旧标签不变",
    "若需求工具支持assignees，改在需求上登记该会话完整agentId",
  ]) {
    assert.ok(SECTION_THREE.includes(required), `第三节派单相关章节缺少并行规则要点：${required}`);
    assert.ok(BASE_RENDERED.includes(required), `渲染后的主控提示词缺少并行规则要点：${required}`);
  }
  // 位于第三节（派单相关章节），且只出现一条，不靠多处重复刷长度。
  assert.equal(ORCHESTRATOR_CORE_RULES.split("并行不限").length - 1, 1, "并行规则只添加一条");
  assert.equal(BASE_RENDERED.split("并行不限").length - 1, 1, "渲染结果中的并行规则同样只有一条");
  const ruleLine = SECTION_THREE.split("\n").find(line => line.includes("并行不限")) ?? "";
  const content = ruleLine.trim().replace(/^-\s*/, "");
  // 240-L 追加/R105 经 R205 扩展、R247 仅升级例外②：逐字锁定批准文本与精确长度；R247 实测总预算由下方测试锁定。
  assert.equal(content, PARALLEL_RULE_TEXT_R247.slice(2), "并行规则正文逐字等于 240-L 追加/R105 经 R205 扩展、R247 仅升级例外②后的批准稿");
  assert.equal(content.length, PARALLEL_RULE_CHARS_R247 - 2, `并行规则正文应为 ${PARALLEL_RULE_CHARS_R247 - 2} 字符，实为 ${content.length}`);
  // 新顺序：先并行派发与多机分担，再写依赖留机，大需求先设计，最后写归属与调度约束。
  const ordered = [
    "并行不限",
    "需求与派单划分的首要原则",
    "单仓可写边界优先于功能归类",
    "1条需求只归属单个代码仓（单area）",
    "严禁把跨仓库改造合并成单条需求以防双会话同时写同一仓库互相覆盖",
    "向同仓已有开发中负责会话追加新需求前，须先核对现状",
    "需求工具返回的sameArea（status/assignees）",
    "功能登记表FEATURES.md",
    "确认该同仓负责会话未进入终审/发版临界",
    "默认每会话聚焦一项",
    "优先合并进同一个负责子会话",
    "新建合并子会话时在create_agent的labels.requirement写逗号分隔多项",
    "各自保留独立验收条目",
    "向开发中已有负责会话直接追加新需求时（复用send_agent_prompt不改labels）保持原会话旧标签不变",
    "无需求工具则在派单记录登记",
    "仅三类例外不硬合并",
    "避免大需求拖死小修复上线",
    "派单前比较设置中登记的全部在线目标主机余量",
    "能分担就分担",
    "不默认集中到一台",
    "有可独立推进的需求且某主机有余量，当轮就派给它",
    "开发、测试、审查、核查、实测只要可独立完成",
    "都可分担给其他主机",
    "跨机开发须从远端仓库取指定提交",
    "在独立分支上开发并推送",
    "禁止两台主机同时改同一分支",
    "依赖共享目录、专属环境或登录态的任务留在对应主机",
    "大需求先设计再并行",
    "派单须在labels写requirement=R编号",
    "复用会话做另一条需求时旧标签不变",
    "改在需求上登记该会话完整agentId",
    "禁止自带全局锁",
    "重型套件只走测试调度器",
  ];
  let previous = -1;
  for (const phrase of ordered) {
    const index = content.indexOf(phrase);
    assert.notEqual(index, -1, `并行规则缺少顺序要点：${phrase}`);
    assert.ok(index > previous, `并行规则要点顺序不符：${phrase}`);
    previous = index;
  }
});

test("R66 跨主机并行规则：删除/合并冲突的旧并行句，保留逐个单路建会话与理由口径，并以 R205 默认每会话聚焦一项、同仓小需求合并及三类例外取代绝对化旧口径", () => {
  // 与“有余量即派、并行不限”冲突的旧绝对化句子不再出现在主控规则与渲染结果中。
  for (const retired of [
    "派单前先排关键路径",
    "互不修改同一文件的独立任务可多会话并行",
    "不要在同一回合并发建多路",
    "每会话只做一项",
  ]) {
    assert.ok(!ORCHESTRATOR_CORE_RULES.includes(retired), `旧并行句应删除或合并：${retired}`);
    assert.ok(!BASE_RENDERED.includes(retired), `渲染提示词不应残留旧并行句：${retired}`);
  }
  // R205 批准口径：默认每会话聚焦一项，但同仓/同功能多个小需求优先合并同一负责子会话同批发版；同一主机多会话仍逐个单路创建。
  const parallelRuleLine = SECTION_THREE.split("\n").find(line => line.includes("每会话") && line.includes("大需求先设计再并行")) ?? "";
  assert.ok(parallelRuleLine.includes("默认每会话聚焦一项"), "保留默认每会话聚焦一项的边界");
  assert.ok(!parallelRuleLine.includes("每会话只做一项"), "绝对化旧口径不再出现");
  assert.ok(parallelRuleLine.includes("优先合并进同一个负责子会话，统一开发、测试、审查并同批发版"), "同仓/同功能小需求优先合并进同一负责子会话");
  assert.ok(BASE_RENDERED.includes("**逐个单路调用 `create_agent`**"), "保留逐个单路调用 create_agent 契约");
  assert.ok(BASE_RENDERED.includes("等上一个返回后再建下一个"), "保留建会话等上一个返回的串行调用契约");
  // 原同一条派单理由口径不能因删除旧并行前缀而丢失：常规只解释推理等级，难题升级另写换模型原因。
  assert.ok(SECTION_THREE.includes("理由只解释为何选该推理等级，不写模型自选/更强/更快/擅长"), "保留常规派单理由口径");
  assert.ok(SECTION_THREE.includes("难题升级写明换模型原因"), "保留难题升级换模型原因口径");
});

test("派单240-C/R93/240-L追加R105/R205/R247：并行派单条逐字锁定完整渲染文本与 3 空格缩进，写明全部在线目标主机按余量分担、独立工作分担、跨机独立分支、环境依赖留机及原归属与调度器约束，并锁定 R247 实测字符与字节精确基线", () => {
  const coreLines = ORCHESTRATOR_CORE_RULES.split("\n").filter((line) => line.includes("requirement="));
  assert.equal(coreLines.length, 1, "核心规则仅并行派单条携带 requirement= 标签约束");
  const rawRuleLine = coreLines[0];
  const item = rawRuleLine.trim();
  const indent = rawRuleLine.slice(0, rawRuleLine.length - rawRuleLine.trimStart().length);
  assert.equal(indent, "   ", "保留原 3 空格列表缩进");
  // 完整渲染文本逐字锁定为 R105 经 R205 扩展、R247 仅升级例外②后的批准稿（含 "- "），不是只查零散关键字。
  assert.equal(item, PARALLEL_RULE_TEXT_R247, "并行派单条渲染文本逐字等于 240-L 追加/R105 经 R205 扩展、R247 仅升级例外②后的批准稿");
  assert.equal(parallelRuleItemOf(BASE_RENDERED), PARALLEL_RULE_TEXT_R247, "基准渲染携带同一条并行派单条");
  assert.equal(SECTION_THREE.split("\n").filter((line) => line === rawRuleLine).length, 1, "并行派单条在第三节仅出现一次");

  // 作用域仍是远程目标或非 dsh-orchestrator 管理的执行，且不吞并本机 DSH 预算口径。
  assert.ok(item.startsWith("- 远程/非 dsh-orchestrator：并行不限"), "并行不限仅适用于远程/非 dsh-orchestrator");
  assert.ok(!item.includes("控制器本机"), "并行派单条不宣称适用于控制器本机 DSH");

  // 240-C 归属：派单必须在 labels 写 requirement=R编号（多项逗号）；复用会话改做另一条需求时旧标签不变，改在需求上登记完整 agentId。
  assert.ok(item.includes("派单须在labels写requirement=R编号（多项逗号）"), "缺少派单必须写 requirement 标签的约束");
  assert.match(item, /labels写requirement=R编号（多项逗号）/, "requirement 标签约束必须是可执行的 labels 写法");
  assert.ok(item.includes("requirement=R编号"), "必须给出 requirement=R编号 的标签键值写法");
  assert.ok(item.includes("复用会话做另一条需求时旧标签不变"), "必须说明复用会话做另一条需求时旧标签不会变");
  assert.ok(item.includes("若需求工具支持assignees，改在需求上登记该会话完整agentId"), "必须写明需求工具支持 assignees 时改在需求上登记该会话完整 agentId");
  // R205 返工 #1 M-1 后，前半条新增的 assignees 措辞早于后句；顺序断言锚定到后句完整既有不变量，
  // 继续验证“旧标签不变 → 若工具支持 assignees 改在需求登记完整 agentId”的原始宿主契约不被削弱。
  const existingReuseInvariant = "复用会话做另一条需求时旧标签不变，若需求工具支持assignees，改在需求上登记该会话完整agentId";
  assert.ok(item.includes(existingReuseInvariant), "后句既有宿主复用不变量须逐字完整保留");
  const reusePos = item.indexOf(existingReuseInvariant);
  const assigneesPos = item.indexOf("若需求工具支持assignees", reusePos);
  const agentIdPos = item.indexOf("该会话完整agentId", assigneesPos);
  assert.ok(reusePos > 0 && reusePos < assigneesPos && assigneesPos < agentIdPos, "先说明旧标签不变，再给出 assignees 登记完整 agentId 的兜底");

  // 既有约束：禁止自带全局锁；重型套件只走测试调度器，等待超限立即回报主控。
  assert.ok(item.includes("禁止自带全局锁"), "缺少禁止自带全局锁的硬性约束");
  assert.ok(item.includes("重型套件只走测试调度器，超限即回报"), "缺少重型套件只走测试调度器且超限即回报的约束");
  assert.ok(!/自带(?:的)?(?:旧)?锁(?:文件)?(?:可用|允许)|可自带/.test(item), "不得残留允许派单自带锁的相反表述");
  const labelPos = item.indexOf("labels写requirement=R编号");
  const lockPos = item.indexOf("禁止自带全局锁");
  const schedulerPos = item.indexOf("重型套件只走测试调度器");
  assert.ok(labelPos > 0 && labelPos < reusePos && reusePos < assigneesPos && assigneesPos < lockPos && lockPos < schedulerPos, "先写标签归属与复用兜底，再禁自带全局锁，最后限定重型套件只走测试调度器并超限即回报");

  // R247 精确字数：含 "- " 为 1345 字符 / 3421 UTF-8 字节（旧 R105 为 371/997、R205 首轮为 888/2374、返工 #1 为 1050/2698、返工 #2 为 1227/3147；R247 仅升级例外②后重新钉定精确基线）。
  assert.equal([...item].length, item.length, "该条 UTF-16 char 与 Unicode 码点计数一致");
  assert.equal(item.length, PARALLEL_RULE_CHARS_R247, `并行派单条含 "- " 应为 ${PARALLEL_RULE_CHARS_R247} 字，实为 ${item.length} 字`);
  assert.equal(Buffer.byteLength(item, "utf8"), PARALLEL_RULE_BYTES_R247, `并行派单条 UTF-8 字节应为 ${PARALLEL_RULE_BYTES_R247}，实为 ${Buffer.byteLength(item, "utf8")}`);

  // R247 重新钉定精确总预算：仅升级例外②（R205 合并规则/归属路径/发版口径均保留）；字符数精确等于实测基线，字节数不得超过实测基线。
  assert.equal(ORCHESTRATOR_CORE_RULES.length, R247_CORE_CHARS, `核心规则总字数须精确等于 R247 实测基线：${R247_CORE_CHARS} ≠ ${ORCHESTRATOR_CORE_RULES.length}`);
  assert.equal(BASE_RENDERED.length, R247_RENDERED_CHARS, `基准渲染总字数须精确等于 R247 实测基线：${R247_RENDERED_CHARS} ≠ ${BASE_RENDERED.length}`);
  assert.ok(Buffer.byteLength(ORCHESTRATOR_CORE_RULES, "utf8") <= R247_CORE_BYTES, `核心规则 UTF-8 字节不得超过 R247 实测基线：${R247_CORE_BYTES} → ${Buffer.byteLength(ORCHESTRATOR_CORE_RULES, "utf8")}`);
  assert.ok(Buffer.byteLength(BASE_RENDERED, "utf8") <= R247_RENDERED_BYTES, `基准渲染 UTF-8 字节不得超过 R247 实测基线：${R247_RENDERED_BYTES} → ${Buffer.byteLength(BASE_RENDERED, "utf8")}`);
});

test("派单240-L-r2：会话归属不可复用阈值保持原文零缩水——报错无法恢复、上下文接近上限、需要跨执行器切换与从现场续做全部保留，绝不放宽为报错难恢复", () => {
  const sectionThree = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  const restoreLine = "仅当原会话不可复用（已归档/删除、额度耗尽、网络持续失败、上下文接近上限、报错无法恢复、需要跨执行器切换、用户当次明确指定其他模型或按第四节第 3 条难题升级）时新建会话，并要求新会话先读交接说明从现场续做。";
  assert.ok(sectionThree.includes(restoreLine), "第三节第 3 条恢复原阈值全文：报错无法恢复与从现场续做不得缩水");
  assert.ok(BASE_RENDERED.includes(restoreLine), "基准渲染同样携带恢复后的原阈值全文");
  assert.ok(sectionThree.includes("报错无法恢复"), "explicitly require the original unrecoverable-error threshold");
  assert.ok(sectionThree.includes("从现场续做"), "explicitly require resuming from the scene after reading the handoff");
  assert.ok(!sectionThree.includes("报错难恢复"), "the weakened phrasing must be absent");
  const itemThree = sectionThree.split("3. **会话归属与复用**")[1].split("4. **执行会话权限")[0];
  assert.ok(itemThree.includes("报错无法恢复"), "the threshold lives in section 3 item 3 (session ownership/reuse)");
  assert.ok(itemThree.includes("从现场续做"), "resume-from-the-scene lives in section 3 item 3");
});

test("派单240-L追加/R105：并行派单条按四类要点扩展多机合理分担——比较全部在线目标主机余量、五类独立工作可分担、跨机开发从远端仓库取指定提交并在独立分支开发推送、依赖共享目录/专属环境/登录态的任务留对应主机，不写死主机名并保留全部原约束", () => {
  for (const [label, text] of [["核心规则", ORCHESTRATOR_CORE_RULES], ["基准渲染", BASE_RENDERED]]) {
    const line = text.split("\n").find((l) => l.includes("远程/非 dsh-orchestrator：并行不限")) ?? "";
    assert.ok(line.length > 0, `${label}缺少并行派单条`);
    // 1) 比较全部在线目标主机余量，能分担就分担，不默认集中到一台；主机范围以设置中登记的为准。
    assert.ok(line.includes("派单前比较设置中登记的全部在线目标主机余量"), `${label}必须先比较设置中登记的全部在线目标主机余量`);
    assert.ok(line.includes("能分担就分担，不默认集中到一台"), `${label}必须写明能分担就分担、不默认集中到一台`);
    // 2) 开发、测试、审查、核查、实测，只要能独立完成都可以分担。
    for (const work of ["开发", "测试", "审查", "核查", "实测"]) {
      assert.ok(line.includes(work), `${label}缺少可分担工作类型：${work}`);
    }
    assert.ok(line.includes("开发、测试、审查、核查、实测只要可独立完成，都可分担给其他主机"), `${label}必须写全五类可独立完成即可分担的工作`);
    // 3) 跨机开发：从远端仓库取指定提交，独立分支开发并推送，禁止两台主机同时改同一分支。
    assert.ok(line.includes("跨机开发须从远端仓库取指定提交"), `${label}必须要求跨机开发从远端仓库取指定提交`);
    assert.ok(line.includes("在独立分支上开发并推送"), `${label}必须要求独立分支开发并推送`);
    assert.ok(line.includes("禁止两台主机同时改同一分支"), `${label}必须禁止两台主机同时改同一分支`);
    // 4) 依赖共享目录、专属环境或登录态的任务留在对应主机。
    assert.ok(line.includes("依赖共享目录、专属环境或登录态的任务留在对应主机"), `${label}必须规定环境/登录态依赖任务留在对应主机`);
    // 不写死任何具体主机名，使用设置中登记的在线目标主机。
    assert.doesNotMatch(line, /公司-pc|公司-笔记本|家-pc|cage|笔记本|win-worker|DESKTOP-|srv_[A-Za-z0-9_]+/, `${label}并行条不得写死主机名/实例 id`);
    // 旧的“只读审查、核查和实测”窄口径已被完整规则取代，不再是唯一分担范围。
    assert.ok(!line.includes("不同主机优先分担只读审查、核查和实测"), `${label}不得残留旧窄口径`);
    // 原约束全部保留且与新增规则一致。
    for (const preserved of [
      "远程/非 dsh-orchestrator：并行不限",
      "按CPU、内存、磁盘和额度看余量",
      "变慢先换盘或换机",
      "无解才减并行",
      "资源紧张时按需求顺序派",
      "默认每会话聚焦一项",
      "优先合并进同一个负责子会话，统一开发、测试、审查并同批发版",
      "有可独立推进的需求且某主机有余量，当轮就派给它",
      "大需求先设计再并行",
      "质控不减",
      "派单须在labels写requirement=R编号（多项逗号）",
      "复用会话做另一条需求时旧标签不变",
      "若需求工具支持assignees，改在需求上登记该会话完整agentId",
      "禁止自带全局锁",
      "重型套件只走测试调度器，超限即回报",
    ]) {
      assert.ok(line.includes(preserved), `${label}丢失原并行派单约束：${preserved}`);
    }
  }
});

test("R115 M-01/P1/R205/R247：挂载 list_host_load 时并行派单条显式先调用它并按实时负载派单且禁止自行轮询 list_agents；未挂载时保持原比较规则且不出现该工具，总预算锁定 R247 实测精确基线", () => {
  const mounted = parallelRuleItemOf(ORCHESTRATOR_CORE_RULES);
  assert.ok(mounted.includes("默认每会话聚焦一项，但同一主会话派发的同一仓库/同一功能的多个小需求（或紧密关联的中小需求）优先合并进同一个负责子会话，统一开发、测试、审查并同批发版："));
  assert.ok(mounted.includes("避免大需求拖死小修复上线。派单前先调用 `list_host_load` 查看各在线主机实时负载，优先派给推荐/低负载可承接主机，勿自行轮询 `list_agents`；派单前比较设置中登记的全部在线目标主机余量"));
  assert.ok(mounted.indexOf("list_host_load") < mounted.indexOf("派单前比较设置中登记的全部在线目标主机余量"), "新工具指引位于原余量比较规则之前");
  const unmountedPrompt = buildCrossHostPrompt(baseValues, { includeListHostLoadTool: false });
  const unmountedRule = parallelRuleItemOf(unmountedPrompt);
  assert.equal(unmountedPrompt.includes("list_host_load"), false, "未挂载工具时提示词不得点名 list_host_load");
  assert.ok(unmountedRule.includes("派单前比较设置中登记的全部在线目标主机余量，能分担就分担，不默认集中到一台"), "未挂载时保留原比较规则");
  assert.equal(unmountedRule.includes("派单前先调用 `list_host_load`"), false);
  assert.ok(unmountedPrompt.length <= BASE_RENDERED.length, "未挂载渲染不超出基准预算");
  // 挂载版总预算重新钉定到 R247 实测精确基线（字符精确相等，字节不得超过实测基线）。
  assert.equal(ORCHESTRATOR_CORE_RULES.length, R247_CORE_CHARS);
  assert.equal(BASE_RENDERED.length, R247_RENDERED_CHARS);
  assert.ok(Buffer.byteLength(ORCHESTRATOR_CORE_RULES, "utf8") <= R247_CORE_BYTES);
  assert.ok(Buffer.byteLength(BASE_RENDERED, "utf8") <= R247_RENDERED_BYTES);
  console.log(`[R115-M01-METRIC] core=${ORCHESTRATOR_CORE_RULES.length}/${Buffer.byteLength(ORCHESTRATOR_CORE_RULES)} rendered=${BASE_RENDERED.length}/${Buffer.byteLength(BASE_RENDERED)} rule=${mounted.length}/${Buffer.byteLength(mounted)}`);
});

test("R66/R50/207B/R151/R205/R247 长度：剔除已获批的R50规则单行后，核心规则与基准渲染重新钉定在 R247 实测精确基线；总长度恰为该基线加 R50 单行", () => {
  assert.equal(V073_CORE_CHARS, 15033);
  assert.equal(V073_RENDERED_CHARS, 15314);
  // R151 added the mandatory one-shot doorbell contract and red line; R205 adds the approved
  // same-repo small-requirement merge rule and revised release wording; R247 upgrades exception ②
  // only (+118 chars / +274 UTF-8 bytes). These are the exact measured sizes of the R247 tree
  // without the single approved R50 line (not upper bounds).
  // R252 (REQ-38) re-pins the R50-excluded exact measured sizes after its approved prompt additions.
  const R252_CORE_WITHOUT_R50 = 18189;
  const R252_RENDERED_WITHOUT_R50 = 18470;
  const ruleLine = r50RuleLineOf(ORCHESTRATOR_CORE_RULES);
  assert.equal(r50RuleLineOf(BASE_RENDERED), ruleLine, "基准渲染携带同一条 R50 规则行");
  const coreWithoutR50 = withoutR50Rule(ORCHESTRATOR_CORE_RULES);
  const renderedWithoutR50 = withoutR50Rule(BASE_RENDERED);
  assert.equal(coreWithoutR50.length, R252_CORE_WITHOUT_R50, "核心规则等于 R252 实测基线（剔 R50 单行）");
  assert.equal(renderedWithoutR50.length, R252_RENDERED_WITHOUT_R50, "基准渲染等于 R252 实测基线（剔 R50 单行）");
  const addedChars = ruleLine.length + 1;
  assert.equal(ORCHESTRATOR_CORE_RULES.length, coreWithoutR50.length + addedChars, "总长度只允许增加 R50 规则单行及换行");
  assert.equal(BASE_RENDERED.length, renderedWithoutR50.length + addedChars, "渲染总长度只允许增加同一条 R50 规则单行及换行");
  // Historical delta now includes the approved R151 doorbell contract and R200/R205/R247 prompt changes in addition to 207B.
  assert.equal(coreWithoutR50.length - V073_CORE_CHARS, R252_CORE_WITHOUT_R50 - V073_CORE_CHARS);
  assert.equal(renderedWithoutR50.length - V073_RENDERED_CHARS, R252_RENDERED_WITHOUT_R50 - V073_RENDERED_CHARS);
});
