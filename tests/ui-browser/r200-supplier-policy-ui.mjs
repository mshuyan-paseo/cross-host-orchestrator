/** R200 — real headless browser verification for DSH supplier cooldown/retired cards and one-click restore. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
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
const html = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;height:100%}body{font:14px system-ui;color:#1a1a1e;background:#fff}#root{height:100vh}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll("</script", "<\\/script")}</script>`;
const server = createServer((req, res) => { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(html); });
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const browser = await launchHeadlessChromium();
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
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

const HOST_ID = "srv-local";
const HOST_LABEL = "本机主控";

function r200Fixtures() {
  const now = Date.now();
  const snapshot = {
    serverId: HOST_ID,
    hostname: "controller-host",
    platform: "win32",
    cpuCores: 8,
    cpuUsageRatio: 0.12,
    cpuUsedCores: 1,
    cpuPercent: 12,
    cpuReady: true,
    cpuAvg60s: 0.12,
    cpuAvg60sSpanMs: 60_000,
    totalMemMB: 32_768,
    availMemMB: 24_576,
    usedMemMB: 8_192,
    memUsageRatio: 0.25,
    memPercent: 25,
    containerCapped: false,
    capacityState: "open",
    hostRole: "interactive",
    runningCount: 0,
    dshRunningCount: 0,
    sampledAt: now,
  };
  const supplierViews = [
    {
      supplier: "OpenRouter",
      key: "openrouter",
      state: "cooldown",
      reason: "502 Bad Gateway upstream",
      since: now,
      cooldownUntil: now + 300_000,
      retiredAt: null,
      updatedAt: now,
      remainingMs: 300_000,
      remainingSeconds: 300,
    },
    {
      supplier: "DeepSeek Direct",
      key: "deepseek direct",
      state: "retired",
      reason: "insufficient_quota / 余额不足",
      since: now - 60_000,
      cooldownUntil: null,
      retiredAt: now - 60_000,
      updatedAt: now - 60_000,
      remainingMs: 0,
      remainingSeconds: 0,
    },
  ];
  const view = {
    version: 1,
    role: "controller",
    generatedAt: new Date(now).toISOString(),
    doorbellPaused: false,
    summaryLine: "当前无任务被主机资源卡住 · 暂无运行中会话",
    hosts: [{
      serverId: HOST_ID,
      label: HOST_LABEL,
      isLocal: true,
      isController: true,
      online: true,
      cpuReady: true,
      cpuPercent: 12,
      cpuAvg60s: 0.12,
      cpuCores: 8,
      cpuUsedCores: 1,
      memPercent: 25,
      memUsedGB: 8,
      memTotalGB: 32,
      availMemMB: 24_576,
      runningCount: 0,
      dshRunningCount: 0,
      stale: false,
      error: null,
      statusText: "主控机",
      statusTone: "controller",
    }],
    doorbells: [],
  };
  return {
    hosts: [{ serverId: HOST_ID, label: HOST_LABEL, status: "online" }],
    snapshots: { [HOST_ID]: snapshot },
    views: { [HOST_ID]: view },
    dshPolicyViews: { [HOST_ID]: { dshSuppliers: supplierViews } },
  };
}

async function mountWithSuppliers({ syncSettings }) {
  const fixtures = r200Fixtures();
  await page.setViewportSize({ width: 1200, height: 900 });
  await fx(async (input) => { await window.fixture.mountHostResources(input); }, {
    mobile: false,
    compact: false,
    themeName: "light",
    hosts: fixtures.hosts,
    snapshots: fixtures.snapshots,
    views: fixtures.views,
    dshPolicyViews: fixtures.dshPolicyViews,
    showTopSlot: false,
    sidebarWidth: 320,
    syncSettings,
  });
  await page.waitForFunction(() => {
    const runtime = globalThis[Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1")];
    const state = runtime?.getState?.();
    return Boolean(state?.dshSuppliers && state.dshSuppliers.length === 2);
  }, null, { timeout: 8000 });
}

r200Test("R200 real Edge settings: renders cooling + retired DSH supplier cards with countdown/reason and real 恢复可用 clicks refresh UI + Toast via dedicated restore-dsh-supplier RPC", async () => {
  await mountWithSuppliers({ syncSettings: true });
  const panel = page.locator('[data-r164-sync-settings]');
  await panel.getByTestId("dsh-supplier-policy-summary-card").waitFor({ state: "visible" });
  await panel.getByTestId("dsh-supplier-card-openrouter").waitFor({ state: "visible" });
  await panel.getByTestId("dsh-supplier-card-deepseek-direct").waitFor({ state: "visible" });
  const coolingText = await panel.getByTestId("dsh-supplier-card-openrouter").innerText();
  assert.match(coolingText, /OpenRouter/);
  assert.match(coolingText, /冷却中/);
  assert.match(coolingText, /剩余 \d+ 分 \d+ 秒/);
  assert.match(coolingText, /到期后自动恢复/);
  assert.match(coolingText, /502 Bad Gateway upstream/);
  const retiredText = await panel.getByTestId("dsh-supplier-card-deepseek-direct").innerText();
  assert.match(retiredText, /DeepSeek Direct/);
  assert.match(retiredText, /已退役/);
  assert.match(retiredText, /额度耗尽/);
  assert.match(retiredText, /insufficient_quota \/ 余额不足/);
  assert.match(retiredText, /退役时间/);
  assert.match(await panel.innerText(), /当前 2 家 DSH 供应商受限/);

  // Real click on the cooling supplier's "恢复可用" button.
  await panel.getByTestId("dsh-supplier-card-openrouter").getByRole("button", { name: "恢复可用", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="dsh-supplier-card-openrouter"]'));
  assert.equal(await panel.getByTestId("dsh-supplier-card-deepseek-direct").isVisible(), true, "other retired supplier stays visible");
  const callsAfterCooling = await fx(() => window.fixture.r144.policyRestoreCalls);
  assert.deepEqual(callsAfterCooling.at(-1)?.input, { supplier: "OpenRouter" });
  assert.ok(callsAfterCooling.at(-1)?.serverId === HOST_ID);
  const toastsAfterCooling = await fx(() => window.__toastShows);
  assert.ok(toastsAfterCooling.some((toast) => toast.variant === "success" && toast.message.includes("OpenRouter") && toast.message.includes("已恢复")));
  const invocations = await fx(() => window.fixture.r144.invocations);
  assert.ok(invocations.some((entry) => entry.serverId === HOST_ID && entry.name === "cross-host-orchestrator.restore-dsh-supplier"));
  assert.equal(invocations.some((entry) => entry.name === "cross-host-orchestrator.set-scheduler-control"), false, "policy restore must not ride the old scheduler control RPC");
  assert.ok(invocations.some((entry) => entry.name === "cross-host-orchestrator.get-dsh-supplier-policy-view"));

  // Real click on the retired supplier's button clears the last card and refreshes summary.
  await panel.getByTestId("dsh-supplier-card-deepseek-direct").getByRole("button", { name: "恢复可用", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="dsh-supplier-card-deepseek-direct"]'));
  const calls = await fx(() => window.fixture.r144.policyRestoreCalls);
  assert.deepEqual(calls.slice(-2).map((call) => call.input), [
    { supplier: "OpenRouter" },
    { supplier: "DeepSeek Direct" },
  ]);
  assert.match(await panel.getByTestId("dsh-supplier-policy-summary-card").innerText(), /当前无冷却中或已退役的 DSH 供应商/);
  const toasts = await fx(() => window.__toastShows);
  assert.ok(toasts.some((toast) => toast.message.includes("DeepSeek Direct") && toast.message.includes("已恢复")));
  assert.deepEqual(pageErrors, []);
});

r200Test("R200 real Edge detail popover: shows cooling/retired supplier cards with countdown + reason and one-click 恢复可用 refreshes the authoritative list", async () => {
  await mountWithSuppliers({ syncSettings: false });
  await page.getByTestId("host-resources-summary").waitFor({ state: "visible" });
  await page.getByTestId("host-resources-summary").click();
  await page.getByTestId("host-capacity-panel").waitFor({ state: "visible" });
  await page.getByTestId("dsh-supplier-detail-panel").waitFor({ state: "visible" });
  const panelText = await page.getByTestId("dsh-supplier-detail-panel").innerText();
  assert.match(panelText, /DSH 供应商冷却与退役/);
  assert.match(panelText, /OpenRouter · 冷却中/);
  assert.match(panelText, /剩余 \d+ 分 \d+ 秒/);
  assert.match(panelText, /502 Bad Gateway upstream/);
  assert.match(panelText, /DeepSeek Direct · 已退役/);
  assert.match(panelText, /额度耗尽/);
  assert.match(panelText, /insufficient_quota \/ 余额不足/);
  assert.match(await page.getByTestId("dsh-supplier-detail-restore-openrouter").innerText(), /恢复可用/);

  await page.getByTestId("dsh-supplier-detail-restore-openrouter").click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="dsh-supplier-detail-openrouter"]'));
  assert.equal(await page.getByTestId("dsh-supplier-detail-deepseek-direct").isVisible(), true);
  const calls = await fx(() => window.fixture.r144.policyRestoreCalls);
  assert.deepEqual(calls.at(-1)?.input, { supplier: "OpenRouter" });
  const toasts = await fx(() => window.__toastShows);
  assert.ok(toasts.some((toast) => toast.variant === "success" && toast.message.includes("OpenRouter")));
  assert.equal((await page.getByTestId("dsh-supplier-detail-panel").innerText()).includes("OpenRouter"), false);
  assert.equal((await page.getByTestId("dsh-supplier-detail-panel").innerText()).includes("DeepSeek Direct"), true);
  assert.deepEqual(pageErrors, []);
});

r200Test("R200-R2 S-04 real Edge settings: no 1s countdown timer without active cooldown; focus refresh loads dedicated policy-view changes and starts/stops the ticker on demand", async () => {
  const allFixtures = r200Fixtures();
  const allSuppliers = allFixtures.dshPolicyViews[HOST_ID].dshSuppliers;
  const retiredOnly = allSuppliers.filter((view) => view.state === "retired");
  await page.setViewportSize({ width: 1200, height: 900 });
  await fx(async (input) => {
    window.__auditOneSecondIntervals = { active: new Set(), created: 0 };
    if (!window.__originalIntervalFns) {
      window.__originalIntervalFns = { set: window.setInterval, clear: window.clearInterval };
    }
    const originals = window.__originalIntervalFns;
    window.setInterval = function (handler, ms, ...args) {
      const id = originals.set.call(window, handler, ms, ...args);
      if (ms === 1000) {
        window.__auditOneSecondIntervals.active.add(id);
        window.__auditOneSecondIntervals.created += 1;
      }
      return id;
    };
    window.clearInterval = function (id) {
      window.__auditOneSecondIntervals.active.delete(id);
      return originals.clear.call(window, id);
    };
    await window.fixture.mountHostResources(input);
  }, {
    mobile: false,
    compact: false,
    themeName: "light",
    hosts: allFixtures.hosts,
    snapshots: allFixtures.snapshots,
    views: allFixtures.views,
    dshPolicyViews: { [HOST_ID]: { dshSuppliers: retiredOnly } },
    showTopSlot: false,
    sidebarWidth: 320,
    syncSettings: true,
  });
  const panel = page.locator('[data-r164-sync-settings]');
  await panel.getByTestId("dsh-supplier-card-deepseek-direct").waitFor({ state: "visible" });
  assert.equal((await fx(() => window.__auditOneSecondIntervals.active.size)), 0, "retired-only view must not start a 1s countdown ticker");
  assert.equal((await fx(() => window.__auditOneSecondIntervals.created)), 0);

  // Server-side policy changes; focusing settings refreshes the dedicated policy-view RPC immediately.
  await fx((suppliers) => {
    window.fixture.r144.dshPolicyViews.set("srv-local", JSON.parse(JSON.stringify(suppliers)));
    window.dispatchEvent(new Event("focus"));
  }, allSuppliers);
  await panel.getByTestId("dsh-supplier-card-openrouter").waitFor({ state: "visible" });
  await page.waitForFunction(() => window.__auditOneSecondIntervals.active.size === 1);
  assert.equal((await fx(() => window.__auditOneSecondIntervals.created)), 1, "active cooldown starts exactly one 1s ticker");

  // After the cooldown disappears, focus refresh removes it and the on-demand ticker is cleared.
  await fx((suppliers) => {
    window.fixture.r144.dshPolicyViews.set("srv-local", JSON.parse(JSON.stringify(suppliers)));
    window.dispatchEvent(new Event("focus"));
  }, retiredOnly);
  await page.waitForFunction(() => !document.querySelector('[data-testid="dsh-supplier-card-openrouter"]'));
  await page.waitForFunction(() => window.__auditOneSecondIntervals.active.size === 0);
  assert.equal(await panel.getByTestId("dsh-supplier-card-deepseek-direct").isVisible(), true);
  const invocations = await fx(() => window.fixture.r144.invocations);
  assert.ok(invocations.filter((entry) => entry.name === "cross-host-orchestrator.get-dsh-supplier-policy-view").length >= 3, "open + focus refreshes use the dedicated policy-view RPC");
  assert.equal(invocations.some((entry) => entry.name === "cross-host-orchestrator.set-scheduler-control"), false);
  assert.deepEqual(pageErrors, []);
});
