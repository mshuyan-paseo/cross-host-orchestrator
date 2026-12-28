/** R200 stage 2 — real Edge end-to-end UI verification for the DSH supplier policy section. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchHeadlessChromium } from "./launch-chromium.mjs";

const deferredCases = [];
const deferred = process.env.CHO_R200_VERIFY_HOST === "1";
function r200Test(name, fn) {
  if (deferred) deferredCases.push([name, fn]);
  else test(name, fn);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const hostFile = join(repoRoot, "tests", "ui-browser", "browser-host.jsx");
const bundle = await build({
  entryPoints: [join(repoRoot, "tests", "ui-browser", "fixture.jsx")],
  bundle: true,
  write: false,
  format: "iife",
  sourcemap: "inline",
  plugins: [{
    name: "browser-host",
    setup(builder) {
      builder.onResolve({ filter: /^(browser-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: "host", namespace: "browser-test" }));
      builder.onLoad({ filter: /.*/, namespace: "browser-test" }, () => ({ contents: readFileSync(hostFile, "utf8"), loader: "jsx", resolveDir: repoRoot }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{margin:0;padding:0;height:100%}body{font:14px system-ui;color:#1a1a1e;background:#fff}#root{height:100vh}</style><div id="root"></div><script>${bundle.outputFiles[0].text}</script>`;
const server = createServer((req, res) => { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(html); });
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const browser = await launchHeadlessChromium();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.setDefaultTimeout(15000);
const pageErrors = [];
const consoleErrors = [];
page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));
page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
await page.goto(`http://127.0.0.1:${server.address().port}`);
async function closeR200Browser() {
  const kill = () => browser.process()?.kill("SIGKILL");
  try { await Promise.race([browser.close(), new Promise((_, reject) => setTimeout(() => reject(new Error("browser close timeout")), 5000))]); } catch { try { kill(); } catch { /* gone */ } }
  server.closeAllConnections?.();
  try { await Promise.race([new Promise((ok) => server.close(ok)), new Promise((_, reject) => setTimeout(() => reject(new Error("server close timeout")), 5000))]); } catch { /* best effort */ }
}
if (!deferred) after(closeR200Browser);
export { closeR200Browser };
export const R200_EDGE_CASES = deferredCases;
const fx = (fn, arg) => page.evaluate(fn, arg);

const SHOT_DIR = process.env.CHO_R200_SCREENSHOT_DIR?.trim();
async function shot(name) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, name), fullPage: false });
}

/** Faithful DshPolicyView wire fixture: one supplier in each of available / cooldown / retired. */
function buildPolicyView(overrides = {}) {
  const now = Date.now();
  return {
    version: 1,
    role: "controller",
    generatedAt: now,
    authorityServerId: "srv_home",
    authorityEpoch: now,
    revision: 7,
    suppliers: [
      {
        canonicalSupplierId: "tokenplan", supplierId: "tokenplan", state: "available", probing: false, reason: null,
        startedAt: null, until: null, nextProbeAt: null, retiredAt: null, holding: false, remainingMs: 0, remainingSeconds: 0,
        lastSuccessAt: now - 20_000, lastProbeAt: now - 3_600_000, lastProbeClassification: "available",
      },
      {
        canonicalSupplierId: "deepseek", supplierId: "deepseek", state: "cooldown", probing: false, reason: "上游返回 503，供应商暂不可用",
        startedAt: now - 88_000, until: now + 212_000, nextProbeAt: now + 212_000, retiredAt: null, holding: false, remainingMs: 212_000, remainingSeconds: 212,
        lastSuccessAt: now - 600_000, lastProbeAt: now - 30_000, lastProbeClassification: "non_quota",
      },
      {
        canonicalSupplierId: "qwen", supplierId: "qwen", state: "retired", probing: false, reason: "额度耗尽：insufficient_quota（HTTP 402）",
        startedAt: null, until: null, nextProbeAt: null, retiredAt: now - 600_000, holding: false, remainingMs: 0, remainingSeconds: 0,
        lastSuccessAt: now - 900_000, lastProbeAt: now - 600_000, lastProbeClassification: "quota_exhausted",
      },
    ],
    facts: {
      lastRefreshedAt: now,
      hosts: [
        { serverId: "srv_home", label: "家-pc", status: "ok", lastOkAt: now, everReported: true },
        { serverId: "srv_cage", label: "cage", status: "unavailable", lastOkAt: null, everReported: false },
      ],
    },
    degradedAgCount: 2,
    pendingReminders: 0,
    lastRecovery: { supplierId: "tokenplan", at: now - 3_600_000, source: "probe", woken: 2, reminderScheduled: false },
    agTierCorrections: {
      count: 3,
      lastAt: now - 45_000,
      haltedAgents: [{ agentId: "fd293e7d-d52b-4ec6-ad87-9c8f363791c6", haltedAt: now - 20_000, until: now + 40_000 }],
    },
    manualClearHosts: [{ serverId: "srv_legacy", label: "旧工作机", suppliers: ["tokenplan"] }],
    ...overrides,
  };
}

