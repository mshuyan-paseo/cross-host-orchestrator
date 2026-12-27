/** R196 — real Edge (CA_BROWSER_CHANNEL=msedge) end-to-end verification for unified colour, bars, 20s wait and H1~H12 scenarios. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchHeadlessChromium } from "./launch-chromium.mjs";
import { evaluateElasticSchedule, buildHostTelemetrySignal, HOST_RESERVATION_TTL_MS } from "../../shared/elastic-scheduler.ts";
import { buildCapacityHostView } from "../../shared/capacity-build.ts";
import { orchestratorViewSchema } from "../../shared/scheduler.ts";

const deferredCases = [];
const deferred = process.env.CHO_R196_VERIFY_HOST === "1";
function r196Test(name, fn) {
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
const html = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;height:100%}body{font:14px system-ui;color:#1a1a1e;background:#fff}#root{height:100vh}</style><div id="root"></div><script>${bundle.outputFiles[0].text}</script>`;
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
async function closeR196Browser() {
  const kill = () => browser.process()?.kill("SIGKILL");
  try { await Promise.race([browser.close(), new Promise((_, reject) => setTimeout(() => reject(new Error("browser close timeout")), 5000))]); } catch { try { kill(); } catch { /* gone */ } }
  server.closeAllConnections?.();
  try { await Promise.race([new Promise((ok) => server.close(ok)), new Promise((_, reject) => setTimeout(() => reject(new Error("server close timeout")), 5000))]); } catch { /* best effort */ }
}
if (!deferred) after(closeR196Browser);
export { closeR196Browser };
export const R196_EDGE_CASES = deferredCases;
const fx = (fn, arg) => page.evaluate(fn, arg);

const T0 = 1_820_000_000_000;
const iso = (ms) => new Date(ms).toISOString();

const RGB = {
  light: { warning: "rgb(180, 83, 9)", danger: "rgb(176, 65, 56)", neutralBar: "rgb(161, 161, 170)", reservation: "rgb(212, 212, 216)", foreground: "rgb(26, 26, 30)", muted: "rgb(106, 106, 115)" },
  dark: { warning: "rgb(245, 158, 11)", danger: "rgb(255, 123, 114)", neutralBar: "rgb(113, 113, 122)", reservation: "rgb(82, 82, 91)", foreground: "rgb(244, 244, 245)", muted: "rgb(161, 161, 170)" },
};

function buildR196Record(spec) {
  const cores = spec.cores ?? 8;
  const avg = spec.avg ?? 0.15;
  const short = spec.short ?? avg;
  const totalMB = spec.totalMB ?? 32_768;
  const availMB = spec.availMB ?? 24_576;
  const usedMB = Math.max(0, totalMB - availMB);
  const memPercent = Math.round((usedMB / totalMB) * 100);
  const offline = spec.offline === true;
  const paused = spec.paused === true;
  const signal = offline ? null : buildHostTelemetrySignal({
    serverId: spec.serverId,
    state: paused ? "paused" : "open",
    role: "interactive",
    cpuCores: cores,
    cpuAvg60s: avg,
    cpuShortRatio: short,
    availMemMB: availMB,
    totalMemMB: totalMB,
    sampledAt: T0,
    ttlMs: 90_000,
  });
  const sessions = spec.backingOff
    ? [{ id: `err-${spec.serverId}`, status: "error", weight: "heavy", createdAt: iso(T0 - 10_000), updatedAt: iso(T0 - 10_000), lastError: "429 rate limit" }]
    : [];
  const host = {
    serverId: spec.serverId, label: spec.label, online: !offline, reachable: !offline, status: offline ? "offline" : "ok",
    runningCount: 0, running: [], sessions, dshRunningCount: 0, requireAuthoritativeTelemetry: true, telemetry: signal,
  };
  const evaluations = {};
  for (const weight of ["heavy", "normal", "light"]) {
    evaluations[weight] = evaluateElasticSchedule({ hosts: [host], now: T0, taskWeight: weight, reservations: spec.reservations ?? null }).hosts[0];
  }
  const capacity = buildCapacityHostView({
    evaluations,
    offline,
    paused,
    facts: {
      role: "interactive",
      totalMemMB: totalMB,
      availMemMB: availMB,
      memPercent,
      baseReserveMB: evaluations.heavy.baseReserveMB,
      cpuCores: cores,
      cpuAvg60s: avg,
      cpuUsageRatio: short,
      cpuShortRatio: short,
      cpuAvg60sSpanMs: 60_000,
    },
  });
  const snapshot = {
    serverId: spec.serverId, hostname: `${spec.serverId}-host`, platform: "win32", cpuCores: cores,
    cpuUsageRatio: short, cpuUsedCores: Number((short * cores).toFixed(1)), cpuPercent: Math.round(short * 100), cpuReady: true,
    cpuAvg60s: avg, cpuAvg60sSpanMs: 60_000,
    totalMemMB: totalMB, availMemMB: availMB, usedMemMB: usedMB, memUsageRatio: usedMB / totalMB, memPercent,
    containerCapped: false, capacityState: paused ? "paused" : "open", hostRole: "interactive",
    runningCount: 0, dshRunningCount: 0, sampledAt: T0,
  };
  const viewHost = {
    serverId: spec.serverId, label: spec.label, isLocal: false, isController: false, online: !offline,
    cpuReady: true, cpuPercent: snapshot.cpuPercent, cpuAvg60s: avg, cpuCores: cores, cpuUsedCores: snapshot.cpuUsedCores,
    memPercent, memUsedGB: usedMB / 1024, memTotalGB: totalMB / 1024, availMemMB: availMB,
    runningCount: 0, dshRunningCount: 0, stale: false, error: null,
    statusText: capacity.verdict.label, statusTone: "ok", capacity,
  };
  return { spec, snapshot, viewHost, capacity };
}

