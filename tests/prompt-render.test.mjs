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

test("controllerFallbackProjectDir renders in the environment block", () => {
  const values = crossHostOrchestratorSettingsSchema.parse({
    ...baseValues,
    controllerFallbackProjectDir: "/e/ai-workspace/杂项",
  });
  const block = renderHostEnvironmentBlock(values);
  assert.match(block, /- 本机兜底「杂项」目录：`\/e\/ai-workspace\/杂项`/);
});

test("controllerFallbackProjectDir alone makes the environment block render", () => {
  const values = crossHostOrchestratorSettingsSchema.parse({
    controllerFallbackProjectDir: "/e/ai-workspace/杂项",
  });
  const block = renderHostEnvironmentBlock(values);
  assert.match(block, /# 本机环境与目标主机配置/);
  assert.match(block, /本机兜底「杂项」目录/);
});

test("blank fallback dirs are not rendered", () => {
  const values = crossHostOrchestratorSettingsSchema.parse({
    ...baseValues,
    controllerFallbackProjectDir: "   ",
    targetHosts: [
      { label: "win-worker-01", serverId: "srv-1", os: "windows", fallbackProjectDir: "   " },
    ],
  });
  const block = renderHostEnvironmentBlock(values);
  assert.doesNotMatch(block, /本机兜底「杂项」目录/);
  assert.doesNotMatch(block, /兜底「杂项」目录：/);
});

test("host fallbackProjectDir renders under its host entry", () => {
  const values = crossHostOrchestratorSettingsSchema.parse({
    ...baseValues,
    targetHosts: [
      { label: "win-worker-01", serverId: "srv-1", os: "windows", fallbackProjectDir: "E:\\ai-workspace\\杂项" },
    ],
  });
  const block = renderHostEnvironmentBlock(values);
  assert.match(block, / {2}- 兜底「杂项」目录：`E:\\ai-workspace\\杂项`/);
});

test("section two enforces project-first selection with list_target_projects", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 二、")[1].split("# 三、")[0];
  assert.ok(section.includes("list_target_projects"), "section two must mention list_target_projects");
  assert.ok(section.includes("含空项目"), "section two must cover empty projects");
  assert.ok(section.includes("优先匹配目标主机已有项目"), "section two must prefer existing projects");
  assert.ok(section.includes('create_workspace(isolation: "local", projectId, path)'), "section two must give the local workspace creation contract");
  assert.ok(section.includes("杂项"), "section two must define the misc fallback");
  assert.ok(section.includes("recommendedFallback"), "section two must reference the tool recommendation");
});

test("section two forbids system and temp directories and requires user confirmation", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 二、")[1].split("# 三、")[0];
  assert.ok(section.includes("C:\\Users\\Public"), "section two must name C:\\Users\\Public as forbidden");
  assert.ok(section.includes("%TEMP%"), "section two must name %TEMP% as forbidden");
  assert.ok(section.includes("/tmp"), "section two must name /tmp as forbidden");
  assert.ok(section.includes("严禁"), "section two must carry the hard red line");
  assert.ok(section.includes("向用户确认目录"), "section two must stop and ask the user when nothing matches");
  assert.ok(section.includes("不得猜测或自行发明目录"), "section two must forbid inventing directories");
});

test("core rules still contain no hardcoded environment instance values", () => {
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /srv_[A-Za-z0-9_]+/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /cordis\.patch\.yml/);
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /DESKTOP-/);
});

test("fallback executor is builtin antigravity, not a legacy forms variant", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  assert.ok(section.includes("内置 `antigravity`"), "fallback must name builtin antigravity");
  assert.ok(section.includes("antigravity/<modelId>"), "create_agent example must use antigravity/<modelId>");
  assert.ok(section.includes("以目标主机 `paseo provider ls` 实际启用者为准"), "must defer to target host provider ls");
  assert.doesNotMatch(ORCHESTRATOR_CORE_RULES, /antigravity-/);
});

test("antigravity keeps full-access mode in selection and permission sections", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  assert.ok(section.includes('modeId: "full-access"'), "fallback contract must set full-access");
  assert.ok(
    section.includes('Antigravity（内置 `antigravity`）：`modeId: "full-access"`'),
    "permission section must pair builtin antigravity with full-access",
  );
});

test("remote-capable and local-only tool lists match the 0.20.3 hostTools contract", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 三、")[1].split("# 四、")[0];
  const remoteClause = section.split("支持 `serverId`")[0];
  for (const tool of [
    "create_agent",
    "send_agent_prompt",
    "get_agent_status",
    "get_agent_activity",
    "list_agents",
    "list_workspaces",
    "create_workspace",
    "inspect_workspace",
    "update_workspace",
  ]) {
    assert.ok(remoteClause.includes("`" + tool + "`"), "serverId clause must list " + tool);
  }
  const localClause = section.split("支持 `serverId`；")[1].split("只作用于主控所在的本机")[0];
  for (const tool of [
    "cancel_agent",
    "kill_agent",
    "archive_agent",
    "respond_to_permission",
    "list_pending_permissions",
    "update_agent",
    "set_agent_mode",
  ]) {
    assert.ok(localClause.includes("`" + tool + "`"), "local-only clause must list " + tool);
  }
});

test("remote model-switch guidance reflects 0.20.3 CLI agent update options", () => {
  const section = ORCHESTRATOR_CORE_RULES.split("# 四、")[1].split("# 五、")[0];
  assert.ok(section.includes("`update_agent` 只作用于本机"), "update_agent must be local-only");
  assert.ok(
    section.includes("CLI `paseo agent update` 只能改 `--name`/`--thinking`/`--label`，不能换模型或模式"),
    "CLI agent update options must be accurate for 0.20.3",
  );
});