async function mountDirect(view, options = {}) {
  await fx(async ({ view: nextView, themeName, compact, policyActionFailure, policyActionDeferred }) => {
    const theme = themeName === "dark" ? window.fixture.darkTheme : window.fixture.lightTheme;
    window.fixture.mount({ compact, theme, policyView: nextView, policyActionFailure, policyActionDeferred });
  }, { view, themeName: options.themeName ?? "light", compact: options.compact === true, policyActionFailure: options.policyActionFailure === true, policyActionDeferred: options.policyActionDeferred === true });
  await page.waitForSelector('[data-testid="dsh-policy-supplier-tokenplan"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="dsh-policy-section"]')?.textContent?.includes("可用"));
}

async function scrollSectionIntoView(block = "center") {
  await fx((mode) => { document.querySelector('[data-testid="dsh-policy-section"]')?.scrollIntoView({ block: mode, inline: "nearest" }); }, block);
  await new Promise((resolve) => setTimeout(resolve, 120));
}

r200Test("R200 UI desktop 1280×900 light: available / cooldown / retired render with native status tones, 「恢复可用」 only on restricted rows, screenshots", async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mountDirect(buildPolicyView(), { themeName: "light" });
  const read = async (id) => await page.textContent(`[data-testid="${id}"]`);
  assert.equal(await read("dsh-policy-status-tokenplan"), "可用");
  assert.equal(await read("dsh-policy-status-deepseek"), "冷却中");
  assert.equal(await read("dsh-policy-status-qwen"), "已停用（额度用完）");
  assert.match(await read("dsh-policy-supplier-deepseek"), /恢复可用/);
  assert.match(await read("dsh-policy-supplier-qwen"), /恢复可用/);
  assert.doesNotMatch(await read("dsh-policy-supplier-tokenplan"), /恢复可用/);
  assert.equal(await read("dsh-policy-meta"), "由本机主控统一管理");
  assert.doesNotMatch(await read("dsh-policy-meta"), /修订|纪元|权威节点/);
  assert.match(await page.getAttribute('[data-testid="dsh-policy-meta"]', "title"), /修订 7/);
  assert.match(await read("dsh-policy-summary"), /临时改用 Antigravity 的会话 2/);
  assert.doesNotMatch(await read("dsh-policy-summary"), /运行中降级 AG/);
  assert.match(await read("dsh-policy-supplier-deepseek"), /解除限制，并把临时改用 Antigravity 的会话切回 DSH/);
  assert.match(await read("dsh-policy-supplier-deepseek"), /下次自动检测/);
  assert.doesNotMatch(await read("dsh-policy-supplier-deepseek"), /下次探测|降级 AG|镜像/);
  assert.match(await read("dsh-policy-supplier-qwen"), /需手动恢复/);
  assert.doesNotMatch(await read("dsh-policy-supplier-qwen"), /人工恢复前持续阻断|已退役/);
  assert.equal(await read("dsh-policy-facts"), "DSH 状态来自 1 台主机");
  assert.doesNotMatch(await read("dsh-policy-facts"), /无法连接|降级|旧版|旧节点/);
  assert.match(await read("dsh-policy-probing-deepseek"), /剩余 03:32/);
  assert.match(await read("dsh-policy-last-recovery"), /最近恢复：tokenplan 检测正常，已通知 2 个会话切回/);
  // Cooldown restore is a secondary outline button; retired restore keeps the primary filled style.
  const buttonStyles = await fx(() => {
    const pick = (id) => {
      const button = document.querySelector(`[data-testid="${id}"]`);
      const label = button.querySelector("span");
      const style = getComputedStyle(button);
      return { background: style.backgroundColor, borderColor: style.borderTopColor, borderWidth: style.borderTopWidth, text: getComputedStyle(label).color };
    };
    return { cooldown: pick("dsh-policy-restore-deepseek"), retired: pick("dsh-policy-restore-qwen") };
  });
  assert.notEqual(buttonStyles.cooldown.background, buttonStyles.retired.background, "cooldown and retired buttons must differ visually");
  assert.equal(buttonStyles.cooldown.background, "rgba(0, 0, 0, 0)");
  assert.equal(buttonStyles.cooldown.borderWidth, "1px");
  assert.equal(buttonStyles.retired.background, "rgb(32, 116, 74)");
  assert.equal(buttonStyles.retired.text, "rgb(255, 255, 255)");
  assert.equal(buttonStyles.cooldown.text, "rgb(32, 116, 74)");
  // Real computed colours come from the host theme tokens.
  const tones = await fx(() => {
    const pick = (id) => getComputedStyle(document.querySelector(`[data-testid="${id}"]`)).color;
    return { available: pick("dsh-policy-status-tokenplan"), cooldown: pick("dsh-policy-status-deepseek"), retired: pick("dsh-policy-status-qwen") };
  });
  assert.notEqual(tones.available, tones.cooldown);
  assert.notEqual(tones.cooldown, tones.retired);
  const layout = await fx(() => {
    const section = document.querySelector('[data-testid="dsh-policy-section"]');
    const rect = section.getBoundingClientRect();
    return { left: rect.left, right: rect.right, width: rect.width, overflow: section.scrollWidth - section.clientWidth, vw: window.innerWidth };
  });
  assert.ok(layout.left >= 0 && layout.right <= layout.vw + 0.5, "section stays inside desktop viewport");
  assert.ok(layout.overflow <= 1, "no horizontal overflow inside section");
  await scrollSectionIntoView();
  await shot("r200-dsh-policy-desktop-light-v3.png");
  await fx(() => window.fixture.unmount());
});

