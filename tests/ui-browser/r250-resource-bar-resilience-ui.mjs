/**
 * R250 — real Edge (CA_BROWSER_CHANNEL=msedge) end-to-end verification for resource-bar resilience.
 *
 *  1. Desktop + mobile: an empty `unknown` scheduler capacity never hides a fresh direct snapshot;
 *     real CPU/memory numbers, bars and the honest fallback note render in the bar, panel and tooltip.
 *  2. Mobile drawer + desktop tooltip: pending/unavailable/timeout/error rows stay `未知` with dashes
 *     (never fake numbers) but expose the concrete Chinese reason in aria/title and the expanded
 *     mobile supplement row.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchHeadlessChromium } from "./launch-chromium.mjs";
import { buildCapacityHostView } from "../../shared/capacity-build.ts";
import { orchestratorViewSchema } from "../../shared/scheduler.ts";

const deferredCases = [];
const deferred = process.env.CHO_R250_VERIFY_HOST === "1";
function r250Test(name, fn) {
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

async function closeR250Browser() {
  const kill = () => browser.process()?.kill("SIGKILL");
  try {
    await Promise.race([browser.close(), new Promise((_, reject) => setTimeout(() => reject(new Error("browser close timeout")), 5000))]);
  } catch {
    try { kill(); } catch { /* already gone */ }
  }
  server.closeAllConnections?.();
  try {
    await Promise.race([new Promise((ok) => server.close(ok)), new Promise((_, reject) => setTimeout(() => reject(new Error("server close timeout")), 5000))]);
  } catch { /* best effort */ }
}
if (!deferred) after(closeR250Browser);
export { closeR250Browser };
export const R250_EDGE_CASES = deferredCases;
const fx = (fn, arg) => page.evaluate(fn, arg);

const RUNTIME_KEY = Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1");

function directSnapshot(serverId, sampledAt) {
  const totalMemMB = 32768;
  const availMemMB = 10240;
  const usedMemMB = totalMemMB - availMemMB;
  return {
    serverId,
    hostname: `${serverId}-host`,
    platform: "win32",
    cpuCores: 8,
    cpuUsageRatio: 0.25,
    cpuUsedCores: 2,
    cpuPercent: 25,
    cpuReady: true,
    cpuAvg60s: 0.2,
    cpuAvg60sSpanMs: 60_000,
    totalMemMB,
    availMemMB,
    usedMemMB,
    memUsageRatio: usedMemMB / totalMemMB,
    memPercent: Math.round((usedMemMB / totalMemMB) * 100),
    containerCapped: false,
    capacityState: "open",
    hostRole: "interactive",
    runningCount: 1,
    dshRunningCount: 0,
    sampledAt,
  };
}

function fallbackFixture(serverId, sampledAt) {
  const snapshot = directSnapshot(serverId, sampledAt);
  const capacity = buildCapacityHostView({ unknown: true, facts: {} });
  assert.equal(capacity.verdict.code, "unknown");
  assert.equal(capacity.metrics.remainingCpuPercent, null);
  assert.equal(capacity.metrics.totalMemMB, null);
  const usedMemGB = (snapshot.usedMemMB / 1024);
  const view = {
    version: 1,
    role: "controller",
    generatedAt: new Date(sampledAt).toISOString(),
    doorbellPaused: false,
    summaryLine: "当前无任务被主机资源卡住 · 暂无运行中会话",
    hosts: [
      {
        serverId,
        label: "家-pc",
        isLocal: true,
        isController: true,
        online: true,
        cpuReady: true,
        cpuPercent: 25,
        cpuAvg60s: 0.2,
        cpuCores: 8,
        cpuUsedCores: 2,
        memPercent: snapshot.memPercent,
        memUsedGB: usedMemGB,
        memTotalGB: snapshot.totalMemMB / 1024,
        availMemMB: snapshot.availMemMB,
        runningCount: 1,
        dshRunningCount: 0,
        stale: false,
        error: null,
        statusText: "未知",
        statusTone: "ok",
        capacity,
      },
    ],
    doorbells: [],
  };
  assert.equal(orchestratorViewSchema.safeParse(view).success, true, "fallback fixture view matches the real RPC schema");
  return { snapshot, view };
}

