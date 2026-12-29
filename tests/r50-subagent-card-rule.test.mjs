import assert from "node:assert/strict";
import { test } from "node:test";
import contribute from "../index.server.ts";
import { buildCrossHostPrompt, ORCHESTRATOR_CORE_RULES } from "../shared/prompt.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

/**
 * 派单 188（R50 配套）：session-workbench R50 顶栏「待确认 · N」统一胶囊、
 * request_user_choices 单选/多选/纯问答合一卡片、服务端程序级硬禁子会话发卡。
 * cross-host-orchestrator 只把这些配套分工约束写进注入顶层主控的系统提示词。
 */

const baseValues = crossHostOrchestratorSettingsSchema.parse({
  enabled: true,
  controllerLabel: "主控",
  controllerNodeHint: "node-controller-01",
  localHostPathStyle: "posix",
  enforceLocalReportPaths: true,
});

const RULE_MARKER = "**待确认卡片分工（硬性约束）**";
const R50_RULE_LINE = "6. **待确认卡片分工（硬性约束）**";

function renderedPrompts() {
  return [
    ORCHESTRATOR_CORE_RULES,
    buildCrossHostPrompt(baseValues),
    buildCrossHostPrompt(baseValues, { includeListTargetProjectsTool: false }),
    buildCrossHostPrompt(baseValues, { includeArchiveRemoteAgentTool: false, includeArchiveRemoteWorkspaceTool: false }),
    buildCrossHostPrompt({ ...baseValues, notificationForceWaitSeconds: 90 }),
  ];
}

function r50RuleLine(text) {
  const lines = text.split("\n").filter((line) => line.includes(RULE_MARKER));
  assert.equal(lines.length, 1, "R50 待确认卡片分工规则在主控提示词中恰好一条");
  return lines[0];
}

test("派单188 R50: 全部主控提示词渲染在「分工与子 agent」第五节携带唯一的待确认卡片分工规则", () => {
  for (const text of renderedPrompts()) {
    const sectionFive = text.split("# 五、")[1].split("# 六、")[0];
    assert.ok(sectionFive.includes(RULE_MARKER), "规则位于第五节分工与子 agent");
    assert.ok(r50RuleLine(text).startsWith(R50_RULE_LINE), "规则作为第五节第 6 条，与既有编号衔接");
  }
});

test("派单188 R50: 严禁子会话直接向用户弹出待确认卡片，服务端程序级硬拦截且子会话调用必被拒", () => {
  for (const text of renderedPrompts()) {
    const rule = r50RuleLine(text);
    assert.ok(rule.includes("**严禁子会话直接向用户弹出待确认卡片**"), "硬禁子会话直接发卡");
    assert.ok(rule.includes("服务端已程序级硬拦截，子会话调用必被拒"), "写明服务端程序级硬拦截与必被拒后果");
    assert.ok(!text.includes("允许子会话"), "不得残留允许子会话发卡的相反表述");
  }
});

test("派单188 R50: 执行会话/子会话遇拍板、补充信息或歧义一律停手向父会话/主控汇报，主控能自行判断的直接代答推进", () => {
  for (const text of renderedPrompts()) {
    const rule = r50RuleLine(text);
    assert.ok(rule.includes("执行会话/子会话遇到需要拍板、补充信息或歧义的问题，一律停手向父会话/主控汇报"), "执行会话/子会话停手上报");
    assert.ok(rule.includes("属于权限和事实范围内能自行判断的直接代答推进"), "主控能力与事实范围内自行判断直接代答");
    assert.ok(rule.indexOf("向父会话/主控汇报") < rule.indexOf("直接代答推进"), "先上报、再由主控判断是否代答");
  }
});

test("派单188 R50: 确需用户拍板的由主控在顶层主会话调用确认卡片工具，统一进入「待确认 · N」胶囊且单选/多选/纯问答合一", () => {
  for (const text of renderedPrompts()) {
    const rule = r50RuleLine(text);
    assert.ok(rule.includes("确需用户拍板的再由主控在**顶层主会话**调用确认卡片工具 `request_user_choices`"), "仅主控在顶层主会话调用 request_user_choices");
    assert.ok(rule.includes("统一进入「待确认 · N」胶囊，单选/多选/纯问答合一"), "统一胶囊与三合一卡片模式");
    assert.ok(!rule.includes("子会话调用确认卡片工具"), "不得把发卡入口写给子会话");
  }
});

test("派单188 R50: 发卡后不依赖用户回复的任务可继续并行推进无需干等；用户已在聊天答复或问题过时调用 resolve_user_choices 按 cardId 撤回", () => {
  for (const text of renderedPrompts()) {
    const rule = r50RuleLine(text);
    assert.ok(rule.includes("发卡后若有不依赖用户回复的其他任务可继续并行推进，无需干等"), "发卡不阻塞其他任务的并行推进");
    assert.ok(rule.includes("用户已在聊天直接答复或问题过时，调用 `resolve_user_choices` 按 `cardId` 撤回"), "聊天已答或过时按 cardId 撤回");
    assert.ok(rule.indexOf("request_user_choices") < rule.indexOf("resolve_user_choices"), "先发卡、后按 cardId 撤回");
    assert.ok(rule.indexOf("可继续并行推进，无需干等") < rule.indexOf("resolve_user_choices"), "并行推进与撤回规则分列且顺序清晰");
  }
});

test("派单188 R50: 真实 agent.open.before 注入到顶层交互根会话的系统提示词携带完整 R50 规则", async () => {
  const hooks = [];
  const server = {
    paseo: {
      agents: {
        subscribe: () => () => {},
        list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }),
        ref: () => ({ subscribe: () => () => {}, applyConfig: async () => ({ notice: null }) }),
      },
    },
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "1", values: { ...baseValues, notificationDeliveryEnabled: true, notificationForceWaitSeconds: 120 } }),
      subscribe: () => () => {},
    }),
    addHook: (name, handler) => {
      hooks.push({ name, handler });
      return () => {
        const index = hooks.findIndex((h) => h.name === name && h.handler === handler);
        if (index !== -1) hooks.splice(index, 1);
      };
    },
  };
  const cleanup = contribute(server);
  try {
    const open = hooks.find((h) => h.name === "agent.open.before");
    assert.ok(open, "agent.open.before 已注册");
    const request = { provider: "dsh-managed", agentId: "controller-root", background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], capabilities: {} };
    const result = await open.handler({ request }, { paseo: {} });
    const injected = result.appendSystemPrompt.join("\n");
    const rule = r50RuleLine(injected);
    for (const required of [
      "**严禁子会话直接向用户弹出待确认卡片**",
      "服务端已程序级硬拦截，子会话调用必被拒",
      "一律停手向父会话/主控汇报",
      "直接代答推进",
      "在**顶层主会话**调用确认卡片工具 `request_user_choices`",
      "统一进入「待确认 · N」胶囊，单选/多选/纯问答合一",
      "可继续并行推进，无需干等",
      "调用 `resolve_user_choices` 按 `cardId` 撤回",
    ]) {
      assert.ok(rule.includes(required), `真实注入系统提示词缺少 R50 要点：${required}`);
    }
  } finally {
    cleanup?.();
  }
});