r200Test("R200 UI desktop dark: same three states remain legible with dark host tokens, screenshot", async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mountDirect(buildPolicyView(), { themeName: "dark" });
  assert.equal(await page.textContent('[data-testid="dsh-policy-status-tokenplan"]'), "可用");
  assert.equal(await page.textContent('[data-testid="dsh-policy-status-deepseek"]'), "冷却中");
  assert.equal(await page.textContent('[data-testid="dsh-policy-status-qwen"]'), "已停用（额度用完）");
  await scrollSectionIntoView();
  await shot("r200-dsh-policy-desktop-dark-v3.png");
  await fx(() => window.fixture.unmount());
});

r200Test("R200 UI restore click: real button invokes dsh-policy-action restore, flips row to available, removes its button and updates revision; failure keeps state", async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mountDirect(buildPolicyView(), { themeName: "light" });
  await page.click('[data-testid="dsh-policy-restore-qwen"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="dsh-policy-status-qwen"]')?.textContent === "可用");
  const actions = await fx(() => window.fixture.r200.actions);
  assert.deepEqual(actions.map((entry) => entry.input), [{ action: "restore", supplier: "qwen" }]);
  assert.equal(await page.textContent('[data-testid="dsh-policy-meta"]'), "由本机主控统一管理");
  assert.match(await page.getAttribute('[data-testid="dsh-policy-meta"]', "title"), /修订 8/);
  assert.equal(await page.locator('[data-testid="dsh-policy-restore-qwen"]').count(), 0);
  assert.match(await page.textContent('[data-testid="dsh-policy-last-recovery"]'), /qwen/);
  await fx(() => window.fixture.unmount());

  // Failure path: RPC rejects → row stays cooldown, action was attempted, no local optimism.
  await mountDirect(buildPolicyView(), { themeName: "light", policyActionFailure: true });
  // The R144 shell overlays its decorative main pane headlessly; click the real button element directly.
  await page.locator('[data-testid="dsh-policy-restore-deepseek"]').evaluate((element) => element.click());
  await page.waitForFunction(() => window.fixture.r200.actions.length === 1);
  assert.equal(await page.textContent('[data-testid="dsh-policy-status-deepseek"]'), "冷却中");
  assert.equal(await page.locator('[data-testid="dsh-policy-restore-deepseek"]').count(), 1);
  await fx(() => window.fixture.unmount());
});