async function mountRecords(records, { mobile, themeName }) {
  const hosts = records.map((r) => ({ serverId: r.spec.serverId, label: r.spec.label, status: r.spec.offline ? "offline" : "online" }));
  const snapshots = Object.fromEntries(records.map((r) => [r.spec.serverId, r.snapshot]));
  const view = {
    version: 1, role: "controller", generatedAt: new Date(T0).toISOString(), doorbellPaused: false,
    summaryLine: "当前无任务被主机资源卡住 · 暂无运行中会话", hosts: records.map((r) => r.viewHost), doorbells: [],
  };
  assert.equal(orchestratorViewSchema.safeParse(view).success, true);
  await page.setViewportSize(mobile ? { width: 390, height: 920 } : { width: 1200, height: 900 });
  await fx(async (input) => { await window.fixture.mountHostResources(input); }, {
    mobile, compact: mobile, themeName, hosts, snapshots, views: { [records[0].spec.serverId]: view }, showTopSlot: true, sidebarWidth: mobile ? 390 : 320,
  });
  await page.getByTestId(mobile ? "host-resource-summary" : "host-resources-summary").waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const key = Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1");
    const v = globalThis[key]?.getState?.()?.orchestratorView;
    return Boolean(v && v.hosts && v.hosts.some((h) => h.capacity && h.capacity.source === "scheduler"));
  }, null, { timeout: 8000 });
  await page.getByTestId(mobile ? "host-resource-summary" : "host-resources-summary").click();
  await page.getByTestId("host-capacity-panel").waitFor({ state: "visible" });
  await page.waitForTimeout(80);
}

async function readRows() {
  return await fx(() => {
    const out = {};
    for (const row of document.querySelectorAll('[data-testid^="host-capacity-row-"]')) {
      const id = row.getAttribute("data-testid").replace("host-capacity-row-", "");
      const q = (tid) => document.querySelector(`[data-testid="${tid}"]`);
      const metric = (kind) => {
        const val = q(`host-capacity-${kind}-value-${id}`);
        const bar = q(`host-capacity-${kind}-bar-${id}`);
        const fill = q(`host-capacity-${kind}-fill-${id}`);
        const res = q(`host-capacity-${kind}-reserved-${id}`);
        return {
          text: val?.textContent ?? "",
          color: val ? getComputedStyle(val).color : null,
          barW: bar ? bar.getBoundingClientRect().width : null,
          fillW: fill ? fill.getBoundingClientRect().width : null,
          fillColor: fill ? getComputedStyle(fill).backgroundColor : null,
          resW: res ? res.getBoundingClientRect().width : 0,
          resLeft: res ? res.getBoundingClientRect().left : null,
          fillRight: fill ? fill.getBoundingClientRect().right : null,
        };
      };
      const verdict = q(`host-capacity-verdict-${id}`);
      out[id] = {
        verdict: verdict?.textContent ?? "",
        aria: row.getAttribute("aria-label") ?? "",
        title: row.getAttribute("title") ?? "",
        arrow: Boolean(q(`host-capacity-cpu-arrow-${id}`)),
        cpu: metric("cpu"),
        mem: metric("mem"),
      };
    }
    const panel = document.querySelector('[data-testid="host-capacity-panel"]');
    return { rows: out, overflowX: panel ? panel.scrollWidth - panel.clientWidth : 0, panelText: panel?.innerText ?? "" };
  });
}

