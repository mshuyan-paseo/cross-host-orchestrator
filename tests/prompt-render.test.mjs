import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCrossHostPrompt, renderHostEnvironmentBlock, ORCHESTRATOR_CORE_RULES } from "../shared/prompt.ts";
import { crossHostOrchestratorSettingsSchema } from "../shared/settings.ts";

const baseValues = crossHostOrchestratorSettingsSchema.parse({
  enabled: true,
  controllerLabel: "主控",
  controllerNodeHint: "node-controller-01",
  localHostPathStyle: "posix",
  enforceLocalReportPaths: true,
});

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