r200Test("R200 UI mobile 390×844 light: three states and 「恢复可用」 fit without horizontal overflow, screenshot", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mountDirect(buildPolicyView(), { themeName: "light", compact: true });
  for (const id of ["tokenplan", "deepseek", "qwen"]) {
    assert.ok(await page.locator(`[data-testid="dsh-policy-supplier-${id}"]`).isVisible(), `${id} row visible on mobile`);
  }
  assert.equal(await page.locator('[data-testid="dsh-policy-restore-deepseek"]').isVisible(), true);
  assert.equal(await page.locator('[data-testid="dsh-policy-restore-qwen"]').isVisible(), true);
  const layout = await fx(() => {
    const section = document.querySelector('[data-testid="dsh-policy-section"]');
    const rect = section.getBoundingClientRect();
    const rows = [...section.querySelectorAll('[data-testid^="dsh-policy-supplier-"]')].map((row) => ({ id: row.getAttribute("data-testid"), overflow: row.scrollWidth - row.clientWidth, right: row.getBoundingClientRect().right }));
    return { left: rect.left, right: rect.right, width: rect.width, overflow: section.scrollWidth - section.clientWidth, rows, vw: window.innerWidth };
  });
  assert.ok(layout.left >= 0 && layout.right <= layout.vw + 0.5, "section stays inside 390px viewport");
  assert.ok(layout.overflow <= 1, "section has no horizontal overflow on mobile");
  for (const row of layout.rows) {
    assert.ok(row.overflow <= 1, `${row.id} does not overflow horizontally`);
    assert.ok(row.right <= layout.vw + 0.5, `${row.id} stays inside viewport`);
  }
  await scrollSectionIntoView("start");
  await shot("r200-dsh-policy-mobile-light-v3.png");
  await fx(() => window.fixture.unmount());
});

r200Test("R200 UI mobile 390×844 dark: same states legible, screenshot", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mountDirect(buildPolicyView(), { themeName: "dark", compact: true });
  assert.equal(await page.textContent('[data-testid="dsh-policy-status-qwen"]'), "已停用（额度用完）");
  assert.equal(await page.locator('[data-testid="dsh-policy-restore-qwen"]').isVisible(), true);
  await scrollSectionIntoView("start");
  await shot("r200-dsh-policy-mobile-dark-v3.png");
  await fx(() => window.fixture.unmount());
});

r200Test("R200 UI contributes through real index.client.tsx: each host installation binds client.rpc, view call reaches get-dsh-policy-view and restore reaches dsh-policy-action", async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const view = buildPolicyView();
  await fx(async (nextView) => {
    await window.fixture.mountHostResources({
      hosts: [{ serverId: "srv_home", label: "家-pc" }],
      policyViews: { srv_home: nextView },
      syncSettings: true,
      themeName: "light",
    });
  }, view);
  await page.waitForSelector('[data-testid="dsh-policy-supplier-qwen"]');
  assert.equal(await page.textContent('[data-testid="dsh-policy-status-deepseek"]'), "冷却中");
  // The R144 shell overlays its decorative main pane headlessly; click the real button element directly.
  await page.locator('[data-testid="dsh-policy-restore-deepseek"]').evaluate((element) => element.click());
  await page.waitForFunction(() => document.querySelector('[data-testid="dsh-policy-status-deepseek"]')?.textContent === "可用");
  const state = await fx(() => ({
    invocations: window.fixture.r144.invocations.filter((entry) => entry.name.includes("dsh-policy")).map((entry) => `${entry.serverId}:${entry.name}`),
    actions: window.fixture.r144.policyActions,
  }));
  assert.ok(state.invocations.includes("srv_home:cross-host-orchestrator.get-dsh-policy-view"));
  assert.ok(state.invocations.includes("srv_home:cross-host-orchestrator.dsh-policy-action"));
  assert.deepEqual(state.actions.map((entry) => entry.input), [{ action: "restore", supplier: "deepseek" }]);
  await fx(() => window.fixture.unmount());
  assert.deepEqual(pageErrors, []);
});

r200Test("R200 UI read-only worker mirror shows state but removes restore controls", async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mountDirect(buildPolicyView({ role: "worker", authorityServerId: "srv_home" }), { themeName: "light" });
  assert.equal(await page.textContent('[data-testid="dsh-policy-meta"]'), "由主控统一管理（本机只读）");
  assert.ok(await page.locator('[data-testid="dsh-policy-readonly"]').isVisible());
  assert.equal(await page.locator('[data-testid="dsh-policy-restore-qwen"]').count(), 0);
  await fx(() => window.fixture.unmount());
});

