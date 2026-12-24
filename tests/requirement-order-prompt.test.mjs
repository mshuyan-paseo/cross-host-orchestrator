import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCrossHostPrompt, ORCHESTRATOR_CORE_RULES } from "../shared/prompt.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

/**
 * 派单 169 乙（R66，基线 origin/main v0.7.3 7dd15d4）：跨主机派单并行与瓶颈规则。
 * 仅提示词改动：不设同时进行数量上限，有余量继续并行派发互不冲突任务；按需观察 CPU/内存/磁盘/模型额度，
 * 变慢先定位并解决瓶颈（换盘、分到其他主机），解决不了才减少并行；资源不够按需求清单顺序；
 * 大需求先定设计再并行，质量门禁不减少。删除/合并冲突旧句，提示词总长度不增加。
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

test("R66 跨主机并行规则：不设同时进行数量上限、有余量继续并行派发互不冲突任务、按需看 CPU/内存/磁盘/模型额度、变慢先定位瓶颈（换盘/分到其他主机）、解决不了才减少并行、资源不够按需求清单顺序、大需求先设计再并行、质量门禁不减少", () => {
  console.log(`[R66-METRIC-CHO] prompt chars core=${ORCHESTRATOR_CORE_RULES.length} rendered=${BASE_RENDERED.length}`);
  for (const required of [
    "不设同时进行数量上限",
    "有余量就继续并行派发互不冲突任务",
    "派发前按需看CPU、内存、磁盘和模型额度",
    "变慢时先定位瓶颈（换盘、分到其他主机）",
    "解决不了才减少并行",
    "资源不够按需求清单顺序",
    "大需求先设计再并行",
    "质量门禁不减少",
  ]) {
    assert.ok(SECTION_THREE.includes(required), `第三节派单相关章节缺少新并行规则要点：${required}`);
    assert.ok(BASE_RENDERED.includes(required), `渲染后的主控提示词缺少新并行规则要点：${required}`);
  }
  // 位于第三节（派单相关章节），且只出现一条，不靠多处重复刷长度。
  assert.equal(ORCHESTRATOR_CORE_RULES.split("不设同时进行数量上限").length - 1, 1, "并行规则只添加一条");
  const ruleLine = SECTION_THREE.split("\n").find(line => line.includes("不设同时进行数量上限")) ?? "";
  const content = ruleLine.trim().replace(/^-\s*/, "");
  assert.ok(content.length >= 100 && content.length <= 150, `新规则约 150 字内，实为 ${content.length} 字`);
});

test("R66 跨主机并行规则：删除/合并冲突的旧并行句，保留每会话同时一个任务、逐个单路建会话与理由口径", () => {
  // 与“有余量继续并行、不设上限”冲突的旧绝对化句子不再出现在主控规则与渲染结果中。
  for (const retired of [
    "派单前先排关键路径",
    "互不修改同一文件的独立任务可多会话并行",
    "不要在同一回合并发建多路",
  ]) {
    assert.ok(!ORCHESTRATOR_CORE_RULES.includes(retired), `旧并行句应删除或合并：${retired}`);
    assert.ok(!BASE_RENDERED.includes(retired), `渲染提示词不应残留旧并行句：${retired}`);
  }
  // 保留非冲突约束：每会话同刻只做一个任务；同一主机多会话仍逐个单路创建（调用串行≠任务不能并行）。
  assert.ok(SECTION_THREE.includes("每会话同刻一项"), "仍保留每个执行会话同一时间只承担一个任务");
  assert.ok(BASE_RENDERED.includes("**逐个单路调用 `create_agent`**"), "保留逐个单路调用 create_agent 契约");
  assert.ok(BASE_RENDERED.includes("等上一个返回后再建下一个"), "保留建会话等上一个返回的串行调用契约");
  // 原同一条派单理由口径不能因删除旧并行前缀而丢失：常规只解释推理等级，难题升级另写换模型原因。
  assert.ok(SECTION_THREE.includes("理由只解释为何选该推理等级，不写模型自选/更强/更快/擅长"), "保留常规派单理由口径");
  assert.ok(SECTION_THREE.includes("难题升级写明换模型原因"), "保留难题升级换模型原因口径");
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