async function mountFallback(mobile) {
  const serverId = "srv-home-r250";
  const sampledAt = Date.now();
  const fixture = fallbackFixture(serverId, sampledAt);
  pageErrors.length = 0;
  consoleErrors.length = 0;
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1200, height: 900 });
  await fx(async (input) => { await window.fixture.mountHostResources(input); }, {
    mobile,
    compact: mobile,
    themeName: "light",
    hosts: [{ serverId, label: "家-pc", status: "online" }],
    snapshots: { [serverId]: fixture.snapshot },
    views: { [serverId]: fixture.view },
    showTopSlot: mobile,
    sidebarWidth: mobile ? 390 : 320,
  });
  await page.getByTestId(mobile ? "host-resource-summary" : "host-resources-summary").waitFor({ state: "visible" });
  await page.waitForFunction(({ id, key }) => {
    const runtime = globalThis[Symbol.for(key)];
    const state = runtime?.getState?.();
    return Boolean(
      state?.hosts?.some((host) => host.serverId === id && host.status === "ready" && host.snapshot)
      && state?.orchestratorView?.hosts?.some((host) => host.serverId === id && host.capacity?.verdict?.code === "unknown"),
    );
  }, { id: serverId, key: RUNTIME_KEY.description }, { timeout: 8000 });
  await page.waitForTimeout(120);
  return serverId;
}

const REASONS = {
  "srv-pending": "正在获取主机数据",
  "srv-timeout": "获取主机资源超时，稍后重试",
  "srv-error": "获取主机资源失败，稍后重试",
  "srv-unavailable": "暂未建立主机资源连接",
};
const NON_READY_HOSTS = [
  { serverId: "srv-pending", label: "等待机", status: "online" },
  { serverId: "srv-timeout", label: "超时机", status: "online" },
  { serverId: "srv-error", label: "报错机", status: "online" },
  { serverId: "srv-unavailable", label: "未连接机", status: "online" },
];

/**
 * Seeds the four non-ready host statuses through the real runtime/directory doubles.
 * Polling is paused only for the deterministic UI snapshot; the statuses themselves come from
 * the real `applyHostResult` semantics (pending default, timeout/error/unavailable results).
 */
async function seedNonReadyStates(runtimeKey) {
  await page.evaluate(({ key, hosts }) => {
    const runtime = globalThis[Symbol.for(key)];
    runtime.foreground = false;
    runtime.setConsumerForeground = () => {};
    runtime.updateForeground = () => {};
    runtime.refresh = async () => {};
    runtime.refreshIncremental = async () => {};
    runtime.resetIncrementalTracking?.();
    window.fixture.r144SetHosts(hosts);
  }, { key: runtimeKey, hosts: NON_READY_HOSTS });
  await page.waitForFunction(({ key, count }) => {
    const state = globalThis[Symbol.for(key)]?.getState?.();
    return Boolean(state?.hosts?.length === count && state.hosts.every((host) => host.status === "pending"));
  }, { key: runtimeKey, count: NON_READY_HOSTS.length }, { timeout: 3000 });
  await page.evaluate((key) => {
    const runtime = globalThis[Symbol.for(key)];
    runtime.applyHostResult({ serverId: "srv-timeout", label: "超时机", status: "timeout", errorKind: "timeout" });
    runtime.applyHostResult({ serverId: "srv-error", label: "报错机", status: "error", errorKind: "error" });
    runtime.applyHostResult({ serverId: "srv-unavailable", label: "未连接机", status: "unavailable" });
  }, runtimeKey);
}