r200Test("R200 UI facts health: cage without dsh-orchestrator + three healthy Windows hosts shows neutral text, no warning; one previously reporting host failing turns yellow", async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const now = Date.now();
  const healthy = buildPolicyView({
    facts: {
      lastRefreshedAt: now,
      hosts: [
        { serverId: "srv_win1", label: "家-pc", status: "ok", lastOkAt: now, everReported: true },
        { serverId: "srv_win2", label: "公司-pc", status: "ok", lastOkAt: now, everReported: true },
        { serverId: "srv_win3", label: "测试-pc", status: "ok", lastOkAt: now, everReported: true },
        { serverId: "srv_cage", label: "cage", status: "unavailable", lastOkAt: null, everReported: false },
      ],
    },
  });
  await mountDirect(healthy, { themeName: "light" });
  assert.equal(await page.textContent('[data-testid="dsh-policy-facts"]'), "DSH 状态来自 3 台主机");
  assert.doesNotMatch(await page.textContent('[data-testid="dsh-policy-facts"]'), /无法连接|警告|异常|cage|旧版|未安装/);
  const normalColor = await fx(() => getComputedStyle(document.querySelector('[data-testid="dsh-policy-facts"]')).color);
  assert.equal(normalColor, "rgb(113, 113, 122)", "healthy summary uses neutral foregroundMuted");
  await fx(() => window.fixture.unmount());

  const degraded = buildPolicyView({
    facts: {
      lastRefreshedAt: now,
      hosts: [
        { serverId: "srv_win1", label: "家-pc", status: "ok", lastOkAt: now, everReported: true },
        { serverId: "srv_win2", label: "公司-pc", status: "unavailable", lastOkAt: now - 120_000, everReported: true },
        { serverId: "srv_win3", label: "测试-pc", status: "ok", lastOkAt: now, everReported: true },
        { serverId: "srv_cage", label: "cage", status: "unavailable", lastOkAt: null, everReported: false },
      ],
    },
  });
  await mountDirect(degraded, { themeName: "light" });
  const warningText = await page.textContent('[data-testid="dsh-policy-facts"]');
  assert.equal(warningText, "DSH 状态来自 2 台主机 · 1 台曾正常上报的主机当前无法连接");
  const warningColor = await fx(() => getComputedStyle(document.querySelector('[data-testid="dsh-policy-facts"]')).color);
  assert.equal(warningColor, "rgb(26, 26, 30)", "light warning text uses the host foreground token; yellow stays on decorative tokens only");
  assert.notEqual(warningColor, normalColor);
  await fx(() => window.fixture.unmount());
});

r200Test("R200 UI legacy host without the new RPC shows a graceful inline error instead of crashing", async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await fx(async () => {
    await window.fixture.mountHostResources({
      hosts: [{ serverId: "srv_old", label: "旧节点" }],
      failures: ["srv_old"],
      syncSettings: true,
      themeName: "light",
    });
  });
  await page.waitForSelector('[data-testid="dsh-policy-error"]');
  const errorText = await page.textContent('[data-testid="dsh-policy-error"]');
  assert.match(errorText, /读取 DSH 策略视图失败/);
  assert.match(errorText, /旧节点可能尚未提供/);
  await fx(() => window.fixture.unmount());
  assert.deepEqual(pageErrors, []);
});

r200Test("R200 UI S1 plain Chinese reasons and errors keep raw codes only in tooltips and never expose internal RPC names in error text", async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mountDirect(buildPolicyView(), { themeName: "light" });
  const read = async (id) => await page.textContent(`[data-testid="${id}"]`);
  const cooldownReason = await read("dsh-policy-reason-deepseek");
  assert.match(cooldownReason, /原因：供应商暂时不可用/);
  assert.doesNotMatch(cooldownReason, /503|上游返回|non_quota|supplier_unavailable/);
  assert.match(cooldownReason, /最近检测 .*（供应商暂时不可用）/);
  const cooldownTitle = await page.getAttribute('[data-testid="dsh-policy-reason-deepseek"]', "title");
  assert.match(cooldownTitle, /上游返回 503，供应商暂不可用/);
  assert.match(cooldownTitle, /non_quota/);
  const retiredReason = await read("dsh-policy-reason-qwen");
  assert.match(retiredReason, /原因：额度用完/);
  assert.doesNotMatch(retiredReason, /insufficient_quota|quota_exhausted|HTTP 402|额度耗尽/);
  assert.match(retiredReason, /最近检测（额度用完）/);
  const retiredTitle = await page.getAttribute('[data-testid="dsh-policy-reason-qwen"]', "title");
  assert.match(retiredTitle, /额度耗尽：insufficient_quota（HTTP 402）/);
  assert.match(retiredTitle, /quota_exhausted/);
  await fx(() => window.fixture.unmount());

  // View RPC failure: visible copy is plain Chinese; only the tooltip carries the RPC name and raw error.
  await fx(async () => {
    await window.fixture.mountHostResources({
      hosts: [{ serverId: "srv_old", label: "旧节点" }], failures: ["srv_old"], syncSettings: true, themeName: "light",
    });
  });
  await page.waitForSelector('[data-testid="dsh-policy-error"]');
  const viewError = await page.textContent('[data-testid="dsh-policy-error"]');
  assert.match(viewError, /读取 DSH 策略视图失败/);
  assert.match(viewError, /旧节点可能尚未提供该能力/);
  assert.doesNotMatch(viewError, /cross-host-orchestrator|get-dsh-policy-view|simulated failure|rpc/i);
  const viewErrorTitle = await page.getAttribute('[data-testid="dsh-policy-error"]', "title");
  assert.match(viewErrorTitle, /cross-host-orchestrator\.get-dsh-policy-view/);
  assert.match(viewErrorTitle, /simulated failure for srv_old/);
  await fx(() => window.fixture.unmount());

  // Restore failure: inline friendly message, raw technical cause only in title, row stays restricted.
  await mountDirect(buildPolicyView(), { themeName: "light", policyActionFailure: true });
  await page.locator('[data-testid="dsh-policy-restore-deepseek"]').evaluate((element) => element.click());
  await page.waitForSelector('[data-testid="dsh-policy-error"]');
  const actionError = await page.textContent('[data-testid="dsh-policy-error"]');
  assert.match(actionError, /恢复可用失败，请稍后重试或检查主控节点连接/);
  assert.doesNotMatch(actionError, /simulated|dsh-policy-action|cross-host-orchestrator/i);
  assert.match(await page.getAttribute('[data-testid="dsh-policy-error"]', "title"), /simulated dsh policy action failure/);
  assert.equal(await page.textContent('[data-testid="dsh-policy-status-deepseek"]'), "冷却中");
  await fx(() => window.fixture.unmount());
  assert.deepEqual(pageErrors, []);
});

