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
const BASELINE_231C_CORE_CHARS = 15399;
const BASELINE_231C_RENDERED_CHARS = 15680;
const BASELINE_231C_CORE_BYTES = 33812;
const BASELINE_231C_RENDERED_BYTES = 34429;
const ORIGINAL_PARALLEL_RULE_CHARS = 151;
const BASELINE_231C_PARALLEL_RULE_BYTES = 407;
/** 并行派单条唯一标记；派单 231-丙起由 requirement 标签约束定位该条。 */
const PARALLEL_RULE_MARKER = "labels写requirement=R编号";
/** 派单 231-丙改写稿锁定的并行派单条完整渲染文本（含列表符号 "- "，不含行首 3 空格缩进）。 */
const PARALLEL_RULE_TEXT_231C = "- 远程/非 dsh-orchestrator：并行不限，有余量即派不冲突任务，每会话一项；看CPU/内存/磁盘/额度，慢先换盘/换机，无解才减；资源紧按需求顺序；大需求先设计再并行，质控不减；labels写requirement=R编号（多项逗号）；禁自带全局锁；重型套件只走测试调度器，超限即回报。";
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

test("R66/231丙 跨主机并行派单：远程/非 dsh-orchestrator 并行不限、有余量即派不冲突任务、每会话一项、看CPU/内存/磁盘/额度、慢先换盘/换机无解才减、资源紧按需求顺序、大需求先设计再并行、质控不减", () => {
  console.log(`[R66-METRIC-CHO] prompt chars core=${ORCHESTRATOR_CORE_RULES.length} rendered=${BASE_RENDERED.length}`);
  for (const required of [
    "远程/非 dsh-orchestrator：并行不限",
    "有余量即派不冲突任务",
    "每会话一项",
    "看CPU/内存/磁盘/额度",
    "慢先换盘/换机",
    "无解才减",
    "资源紧按需求顺序",
    "大需求先设计再并行",
    "质控不减",
  ]) {
    assert.ok(SECTION_THREE.includes(required), `第三节派单相关章节缺少并行规则要点：${required}`);
    assert.ok(BASE_RENDERED.includes(required), `渲染后的主控提示词缺少并行规则要点：${required}`);
  }
  // 位于第三节（派单相关章节），且只出现一条，不靠多处重复刷长度。
  assert.equal(ORCHESTRATOR_CORE_RULES.split("并行不限").length - 1, 1, "并行规则只添加一条");
  assert.equal(BASE_RENDERED.split("并行不限").length - 1, 1, "渲染结果中的并行规则同样只有一条");
  const ruleLine = SECTION_THREE.split("\n").find(line => line.includes("并行不限")) ?? "";
  const content = ruleLine.trim().replace(/^-\s*/, "");
  assert.ok(content.length >= 100 && content.length <= 150, `新规则约 150 字内，实为 ${content.length} 字`);
});

test("R66 跨主机并行规则：删除/合并冲突的旧并行句，保留每会话同时一个任务、逐个单路建会话与理由口径", () => {
  // 与“有余量即派、并行不限”冲突的旧绝对化句子不再出现在主控规则与渲染结果中。
  for (const retired of [
    "派单前先排关键路径",
    "互不修改同一文件的独立任务可多会话并行",
    "不要在同一回合并发建多路",
  ]) {
    assert.ok(!ORCHESTRATOR_CORE_RULES.includes(retired), `旧并行句应删除或合并：${retired}`);
    assert.ok(!BASE_RENDERED.includes(retired), `渲染提示词不应残留旧并行句：${retired}`);
  }
  // 保留非冲突约束：每会话同刻只做一个任务；同一主机多会话仍逐个单路创建（调用串行≠任务不能并行）。
  const parallelRuleLine = SECTION_THREE.split("\n").find(line => line.includes("每会话") && line.includes("大需求先设计再并行")) ?? "";
  assert.ok(parallelRuleLine.includes("每会话一项"), "仍保留每个执行会话同一时间只承担一个任务");
  assert.ok(BASE_RENDERED.includes("**逐个单路调用 `create_agent`**"), "保留逐个单路调用 create_agent 契约");
  assert.ok(BASE_RENDERED.includes("等上一个返回后再建下一个"), "保留建会话等上一个返回的串行调用契约");
  // 原同一条派单理由口径不能因删除旧并行前缀而丢失：常规只解释推理等级，难题升级另写换模型原因。
  assert.ok(SECTION_THREE.includes("理由只解释为何选该推理等级，不写模型自选/更强/更快/擅长"), "保留常规派单理由口径");
  assert.ok(SECTION_THREE.includes("难题升级写明换模型原因"), "保留难题升级换模型原因口径");
});

