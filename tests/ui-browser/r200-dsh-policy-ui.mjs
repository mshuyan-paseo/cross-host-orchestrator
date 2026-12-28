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
        lastSuccessAt: now - 600_000, lastProbeAt: null, lastProbeClassification: null,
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
    ...overrides,
  };
}

async function mountDirect(view, options = {}) {
  await fx(async ({ view: nextView, themeName, compact, policyActionFailure }) => {
    const theme = themeName === "dark" ? window.fixture.darkTheme : window.fixture.lightTheme;
    window.fixture.mount({ compact, theme, policyView: nextView, policyActionFailure });
  }, { view, themeName: options.themeName ?? "light", compact: options.compact === true, policyActionFailure: options.policyActionFailure === true });
  await page.waitForSelector('[data-testid="dsh-policy-supplier-tokenplan"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="dsh-policy-section"]')?.textContent?.includes("可用"));
}

async function scrollSectionIntoView() {
  await fx(() => { document.querySelector('[data-testid="dsh-policy-section"]')?.scrollIntoView({ block: "center", inline: "nearest" }); });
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
  await shot("r200-dsh-policy-desktop-light-v2.png");
  await fx(() => window.fixture.unmount());
});

r200Test("R200 UI desktop dark: same three states remain legible with dark host tokens, screenshot", async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mountDirect(buildPolicyView(), { themeName: "dark" });
  assert.equal(await page.textContent('[data-testid="dsh-policy-status-tokenplan"]'), "可用");
  assert.equal(await page.textContent('[data-testid="dsh-policy-status-deepseek"]'), "冷却中");
  assert.equal(await page.textContent('[data-testid="dsh-policy-status-qwen"]'), "已停用（额度用完）");
  await scrollSectionIntoView();
  await shot("r200-dsh-policy-desktop-dark-v2.png");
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
  await scrollSectionIntoView();
  await shot("r200-dsh-policy-mobile-light-v2.png");
  await fx(() => window.fixture.unmount());
});

r200Test("R200 UI mobile 390×844 dark: same states legible, screenshot", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mountDirect(buildPolicyView(), { themeName: "dark", compact: true });
  assert.equal(await page.textContent('[data-testid="dsh-policy-status-qwen"]'), "已停用（额度用完）");
  assert.equal(await page.locator('[data-testid="dsh-policy-restore-qwen"]').isVisible(), true);
  await scrollSectionIntoView();
  await shot("r200-dsh-policy-mobile-dark-v2.png");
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
  assert.equal(warningColor, "rgb(212, 164, 74)", "only a previously-reporting host failing turns the warning yellow");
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