r200Test("R200 UI S2 light warning/secondary small text reaches 4.5 contrast with host tokens while dark theme tokens stay unchanged", async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const now = Date.now();
  const degraded = buildPolicyView({
    facts: {
      lastRefreshedAt: now,
      hosts: [
        { serverId: "srv_win1", label: "家-pc", status: "ok", lastOkAt: now, everReported: true },
        { serverId: "srv_win2", label: "公司-pc", status: "unavailable", lastOkAt: now - 120_000, everReported: true },
        { serverId: "srv_win3", label: "测试-pc", status: "ok", lastOkAt: now, everReported: true },
      ],
    },
  });
  const inspect = async (themeName) => {
    await mountDirect(degraded, { themeName });
    const result = await fx(() => {
      const parse = (css) => {
        if (css.startsWith("#")) {
          const h = css.length === 4 ? css.slice(1).split("").map((c) => c + c).join("") : css.slice(1, 7);
          return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(css.length === 9 ? [parseInt(css.slice(7, 9), 16) / 255] : [1]);
        }
        const m = css.match(/rgba?\(([^)]+)\)/);
        if (!m) throw new Error(`unparsed css color ${css}`);
        const parts = m[1].split(",").map((part) => parseFloat(part));
        return [parts[0], parts[1], parts[2], parts[3] ?? 1];
      };
      const composite = (top, bottom) => [0, 1, 2].map((i) => top[i] * top[3] + bottom[i] * (1 - top[3])).concat(1);
      const background = (element) => {
        const layers = [];
        for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
          const rgba = parse(getComputedStyle(node).backgroundColor);
          if (rgba[3] > 0) layers.push(rgba);
        }
        let color = [255, 255, 255, 1];
        for (const layer of layers.reverse()) color = composite(layer, color);
        return color;
      };
      const luminance = (rgba) => {
        const [r, g, b] = rgba.slice(0, 3).map((value) => {
          const c = value / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const inspectId = (id) => {
        const element = document.querySelector(`[data-testid="${id}"]`);
        if (!element) throw new Error(`missing ${id}`);
        const color = getComputedStyle(element).color;
        const bg = background(element);
        const fg = parse(color).slice(0, 3);
        const l1 = luminance(fg); const l2 = luminance(bg);
        return { color, background: `rgb(${bg[0].toFixed(0)}, ${bg[1].toFixed(0)}, ${bg[2].toFixed(0)})`, ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05) };
      };
      return {
        facts: inspectId("dsh-policy-facts"),
        meta: inspectId("dsh-policy-meta"),
        summaryCooldown: inspectId("dsh-policy-summary-cooldown"),
        degradedCount: inspectId("dsh-policy-degraded-count"),
        cooldownStatus: inspectId("dsh-policy-status-deepseek"),
        cooldownReason: inspectId("dsh-policy-reason-deepseek"),
        correctingCount: inspectId("dsh-policy-ag-correction-count"),
        correctingHint: inspectId("dsh-policy-ag-hint"),
        haltedWarning: inspectId("dsh-policy-ag-halted-0"),
        manualWarning: inspectId("dsh-policy-manual-clear-srv_legacy"),
      };
    });
    await fx(() => window.fixture.unmount());
    return result;
  };
  const light = await inspect("light");
  for (const [name, sample] of Object.entries(light)) assert.ok(sample.ratio >= 4.5, `light ${name} contrast ${sample.ratio.toFixed(2)} [${sample.color} on ${sample.background}] must be >= 4.5`);
  assert.equal(light.facts.color, "rgb(26, 26, 30)", "light warning uses host foreground token, decorative yellow stays on borders/backgrounds");
  assert.equal(light.summaryCooldown.color, "rgb(26, 26, 30)");
  assert.equal(light.cooldownStatus.color, "rgb(26, 26, 30)");
  assert.equal(light.degradedCount.color, "rgb(26, 26, 30)", "secondary pill on surface2 uses foreground in light for >=4.5");
  assert.equal(light.meta.color, "rgb(113, 113, 122)", "light secondary text remains host foregroundMuted where it already passes");
  assert.equal(light.haltedWarning.color, "rgb(26, 26, 30)");
  assert.equal(light.manualWarning.color, "rgb(26, 26, 30)");
  assert.ok(light.haltedWarning.ratio > 12 && light.manualWarning.ratio > 12, "warning banners have a wide contrast margin");

  const dark = await inspect("dark");
  assert.equal(dark.facts.color, "rgb(251, 191, 36)", "dark warning text keeps host statusWarning token unchanged");
  assert.equal(dark.summaryCooldown.color, "rgb(251, 191, 36)");
  assert.equal(dark.cooldownStatus.color, "rgb(251, 191, 36)");
  assert.equal(dark.haltedWarning.color, "rgb(251, 191, 36)");
  assert.equal(dark.manualWarning.color, "rgb(251, 191, 36)");
  assert.equal(dark.meta.color, "rgb(161, 161, 170)", "dark secondary text keeps foregroundMuted unchanged");
  assert.equal(dark.degradedCount.color, "rgb(161, 161, 170)", "dark secondary pill keeps muted token unchanged");
  for (const [name, sample] of Object.entries(dark)) assert.ok(sample.ratio >= 4.5, `dark ${name} contrast ${sample.ratio.toFixed(2)} must stay >= 4.5`);
});