function expectApprox(actual, expected, eps, msg) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= eps, `${msg}: expected ${expected} ±${eps}, got ${actual}`);
}

r196Test("R196 real Edge desktop+mobile light+dark: H1~H12 scenarios, >=40% never coloured, physical GB floor, true-remaining bars with reserved inside total, independent CPU/memory colours", async () => {
  const specs = [
    { serverId: "h1", label: "H1", cores: 8, avg: 0.15, totalMB: 32_768, availMB: 24_576 },
    { serverId: "h4", label: "H4", cores: 16, avg: 0.43, short: 0.90, totalMB: 32_768, availMB: 24_576 },
    { serverId: "h5", label: "H5", cores: 8, avg: 0.65, totalMB: 32_768, availMB: 24_576 },
    { serverId: "h6", label: "H6", cores: 8, avg: 0.75, totalMB: 32_768, availMB: 24_576 },
    { serverId: "h7", label: "H7", cores: 8, avg: 0.86, totalMB: 32_768, availMB: 24_576 },
    { serverId: "h8", label: "H8", cores: 8, avg: 0.15, totalMB: 32_768, availMB: 4_916 },
    { serverId: "h12", label: "H12", cores: 8, avg: 0.15, totalMB: 10_240, availMB: 5_018 },
    { serverId: "mix", label: "Mix", cores: 8, avg: 0.65, totalMB: 8_192, availMB: 2_868 },
  ];
  const records = specs.map(buildR196Record);
  for (const [mobile, themeName] of [[false, "light"], [false, "dark"], [true, "light"], [true, "dark"]]) {
    pageErrors.length = 0;
    consoleErrors.length = 0;
    const c = RGB[themeName];
    await mountRecords(records, { mobile, themeName });
    const { rows, overflowX, panelText } = await readRows();
    assert.ok(overflowX <= 0, `${mobile}/${themeName} horizontal overflow=${overflowX}`);
    assert.equal(/CPU 剩余持续偏低|CPU 剩余骤降|可用内存接近保留线|↑|↓/.test(panelText), false);

    // H1: 85% CPU, 24.0GB physical (not 21.0GB), bars 85%/75%.
    assert.equal(rows.h1.verdict, "可承接");
    assert.equal(rows.h1.cpu.text, "85");
    assert.equal(rows.h1.mem.text, "24.0");
    assert.equal(rows.h1.cpu.color, c.foreground);
    assert.equal(rows.h1.mem.color, c.foreground);
    expectApprox(rows.h1.cpu.fillW / rows.h1.cpu.barW, 0.85, 0.03, "H1 CPU bar 85%");
    expectApprox(rows.h1.mem.fillW / rows.h1.mem.barW, 0.75, 0.03, "H1 mem bar 75%");

    // H4: 5s burst 90% used (10% rem) does NOT colour/block/arrow; a11y retains instantaneous 10%.
    assert.equal(rows.h4.verdict, "可承接");
    assert.equal(rows.h4.cpu.text, "57");
    assert.equal(rows.h4.cpu.color, c.foreground);
    assert.equal(rows.h4.arrow, false);
    assert.ok(rows.h4.aria.includes("瞬时 CPU 剩余 10%"));

    // H5: 35% CPU yellow, bar 35% (not nearly empty).
    assert.equal(rows.h5.verdict, "仅小任务");
    assert.equal(rows.h5.cpu.text, "35");
    assert.equal(rows.h5.cpu.color, c.warning);
    assert.equal(rows.h5.mem.color, c.foreground);
    expectApprox(rows.h5.cpu.fillW / rows.h5.cpu.barW, 0.35, 0.03, "H5 CPU bar 35%");

    // H6: 25% CPU yellow, wait, bar 25% (not empty).
    assert.equal(rows.h6.verdict, "稍后再派");
    assert.equal(rows.h6.cpu.text, "25");
    assert.equal(rows.h6.cpu.color, c.warning);
    expectApprox(rows.h6.cpu.fillW / rows.h6.cpu.barW, 0.25, 0.03, "H6 CPU bar 25%");

    // H7: 14% CPU red, red verdict.
    assert.equal(rows.h7.verdict, "不可承接");
    assert.equal(rows.h7.cpu.text, "14");
    assert.equal(rows.h7.cpu.color, c.danger);
    assert.equal(rows.h7.mem.color, c.foreground);

    // H8: 32GB 4.8GB yellow, small_only.
    assert.equal(rows.h8.verdict, "仅小任务");
    assert.equal(rows.h8.mem.text, "4.8");
    assert.equal(rows.h8.mem.color, c.warning);
    assert.equal(rows.h8.cpu.color, c.foreground);

    // H12: 10GB 4.9GB (49% >= 40%) ALWAYS normal, ok!
    assert.equal(rows.h12.verdict, "可承接");
    assert.equal(rows.h12.mem.text, "4.9");
    assert.equal(rows.h12.mem.color, c.foreground);
    expectApprox(rows.h12.mem.fillW / rows.h12.mem.barW, 5018 / 10240, 0.03, "H12 mem bar 49%");

    // Mix: CPU 35% yellow + 8GB 2.8GB red => verdict 不可承接, CPU stays WARNING (no red bleed!), mem is DANGER.
    assert.equal(rows.mix.verdict, "不可承接");
    assert.equal(rows.mix.cpu.color, c.warning, "CPU yellow must not bleed into red when memory is red");
    assert.equal(rows.mix.mem.color, c.danger);
    assert.ok(rows.mix.aria.includes("CPU 仅剩 35%；内存仅剩 2.8GB"));

    await fx(() => window.fixture.r144Unmount());
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  }
});