r250Test("R250 real Edge desktop+mobile: an empty unknown scheduler capacity never masks the live direct snapshot; real CPU/memory, bars and honest fallback note render", async () => {
  for (const mobile of [false, true]) {
    const serverId = await mountFallback(mobile);
    const summary = await fx((m) => {
      const el = document.querySelector(`[data-testid="${m ? "host-resource-summary" : "host-resources-summary"}"]`);
      return { aria: el?.getAttribute("aria-label") ?? "", title: el?.getAttribute("title") ?? "", text: el?.innerText ?? "" };
    }, mobile);
    assert.ok(summary.aria.includes("CPU 剩余 80%"), `${mobile ? "mobile" : "desktop"} summary aria has real CPU remaining: ${summary.aria}`);
    assert.ok(summary.aria.includes("内存剩余 10.0 GB"), `${mobile ? "mobile" : "desktop"} summary aria has real memory GB: ${summary.aria}`);
    assert.ok(summary.aria.includes("直连实时读数"), `${mobile ? "mobile" : "desktop"} summary aria explains direct fallback: ${summary.aria}`);
    assert.ok(summary.text.includes("80"), `${mobile ? "mobile" : "desktop"} collapsed chip shows real CPU number, got ${JSON.stringify(summary.text)}`);
    assert.ok(summary.text.includes("31"), `${mobile ? "mobile" : "desktop"} collapsed chip shows real memory remaining, got ${JSON.stringify(summary.text)}`);
    assert.equal(summary.text.includes("—"), false, "collapsed chip no longer shows unknown dashes");

    await page.getByTestId(mobile ? "host-resource-summary" : "host-resources-summary").click();
    await page.getByTestId("host-capacity-panel").waitFor({ state: "visible" });
    await page.waitForTimeout(80);
    const row = await fx((id) => {
      const q = (tid) => document.querySelector(`[data-testid="${tid}"]`);
      const rowEl = q(`host-capacity-row-${id}`);
      return {
        cpu: q(`host-capacity-cpu-value-${id}`)?.textContent ?? "",
        mem: q(`host-capacity-mem-value-${id}`)?.textContent ?? "",
        verdict: q(`host-capacity-verdict-${id}`)?.textContent ?? "",
        aria: rowEl?.getAttribute("aria-label") ?? "",
        title: rowEl?.getAttribute("title") ?? "",
        cpuBar: Boolean(q(`host-capacity-cpu-bar-${id}`)),
        memBar: Boolean(q(`host-capacity-mem-bar-${id}`)),
        cpuFill: q(`host-capacity-cpu-fill-${id}`)?.getBoundingClientRect().width ?? 0,
        memFill: q(`host-capacity-mem-fill-${id}`)?.getBoundingClientRect().width ?? 0,
      };
    }, serverId);
    assert.equal(row.cpu, "80", `${mobile ? "mobile" : "desktop"} row CPU remaining comes from direct snapshot`);
    assert.equal(row.mem, "10.0", `${mobile ? "mobile" : "desktop"} row memory available comes from direct snapshot`);
    assert.notEqual(row.verdict, "未知", "verdict is no longer the empty unknown state");
    assert.equal(row.cpuBar, true, "CPU battery bar is drawn");
    assert.equal(row.memBar, true, "memory battery bar is drawn");
    assert.ok(row.cpuFill > 0 && row.memFill > 0, `bars have real fill widths: cpu=${row.cpuFill}, mem=${row.memFill}`);
    assert.ok(row.aria.includes("指标未就绪或已过期"), `row aria keeps the scheduler status hint: ${row.aria}`);
    assert.ok(row.aria.includes("直连实时读数"), `row aria honestly labels direct data: ${row.aria}`);
    assert.equal(row.title, row.aria, "hover title exposes the same honest tooltip");
    assert.deepEqual(pageErrors, [], `no page errors (${mobile ? "mobile" : "desktop"})`);
    assert.deepEqual(consoleErrors, [], `no console errors (${mobile ? "mobile" : "desktop"})`);
  }
});