r200Test("R200 UI S3 while one supplier restores every other restore button is visibly disabled with a reason, ignores clicks and sends no extra action; enabling resumes control", async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mountDirect(buildPolicyView(), { themeName: "light", policyActionDeferred: true });
  await page.locator('[data-testid="dsh-policy-restore-deepseek"]').evaluate((element) => element.click());
  await page.waitForFunction(() => document.querySelector('[data-testid="dsh-policy-restore-qwen"]')?.getAttribute("aria-disabled") === "true");
  assert.deepEqual((await fx(() => window.fixture.r200.actions)).map((entry) => entry.input), [{ action: "restore", supplier: "deepseek" }]);
  const pending = await fx(() => {
    const pick = (id) => {
      const button = document.querySelector(`[data-testid="${id}"]`);
      const style = getComputedStyle(button);
      return { ariaDisabled: button.getAttribute("aria-disabled"), title: button.getAttribute("title"), cursor: style.cursor, borderColor: style.borderTopColor, background: style.backgroundColor, text: button.textContent, textColor: getComputedStyle(button.querySelector("span")).color, opacity: style.opacity };
    };
    return {
      busy: pick("dsh-policy-restore-deepseek"),
      other: pick("dsh-policy-restore-qwen"),
      otherRow: document.querySelector('[data-testid="dsh-policy-supplier-qwen"]').textContent,
      otherHintTitle: document.querySelector('[data-testid="dsh-policy-restore-qwen"]')?.closest('[data-testid="dsh-policy-supplier-qwen"]')?.querySelector('[data-testid="dsh-policy-restore-hint-qwen"]')?.getAttribute("title"),
    };
  });
  assert.equal(pending.busy.ariaDisabled, "true");
  assert.match(pending.busy.text, /正在恢复…/);
  assert.equal(pending.other.ariaDisabled, "true", "other supplier restore is explicitly disabled");
  assert.equal(pending.other.text, "恢复可用");
  assert.equal(pending.other.cursor, "default");
  assert.match(pending.other.title, /正在恢复另一个供应商/);
  assert.match(pending.otherRow, /正在恢复另一个供应商，请等待其完成后再操作/);
  assert.match(pending.otherHintTitle, /恢复完成后才能操作/);
  assert.notEqual(pending.other.borderColor, "rgb(32, 116, 74)", "disabled outline no longer looks actionable accent");
  assert.notEqual(pending.other.textColor, "rgb(32, 116, 74)", "disabled button text uses the muted token, not actionable accent");
  // A disabled button must ignore DOM clicks (no second action, no silent-looking enabled state).
  await page.locator('[data-testid="dsh-policy-restore-qwen"]').evaluate((element) => element.click());
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual((await fx(() => window.fixture.r200.actions)).map((entry) => entry.input), [{ action: "restore", supplier: "deepseek" }]);
  assert.equal(await page.textContent('[data-testid="dsh-policy-status-deepseek"]'), "冷却中");
  assert.equal(await fx(() => window.fixture.r200.releasePendingActions()), 1);
  await page.waitForFunction(() => document.querySelector('[data-testid="dsh-policy-status-deepseek"]')?.textContent === "可用");
  await page.waitForFunction(() => document.querySelector('[data-testid="dsh-policy-restore-qwen"]')?.getAttribute("aria-disabled") !== "true");
  assert.equal(await page.getAttribute('[data-testid="dsh-policy-restore-qwen"]', "aria-disabled"), null);
  assert.doesNotMatch(await page.textContent('[data-testid="dsh-policy-supplier-qwen"]'), /正在恢复另一个供应商/);
  await fx(() => window.fixture.r200.setActionDeferred(false));
  await page.locator('[data-testid="dsh-policy-restore-qwen"]').evaluate((element) => element.click());
  await page.waitForFunction(() => document.querySelector('[data-testid="dsh-policy-status-qwen"]')?.textContent === "可用");
  assert.deepEqual((await fx(() => window.fixture.r200.actions)).map((entry) => entry.input), [{ action: "restore", supplier: "deepseek" }, { action: "restore", supplier: "qwen" }]);
  await fx(() => window.fixture.unmount());
  assert.deepEqual(pageErrors, []);
});