test("派单231丙/R88 配套：并行派单条锁定 requirement= 标签约束、禁止自带全局锁、重型套件只走测试调度器且超限即回报，条长含列表符号不超过原 151 字且提示词总字数不增加", () => {
  const coreLines = ORCHESTRATOR_CORE_RULES.split("\n").filter((line) => line.includes("requirement="));
  assert.equal(coreLines.length, 1, "核心规则仅并行派单条携带 requirement= 标签约束");
  const rawRuleLine = coreLines[0];
  const item = rawRuleLine.trim();
  const indent = rawRuleLine.slice(0, rawRuleLine.length - rawRuleLine.trimStart().length);
  assert.equal(indent, "   ", "保留原 3 空格列表缩进");
  // 完整渲染文本逐字锁定为派单 231-丙改写稿（含 "- "），不是只查零散关键字。
  assert.equal(item, PARALLEL_RULE_TEXT_231C, "并行派单条渲染文本逐字等于派单231丙改写稿");
  assert.equal(parallelRuleItemOf(BASE_RENDERED), PARALLEL_RULE_TEXT_231C, "基准渲染携带同一条并行派单条");
  assert.equal(SECTION_THREE.split("\n").filter((line) => line === rawRuleLine).length, 1, "并行派单条在第三节仅出现一次");

  // 作用域仍是远程目标或非 dsh-orchestrator 管理的执行，且不吞并本机 DSH 预算口径。
  assert.ok(item.startsWith("- 远程/非 dsh-orchestrator：并行不限"), "并行不限仅适用于远程/非 dsh-orchestrator");
  assert.ok(!item.includes("控制器本机"), "并行派单条不宣称适用于控制器本机 DSH");

  // 新增①：派单 labels 必须写 requirement=R编号（多项逗号分隔），由守卫按标签识别执行会话归属。
  assert.ok(item.includes("labels写requirement=R编号（多项逗号）"), "缺少 requirement 标签约束：labels写requirement=R编号（多项逗号）");
  assert.match(item, /labels写requirement=R编号（多项逗号）/, "requirement 标签约束必须是可执行的 labels 写法");
  assert.ok(item.includes("requirement=R编号"), "必须给出 requirement=R编号 的标签键值写法");

  // 新增②：禁止自带全局锁；重型套件只走测试调度器，等待超限立即回报主控。
  assert.ok(item.includes("禁自带全局锁"), "缺少禁止自带全局锁的硬性约束");
  assert.ok(item.includes("重型套件只走测试调度器，超限即回报"), "缺少重型套件只走测试调度器且超限即回报的约束");
  assert.ok(!/自带(?:的)?(?:旧)?锁(?:文件)?(?:可用|允许)|可自带/.test(item), "不得残留允许派单自带锁的相反表述");
  const labelPos = item.indexOf("labels写requirement=R编号");
  const lockPos = item.indexOf("禁自带全局锁");
  const schedulerPos = item.indexOf("重型套件只走测试调度器");
  assert.ok(labelPos > 0 && labelPos < lockPos && lockPos < schedulerPos, "先写标签归属，再禁自带全局锁，最后限定重型套件只走测试调度器并超限即回报");

  // 字数硬约束：该条含 "- " 不超过原 151 字；实测恰为 151（增减 0），码点与 UTF-16 一致，字节不增。
  assert.equal([...item].length, item.length, "该条 UTF-16 char 与 Unicode 码点计数一致");
  assert.ok(item.length <= ORIGINAL_PARALLEL_RULE_CHARS, `并行派单条含 "- " 不得超过原 151 字，实为 ${item.length} 字`);
  assert.equal(item.length, ORIGINAL_PARALLEL_RULE_CHARS, `并行派单条含 "- " 应与原 151 字一致（不增不减），实为 ${item.length} 字`);
  assert.ok(Buffer.byteLength(item, "utf8") <= BASELINE_231C_PARALLEL_RULE_BYTES, `并行派单条 UTF-8 字节不得增加：${BASELINE_231C_PARALLEL_RULE_BYTES} → ${Buffer.byteLength(item, "utf8")}`);

  // 提示词总字数不增加：核心规则与基准渲染保持改前基线，字节数同样只降不升。
  assert.equal(ORCHESTRATOR_CORE_RULES.length, BASELINE_231C_CORE_CHARS, `核心规则总字数不得增加：${BASELINE_231C_CORE_CHARS} → ${ORCHESTRATOR_CORE_RULES.length}`);
  assert.equal(BASE_RENDERED.length, BASELINE_231C_RENDERED_CHARS, `基准渲染总字数不得增加：${BASELINE_231C_RENDERED_CHARS} → ${BASE_RENDERED.length}`);
  assert.ok(Buffer.byteLength(ORCHESTRATOR_CORE_RULES, "utf8") <= BASELINE_231C_CORE_BYTES, `核心规则 UTF-8 字节不得增加：${BASELINE_231C_CORE_BYTES} → ${Buffer.byteLength(ORCHESTRATOR_CORE_RULES, "utf8")}`);
  assert.ok(Buffer.byteLength(BASE_RENDERED, "utf8") <= BASELINE_231C_RENDERED_BYTES, `基准渲染 UTF-8 字节不得增加：${BASELINE_231C_RENDERED_BYTES} → ${Buffer.byteLength(BASE_RENDERED, "utf8")}`);
});