r250Test("R250 real Edge mobile drawer + desktop tooltip: pending/unavailable/timeout/error rows keep dashes but expand and expose their concrete reason", async () => {
  // Mobile drawer: real press-to-expand supplemental rows.
  await page.setViewportSize({ width: 390, height: 844 });
  const seeded = await mountFallback(true);
  assert.equal(seeded, "srv-home-r250");
  // Replace the initial ready host with the four non-ready directory states.
  await seedNonReadyStates(RUNTIME_KEY.description);
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="host-resource-summary"]');
    return (el?.getAttribute("aria-label") ?? "").includes("获取主机资源失败");
  }, null, { timeout: 5000 });
  const mobileSummaryAria = await fx(() => document.querySelector('[data-testid="host-resource-summary"]')?.getAttribute("aria-label") ?? "");
  for (const reason of Object.values(REASONS)) assert.ok(mobileSummaryAria.includes(reason), `mobile summary aria includes ${reason}`);
  await page.getByTestId("host-resource-summary").click();
  await page.getByTestId("host-capacity-panel").waitFor({ state: "visible" });
  for (const [id, reason] of Object.entries(REASONS)) {
    await page.getByTestId(`host-capacity-row-${id}`).waitFor({ state: "visible" });
    const state = await fx(({ rowId, runtimeKey }) => {
      const q = (tid) => document.querySelector(`[data-testid="${tid}"]`);
      const rowEl = q(`host-capacity-row-${rowId}`);
      return {
        cpu: q(`host-capacity-cpu-value-${rowId}`)?.textContent ?? "",
        mem: q(`host-capacity-mem-value-${rowId}`)?.textContent ?? "",
        unitCpu: q(`host-capacity-cpu-unit-${rowId}`)?.textContent ?? "",
        unitMem: q(`host-capacity-mem-unit-${rowId}`)?.textContent ?? "",
        cpuBar: Boolean(q(`host-capacity-cpu-bar-${rowId}`)),
        memBar: Boolean(q(`host-capacity-mem-bar-${rowId}`)),
        aria: rowEl?.getAttribute("aria-label") ?? "",
        title: rowEl?.getAttribute("title") ?? "",
        expanded: rowEl?.getAttribute("aria-expanded") ?? null,
        disabled: rowEl?.getAttribute("aria-disabled") ?? "false",
        supplement: q(`host-capacity-supplement-${rowId}`)?.textContent ?? null,
        runtimeHost: globalThis[Symbol.for(runtimeKey)]?.getState?.().hosts?.find((h) => h.serverId === rowId)?.status ?? null,
      };
    }, { rowId: id, runtimeKey: RUNTIME_KEY.description });
    assert.equal(state.runtimeHost, id.replace("srv-", ""), `${id}: runtime status carries the real failure kind`);
    assert.equal(state.cpu, "—", `${id}: CPU stays unknown, never fabricated`);
    assert.equal(state.mem, "—", `${id}: memory stays unknown, never fabricated`);
    assert.equal(state.unitCpu, "");
    assert.equal(state.unitMem, "");
    assert.equal(state.cpuBar, false, `${id}: no fake CPU bar`);
    assert.equal(state.memBar, false, `${id}: no fake memory bar`);
    assert.ok(state.aria.includes(reason), `${id}: aria-label includes concrete reason: ${state.aria}`);
    assert.ok(state.title.includes(reason), `${id}: hover title includes concrete reason: ${state.title}`);
    assert.equal(state.disabled, "false", `${id}: row is expandable`);
    assert.equal(state.supplement, null, `${id}: supplement starts collapsed`);
    await page.getByTestId(`host-capacity-row-${id}`).click();
    await page.waitForFunction(({ rowId, expected }) => {
      const rowEl = document.querySelector(`[data-testid="host-capacity-row-${rowId}"]`);
      const supplement = document.querySelector(`[data-testid="host-capacity-supplement-${rowId}"]`);
      return rowEl?.getAttribute("aria-expanded") === "true" && Boolean(supplement?.textContent?.includes(expected));
    }, { rowId: id, expected: reason }, { timeout: 3000 });
    const expanded = await fx(({ rowId }) => ({
      supplement: document.querySelector(`[data-testid="host-capacity-supplement-${rowId}"]`)?.textContent ?? "",
      expanded: document.querySelector(`[data-testid="host-capacity-row-${rowId}"]`)?.getAttribute("aria-expanded") ?? null,
    }), { rowId: id });
    assert.ok(expanded.supplement.includes(reason), `${id}: expanded supplemental row shows ${reason}`);
    assert.equal(expanded.supplement.includes("CPU"), false, `${id}: reason line never invents CPU values`);
    assert.equal(expanded.expanded, "true");
  }
  assert.deepEqual(pageErrors, [], "no mobile page errors");
  assert.deepEqual(consoleErrors, [], "no mobile console errors");

  // Desktop tooltip: hover title carries the same concrete reasons while metrics stay dashes.
  await page.setViewportSize({ width: 1200, height: 900 });
  await mountFallback(false);
  await seedNonReadyStates(RUNTIME_KEY.description);
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="host-resources-summary"]');
    return (el?.getAttribute("aria-label") ?? "").includes("获取主机资源失败");
  }, null, { timeout: 5000 });
  await page.getByTestId("host-resources-summary").click();
  await page.getByTestId("host-capacity-panel").waitFor({ state: "visible" });
  for (const [id, reason] of Object.entries(REASONS)) {
    const info = await fx((rowId) => {
      const q = (tid) => document.querySelector(`[data-testid="${tid}"]`);
      const rowEl = q(`host-capacity-row-${rowId}`);
      return {
        aria: rowEl?.getAttribute("aria-label") ?? "",
        title: rowEl?.getAttribute("title") ?? "",
        cpu: q(`host-capacity-cpu-value-${rowId}`)?.textContent ?? "",
        mem: q(`host-capacity-mem-value-${rowId}`)?.textContent ?? "",
        cpuBar: Boolean(q(`host-capacity-cpu-bar-${rowId}`)),
        memBar: Boolean(q(`host-capacity-mem-bar-${rowId}`)),
      };
    }, id);
    assert.ok(info.aria.includes(reason), `desktop ${id}: aria carries ${reason}, got ${JSON.stringify(info)}`);
    assert.ok(info.title.includes(reason), `desktop ${id}: hover title carries ${reason}, got ${JSON.stringify(info)}`);
    assert.equal(info.title, info.aria, "desktop hover title equals aria label");
    assert.equal(info.cpu, "—");
    assert.equal(info.mem, "—");
    assert.equal(info.cpuBar, false);
    assert.equal(info.memBar, false);
  }
  assert.deepEqual(pageErrors, [], "no desktop page errors");
  assert.deepEqual(consoleErrors, [], "no desktop console errors");
});