r200Test("R200 UI A4 corrections and A3 legacy manual-clear cards expose count, latest correction time, halt warning and host names clearly without raw error codes", async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mountDirect(buildPolicyView(), { themeName: "light" });
  const read = async (id) => await page.textContent(`[data-testid="${id}"]`);
  assert.match(await read("dsh-policy-ag-correction-count"), /已自动纠正派发会话档位 3 次/);
  assert.match(await read("dsh-policy-ag-correction-count"), /最近纠正 \d{2}:\d{2}:\d{2}/);
  assert.match(await read("dsh-policy-ag-hint"), /仅处理带派发标记的 Antigravity 会话；手工会话和顶层主控不会调整/);
  const halted = await read("dsh-policy-ag-halted-0");
  assert.match(halted, /自动纠正已暂停/);
  assert.match(halted, /fd293e7d-d52b-4ec6-ad87-9c8f363791c6/);
  assert.match(halted, /等待窗口重置/);
  assert.match(halted, /请手动检查该会话档位/);
  assert.doesNotMatch(halted, /quota_exhausted|supplier_unavailable|#[0-9a-f]{6}/i);
  const haltedTitle = await page.getAttribute('[data-testid="dsh-policy-ag-halted-0"]', "title");
  assert.match(haltedTitle, /haltedAt=/); assert.match(haltedTitle, /until=/);
  const manualTitle = await read("dsh-policy-manual-clear-title");
  assert.match(manualTitle, /旧版工作机需手动清除熔断/);
  assert.doesNotMatch(manualTitle, /quota|exhausted|supplier|RPC|cross-host/i);
  const manual = await read("dsh-policy-manual-clear-srv_legacy");
  assert.match(manual, /旧工作机/);
  assert.match(manual, /tokenplan/);
  assert.match(manual, /该主机的旧版熔断需手动清除/);
  assert.match(manual, /升级 dsh-orchestrator/);
  assert.match(manual, /在该主机手动清除/);
  assert.doesNotMatch(manual, /supplier_unavailable|unsupported|not_supported|error|failed/i);
  assert.match(await page.getAttribute('[data-testid="dsh-policy-manual-clear-srv_legacy"]', "title"), /serverId=srv_legacy/);
  const layout = await fx(() => {
    const section = document.querySelector('[data-testid="dsh-policy-section"]');
    const rect = section.getBoundingClientRect();
    return { left: rect.left, right: rect.right, overflow: section.scrollWidth - section.clientWidth, vw: window.innerWidth };
  });
  assert.ok(layout.left >= 0 && layout.right <= layout.vw + 0.5);
  assert.ok(layout.overflow <= 1, "new warning cards do not cause horizontal overflow");
  await fx(() => window.fixture.unmount());
});