r196Test("R196 real Edge 20s countdown & special states: H3 20s wait with neutral numbers, H9 paused & H11 backing_off with real-remaining colours, zero old copy", async () => {
  const h3Res = [0, 1, 2].map((i) => ({
    id: `h3-r-${i}`, serverId: "h3", taskWeight: "heavy", claimedAt: T0, expiresAt: T0 + HOST_RESERVATION_TTL_MS, knownSessionIds: [],
  }));
  const records = [
    buildR196Record({ serverId: "h3", label: "H3", cores: 8, avg: 0.35, totalMB: 32_768, availMB: 24_576, reservations: h3Res }),
    buildR196Record({ serverId: "h9", label: "H9", cores: 8, avg: 0.65, totalMB: 32_768, availMB: 24_576, paused: true }),
    buildR196Record({ serverId: "h11", label: "H11", cores: 8, avg: 0.65, totalMB: 32_768, availMB: 24_576, backingOff: true }),
  ];
  for (const [mobile, themeName] of [[false, "light"], [true, "dark"]]) {
    pageErrors.length = 0;
    consoleErrors.length = 0;
    const c = RGB[themeName];
    await mountRecords(records, { mobile, themeName });
    const { rows } = await readRows();

    // H3: 稍后再派, neutral numbers, total CPU bar 65% = solid 27.5% + gray 37.5%, total mem bar 75% = solid 65.625% + gray 9.375%.
    assert.equal(rows.h3.verdict, "稍后再派");
    assert.equal(rows.h3.cpu.text, "65");
    assert.equal(rows.h3.mem.text, "24.0");
    assert.equal(rows.h3.cpu.color, c.foreground, "recent dispatch never colours CPU");
    assert.equal(rows.h3.mem.color, c.foreground, "recent dispatch never colours memory");
    assert.ok(rows.h3.aria.includes("刚派出任务，约 20 秒后再看"), rows.h3.aria);
    expectApprox(rows.h3.cpu.fillW / rows.h3.cpu.barW, 0.275, 0.04, "H3 CPU solid 27.5%");
    expectApprox(rows.h3.cpu.resW / rows.h3.cpu.barW, 0.375, 0.04, "H3 CPU reserved 37.5%");
    expectApprox((rows.h3.cpu.fillW + rows.h3.cpu.resW) / rows.h3.cpu.barW, 0.65, 0.04, "H3 CPU total 65%");
    expectApprox(rows.h3.cpu.resLeft, rows.h3.cpu.fillRight, 1.0, "H3 CPU gray flush right of solid");
    expectApprox((rows.h3.mem.fillW + rows.h3.mem.resW) / rows.h3.mem.barW, 0.75, 0.04, "H3 mem total 75%");

    // H9: paused keeps 已暂停接单 while colouring CPU 35% yellow by true remaining.
    assert.equal(rows.h9.verdict, "已暂停接单");
    assert.equal(rows.h9.cpu.color, c.warning);
    assert.equal(rows.h9.mem.color, c.foreground);
    assert.ok(rows.h9.aria.includes("已暂停接单，暂不派发新任务"));

    // H11: backing_off shows 退避中 while colouring CPU 35% yellow by true remaining.
    assert.equal(rows.h11.verdict, "退避中");
    assert.equal(rows.h11.cpu.color, c.warning);
    assert.equal(rows.h11.mem.color, c.foreground);
    assert.ok(rows.h11.aria.includes("上次任务异常，正在退避"));

    await fx(() => window.fixture.r144Unmount());
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  }
});