test("R66/R50/207B 长度：剔除派单188批准的R50待确认卡片规则单行后，核心规则与基准渲染等于派单207B获批实测值（较 v0.7.3 仅获批的 +59 字校正，仍不超派单166既有 15096 字上限）；总长度恰为该基线加 R50 单行", () => {
  assert.equal(V073_CORE_CHARS, 15033);
  assert.equal(V073_RENDERED_CHARS, 15314);
  const ruleLine = r50RuleLineOf(ORCHESTRATOR_CORE_RULES);
  assert.equal(r50RuleLineOf(BASE_RENDERED), ruleLine, "基准渲染携带同一条 R50 规则行");
  const coreWithoutR50 = withoutR50Rule(ORCHESTRATOR_CORE_RULES);
  const renderedWithoutR50 = withoutR50Rule(BASE_RENDERED);
  assert.ok(coreWithoutR50.length <= DISPATCH_207B_MAX_CORE_CHARS, `剔除 R50 单行后核心规则不得突破既有 5% 上限：${DISPATCH_207B_MAX_CORE_CHARS} → ${coreWithoutR50.length}`);
  assert.equal(coreWithoutR50.length, DISPATCH_207B_CORE_CHARS, "核心规则等于派单207B校正后的获批实测长度（未借新规则继续膨胀）");
  assert.equal(renderedWithoutR50.length, DISPATCH_207B_RENDERED_CHARS, "基准渲染等于派单207B校正后的获批实测长度");
  const addedChars = ruleLine.length + 1;
  assert.equal(ORCHESTRATOR_CORE_RULES.length, coreWithoutR50.length + addedChars, "总长度只允许增加 R50 规则单行及换行");
  assert.equal(BASE_RENDERED.length, renderedWithoutR50.length + addedChars, "渲染总长度只允许增加同一条 R50 规则单行及换行");
  assert.equal(coreWithoutR50.length - V073_CORE_CHARS, 59, "相对 v0.7.3 的净增仅限派单207B获批的 59 字");
  assert.equal(renderedWithoutR50.length - V073_RENDERED_CHARS, 59, "基准渲染相对 v0.7.3 的净增同样仅 59 字");
});
