import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCrossHostPrompt, ORCHESTRATOR_CORE_RULES } from "../shared/prompt.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

/**
 * 派单 143-B / CHO02 + CHO03：
 * - CHO02：提示词要求主控按目标主机实时声明显式传 thinkingOptionId，不得省略或传 auto；拿不准传 high；
 *          不再出现“省略时默认 high”。
 * - CHO03：DeepSeek 版本最新规则与 dsh shared/suppliers.ts:15-54 比较器一致；本文件内参考实现与共同样例锁定。
 */

const baseValues = crossHostOrchestratorSettingsSchema.parse({
  enabled: true,
  controllerLabel: "主控",
  controllerNodeHint: "node-controller-01",
  localHostPathStyle: "posix",
  enforceLocalReportPaths: true,
});

// ---- 参考实现：逐行等价于 dsh-orchestrator shared/suppliers.ts:12-54（只读对照，未修改 dsh 仓） ----
function isDeepSeekModelName(modelName) {
  return typeof modelName === "string" && /(?:^|[-_./:\s])deepseek(?:$|[-_./:\s\d])/i.test(modelName.trim());
}
function tokenizeNaturalName(value) {
  return value.toLowerCase().match(/\d+|\D+/g) ?? [];
}
function naturalCompareNames(left, right) {
  const a = tokenizeNaturalName(left);
  const b = tokenizeNaturalName(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a[index];
    const y = b[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const xn = x.replace(/^0+(?=\d)/, "");
      const yn = y.replace(/^0+(?=\d)/, "");
      if (xn.length !== yn.length) return xn.length - yn.length;
      if (xn !== yn) return xn < yn ? -1 : 1;
      continue;
    }
    if (x !== y) return x < y ? -1 : 1;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}
function compareDeepSeekModelNames(left, right) {
  const ascending = naturalCompareNames(left, right);
  return ascending === 0 ? 0 : -ascending;
}
const newerFirst = names => [...names].sort(compareDeepSeekModelNames);

test("CHO03 共同样例：pro-1017 > flash-1214（变体文本段先于尾部数字决胜）", () => {
  const pro = "deepseek-v4.1-pro-1017";
  const flash = "deepseek-v4.1-flash-1214";
  assert.ok(compareDeepSeekModelNames(pro, flash) < 0, "pro 变体更新，排在 flash 前（即使 flash 尾号更大）");
  assert.deepEqual(newerFirst(["deepseek-v4.1-flash-1214", pro]), [pro, flash]);
});

test("CHO03 共同样例：v4.10 > v4.9（连续数字按数值而非字典序）", () => {
  assert.ok(compareDeepSeekModelNames("deepseek-v4.10", "deepseek-v4.9") < 0);
  assert.deepEqual(newerFirst(["deepseek-v4.9", "deepseek-v4.10", "deepseek-v4.2"]), ["deepseek-v4.10", "deepseek-v4.9", "deepseek-v4.2"]);
});

test("CHO03 共同样例：前导零按数值相等，仅规范化后相同才由原始文本确定性决胜", () => {
  const a = "deepseek-v4.1-pro-01017";
  const b = "deepseek-v4.1-pro-1017";
  // 数值段被规范化后比较进入原始大小写文本决胜：结果确定、反对称、与传入顺序无关的排序稳定。
  const ab = compareDeepSeekModelNames(a, b);
  const ba = compareDeepSeekModelNames(b, a);
  assert.notEqual(ab, 0, "原始文本不同仍有确定的全序决胜");
  assert.equal(Math.sign(ab), -Math.sign(ba), "反对称");
  assert.deepEqual(newerFirst([a, b]), newerFirst([b, a]));
  // 纯数字段数值相等的判定：仅大小写/前导零不影响数值部分。
  assert.equal(tokenizeNaturalName("deepseek-v4.1-pro-01017")[5].replace(/^0+(?=\d)/, ""), tokenizeNaturalName(b)[5].replace(/^0+(?=\d)/, ""));
});

test("CHO03 共同样例：尾部日期/构建号 -1214 > -1017；大小写不敏感但确定性不依赖目录顺序", () => {
  assert.ok(compareDeepSeekModelNames("deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-1017") < 0);
  const upper = "DeepSeek-V4.1-Flash-1214";
  const lower = "deepseek-v4.1-flash-1214";
  assert.notEqual(compareDeepSeekModelNames(upper, lower), 0, "仅大小写差异也给出确定顺序");
  assert.equal(Math.sign(compareDeepSeekModelNames(upper, lower)), -Math.sign(compareDeepSeekModelNames(lower, upper)));
  const catalog = ["deepseek-v4.1-flash-1017", lower, "deepseek-v4.1-pro-1017", "deepseek-v4.10", upper, "deepseek-v4.9", "deepseek-v4.1-flash-1214"];
  const first = newerFirst(catalog);
  for (const rotation of [catalog.slice().reverse(), [...catalog.slice(3), ...catalog.slice(0, 3)]]) {
    assert.deepEqual(newerFirst(rotation), first, "排序结果与目录顺序无关");
  }
  assert.equal(first[0], "deepseek-v4.10", "v4.10 数值更大整体最新");
  assert.ok(first.indexOf("deepseek-v4.1-pro-1017") < first.indexOf(lower), "同版本 pro 变体文本段优先于 flash");
  assert.ok(first.indexOf("deepseek-v4.1-pro-1017") < first.indexOf("deepseek-v4.1-flash-1017"));
});

test("CHO03 比较器对任意字符串构成确定性全序（空串/纯数字/前缀/大小写/长尾）", () => {
  const samples = ["", "0", "000", "12", "deepseek", "DeepSeek", "deepseek-v4", "deepseek-v4-000", "deepseek-v4-0", "vendor/deepseek-v4.1-pro-0001017", "a-b", "notdeepseek-9999"];
  for (const a of samples) {
    assert.equal(compareDeepSeekModelNames(a, a), 0);
    for (const b of samples) {
      const ab = compareDeepSeekModelNames(a, b);
      const ba = compareDeepSeekModelNames(b, a);
      assert.equal(Math.sign(ab) || 0, (-Math.sign(ba)) || 0, `反对称 ${a} / ${b}`);
      for (const c of samples) {
        if (ab <= 0 && compareDeepSeekModelNames(b, c) <= 0) assert.ok(compareDeepSeekModelNames(a, c) <= 0, `传递性 ${a}/${b}/${c}`);
      }
    }
  }
});

test("CHO03 边界：DeepSeek 族判定不误报 notdeepseek，允许版本/路径/供应商前缀与大小写", () => {
  for (const ok of ["deepseek", "deepseek-v4.1-flash-1214", "DeepSeek-V3", "vendor/deepseek-v4.1", "dsh:deepseek_v4"]) assert.equal(isDeepSeekModelName(ok), true, ok);
  for (const no of ["", "12345", "notdeepseek", "deepseekx", "mydeepseek-v4", "gpt-4"]) assert.equal(isDeepSeekModelName(no), false, no);
  // dsh 正则允许独立的连字符/路径/供应商前缀；not-deepseek 属于独立族标识，不误报的是粘连的 notdeepseek。
  assert.equal(isDeepSeekModelName("not-deepseek-9999"), true);
});

test("CHO02 提示词：显式传实时声明的 thinkingOptionId、禁止省略或 auto、拿不准 high；旧省略默认 high 措辞已清除", () => {
  const rendered = [
    ORCHESTRATOR_CORE_RULES,
    buildCrossHostPrompt(baseValues),
    buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false }),
  ];
  for (const text of rendered) {
    assert.ok(text.includes("提交 DSH 派单时必须显式传目标主机该模型实时声明的 `thinkingOptionId`，不得省略或传 `auto`"), "显式声明档位要求进入全部渲染入口");
    assert.ok(text.includes("拿不准用 high"), "拿不准仍用 high");
    assert.ok(text.includes("模型未声明想要的档位时取最接近的已声明档。"), "共用分级文字保留未声明档位取最接近已声明档");
    assert.ok(!text.includes("省略时默认 high"), "不得再暗示省略会生效 high");
    assert.ok(!text.includes("省略/auto 会生效 high"), "不得错误声称省略/auto 得到 high");
  }
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  assert.ok(section.includes("省略/auto 会落到该模型最高档而非 high"), "说明 dsh-managed 手动会话省略/auto 取最高档的真实风险");
  assert.ok(section.includes("推理分级口径（仅此分级文字与 dsh-orchestrator 调度插件逐字一致）"), "逐字一致只修饰两仓共用分级文字");
  assert.ok(section.includes("仅适用于通过本插件 `create_agent` 派单时"), "显式传档要求单独成句且只约束 create_agent 派单");
  assert.ok(section.includes("`Gemini Neon`") && section.includes("gemini-4-neon"), "保留 Gemini Neon 硬锁");
  assert.doesNotMatch(section, /\bdeepseek-[a-z0-9.-]*\d{4}\b/i, "无硬编码带日期模型");
});

test("CHO03 提示词文本：规则明确大小写不敏感自然分段、数字按数值、非数字按字典序、降序取最大、变体文本段先于尾部数字", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  for (const phrase of [
    "与 dsh `shared/suppliers.ts` 的 `compareDeepSeekModelNames` 比较器一致",
    "取整个模型名、大小写不敏感",
    "连续数字段与连续非数字段交替分词",
    "连续数字段去掉前导零后按数值比较",
    "v4.10 新于 v4.9",
    "-1214 新于 -1017",
    "-01017 与 -1017 数值相等",
    "连续非数字段按字典序比较",
    "pro 先于 flash",
    "更长的段序列（多出的尾部段）更大",
    "整体降序取最大（更新者优先）",
    "结果确定且与目录顺序无关",
    "不把 notdeepseek 之类误判为 DeepSeek",
  ]) {
    assert.ok(section.includes(phrase), `缺少规则：${phrase}`);
  }
  for (const stale of ["先比较点分版本号数值", "同版本再比较尾部日期/构建号数值", "按模型名的自然字典序降序排列"]) {
    assert.ok(!section.includes(stale), `旧比较器措辞应移除：${stale}`);
  }
});
