/** R188 — real Edge (CA_BROWSER_CHANNEL=msedge) pixel/colour/shape/accessibility evidence. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchHeadlessChromium } from "./launch-chromium.mjs";
import { evaluateElasticSchedule, buildHostTelemetrySignal, HOST_RESERVATION_TTL_MS } from "../../shared/elastic-scheduler.ts";
import { buildCapacityHostView } from "../../shared/capacity-build.ts";
import { capacityMetricColor, capacityBarColor, capacityDotColor, capacityConclusionColor, capacityPalette } from "../../client/capacity-view-model.ts";
import { orchestratorViewSchema } from "../../shared/scheduler.ts";

const deferredCases = [];
const deferred = process.env.CHO_R188_VERIFY_HOST === "1";
function r188Test(name, fn) {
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
async function closeR188Browser() {
  const kill = () => browser.process()?.kill("SIGKILL");
  try { await Promise.race([browser.close(), new Promise((_, reject) => setTimeout(() => reject(new Error("browser close timeout")), 5000))]); } catch { try { kill(); } catch { /* gone */ } }
  server.closeAllConnections?.();
  try { await Promise.race([new Promise((ok) => server.close(ok)), new Promise((_, reject) => setTimeout(() => reject(new Error("server close timeout")), 5000))]); } catch { /* best effort */ }
}
if (!deferred) after(closeR188Browser);
export { closeR188Browser };
export const R188_EDGE_CASES = deferredCases;
const fx = (fn, arg) => page.evaluate(fn, arg);

/* --------------------------------------------------------------------------------------------- */
/* Real-judge fixture generation (no hand-written conclusions contradicting thresholds)          */
/* --------------------------------------------------------------------------------------------- */

const T0 = 1_815_000_000_000;
const EVIDENCE_DIR = process.env.R188_UI_EVIDENCE_DIR?.trim() || null;

function buildRecord(spec, reservations = null) {
  const cores = spec.cores ?? 8;
  const role = spec.role ?? "interactive";
  const avg = spec.avg ?? 0.1;
  const short = spec.short ?? avg;
  const totalMB = spec.totalMB ?? 32768;
  const availMB = spec.availMB ?? 22528;
  const usedMB = totalMB - availMB;
  const memPercent = spec.memPercent ?? Math.round((usedMB / totalMB) * 100);
  const runningCount = spec.runningCount ?? 0;
  const spanMs = spec.spanMs ?? 60_000;
  const offline = spec.offline === true;
  const controller = spec.controller === true;
  const paused = spec.paused === true;
  let signal = null;
  try {
    signal = buildHostTelemetrySignal({
      serverId: spec.serverId,
      state: paused ? "paused" : "open",
      role,
      cpuCores: cores,
      cpuAvg60s: avg,
      cpuShortRatio: short,
      availMemMB: availMB,
      sampledAt: T0,
      ttlMs: 90_000,
    });
  } catch { signal = null; }
  // Mature steady sessions (running well past the 20s warmup) contribute zero virtual buffer;
  // only the pending task / reservations are charged. This mirrors a real long-running host.
  const iso = (ms) => new Date(ms).toISOString();
  const sessions = Array.from({ length: Math.max(0, runningCount) }, (_, index) => ({
    id: `steady-${spec.serverId}-${index}`, status: "running", weight: "light", createdAt: iso(T0 - 60_000), updatedAt: iso(T0 - 60_000),
  }));
  const host = {
    serverId: spec.serverId, label: spec.label, online: !offline, reachable: !offline, status: offline ? "offline" : "ok",
    runningCount, running: [], sessions, dshRunningCount: spec.dshRunningCount ?? 0,
    requireAuthoritativeTelemetry: true, telemetry: signal,
  };
  // A real claim snapshots already-existing session ids as known; keep the same semantics so
  // mature sessions never retire the freshly claimed reservation in this fixture.
  const effectiveReservations = Array.isArray(reservations)
    ? reservations.map((item) => ({ ...item, knownSessionIds: [...sessions.map((session) => session.id), ...(Array.isArray(item.knownSessionIds) ? item.knownSessionIds : [])] }))
    : reservations;
  const evaluations = {};
  for (const weight of ["heavy", "normal", "light"]) {
    evaluations[weight] = evaluateElasticSchedule({ hosts: [host], now: T0, taskWeight: weight, reservations: effectiveReservations }).hosts[0];
  }
  const capacity = buildCapacityHostView({
    evaluations,
    offline,
    isController: controller,
    facts: {
      role,
      totalMemMB: totalMB,
      availMemMB: availMB,
      memPercent,
      baseReserveMB: evaluations.heavy.baseReserveMB,
      cpuCores: cores,
      cpuAvg60s: avg,
      cpuUsageRatio: short,
      cpuShortRatio: short,
      cpuAvg60sSpanMs: spanMs,
    },
  });
  const snapshot = {
    serverId: spec.serverId, hostname: `${spec.serverId}-host`, platform: "win32", cpuCores: cores,
    cpuUsageRatio: short, cpuUsedCores: Number((short * cores).toFixed(1)), cpuPercent: Math.round(short * 100), cpuReady: true,
    cpuAvg60s: avg, cpuAvg60sSpanMs: spanMs,
    totalMemMB: totalMB, availMemMB: availMB, usedMemMB: usedMB, memUsageRatio: usedMB / totalMB, memPercent,
    containerCapped: false, capacityState: paused ? "paused" : controller ? "controller" : "open", hostRole: role,
    runningCount, dshRunningCount: spec.dshRunningCount ?? 0, sampledAt: T0,
  };
  const viewHost = {
    serverId: spec.serverId, label: spec.label, isLocal: false, isController: controller, online: !offline,
    cpuReady: true, cpuPercent: snapshot.cpuPercent, cpuAvg60s: avg, cpuCores: cores, cpuUsedCores: snapshot.cpuUsedCores,
    memPercent, memUsedGB: usedMB / 1024, memTotalGB: totalMB / 1024, availMemMB: availMB,
    runningCount, dshRunningCount: spec.dshRunningCount ?? 0, stale: false, error: null,
    statusText: capacity.verdict.label, statusTone: "ok", capacity,
  };
  return { spec, snapshot, viewHost, capacity };
}

const NORMAL_SPECS = [
  { serverId: "srv-gong", label: "公司-pc", cores: 16, avg: 0.07, short: 0.08, totalMB: 32768, availMB: 24576, runningCount: 0, expect: "ok" },
  { serverId: "srv-jia", label: "家里-pc", cores: 12, avg: 0.12, short: 0.12, totalMB: 32256, availMB: 17408, runningCount: 1, expect: "ok" },
  { serverId: "srv-ben", label: "公司-笔记本", cores: 8, avg: 0.20, short: 0.20, totalMB: 32461, availMB: 14951, runningCount: 0, expect: "ok" },
  { serverId: "srv-cage", label: "公司-pc-cage", cores: 4, avg: 0.06, short: 0.06, totalMB: 15974, availMB: 9932, runningCount: 0, expect: "ok" },
];
const MIXED_SPECS = [
  // User's explicit examples: 8-core interactive 47% → 仅小任务; 57% → 稍后再派.
  { serverId: "srv-ben", label: "公司-笔记本", cores: 8, avg: 0.47, short: 0.47, totalMB: 32768, availMB: 22528, runningCount: 1, expect: "small_only" },
  { serverId: "srv-jia", label: "家里-pc", cores: 8, avg: 0.57, short: 0.57, totalMB: 32768, availMB: 24576, runningCount: 2, expect: "wait" },
  { serverId: "srv-cage", label: "公司-pc-cage", cores: 8, avg: 0.72, short: 0.72, totalMB: 32768, availMB: 22528, runningCount: 3, expect: "red" },
  { serverId: "srv-home", label: "家里-备用机", offline: true, runningCount: 0, expect: "offline" },
];
const MUTED_SPECS = [
  { serverId: "srv-gong", label: "公司-pc", cores: 16, avg: 0.07, short: 0.08, totalMB: 32768, availMB: 24576, runningCount: 0, expect: "ok" },
  { serverId: "srv-controller", label: "公司-pc（主控）", controller: true, cores: 16, avg: 0.12, short: 0.12, totalMB: 32768, availMB: 24576, runningCount: 4, expect: "controller" },
  { serverId: "srv-home", label: "家里-备用机", offline: true, runningCount: 0, expect: "offline" },
];
const STRESS_SPECS = [
  { serverId: "srv-long", label: "公司-华东区域-超长名称-高性能计算节点-0007-研发专用机", cores: 16, avg: 1.0, short: 1.0, totalMB: 262144, availMB: 134656, runningCount: 128, expect: "red" },
  { serverId: "srv-two", label: "公司-华北区域-二号超长命名工作站-0008", cores: 16, avg: 0.20, short: 0.21, totalMB: 262144, availMB: 200704, runningCount: 100, expect: "ok" },
  { serverId: "srv-three", label: "家里-pc", cores: 8, avg: 0.47, short: 0.47, totalMB: 32768, availMB: 22528, runningCount: 0, expect: "small_only" },
  { serverId: "srv-four", label: "公司-笔记本", cores: 8, avg: 0.57, short: 0.57, totalMB: 32768, availMB: 24576, runningCount: 12, expect: "wait" },
  { serverId: "srv-five", label: "公司-pc-cage", cores: 8, avg: 0.12, short: 0.12, totalMB: 32768, availMB: 30720, runningCount: 0, expect: "ok" },
  { serverId: "srv-six", label: "公司-测试机", cores: 4, avg: 0.72, short: 0.72, totalMB: 16384, availMB: 11264, runningCount: 7, expect: "red" },
  { serverId: "srv-seven", label: "家里-媒体机", offline: true, runningCount: 0, expect: "offline" },
];

function fixtureFor(specs) {
  const records = specs.map((spec) => buildRecord(spec));
  for (let i = 0; i < records.length; i += 1) assert.equal(records[i].capacity.verdict.code, specs[i].expect, `${specs[i].label} real judge conclusion`);
  const hosts = records.map((record) => ({ serverId: record.spec.serverId, label: record.spec.label, status: "online" }));
  const snapshots = Object.fromEntries(records.map((record) => [record.spec.serverId, record.snapshot]));
  const views = {
    [records[0].spec.serverId]: {
      version: 1, role: "controller", generatedAt: new Date(T0).toISOString(), doorbellPaused: false,
      summaryLine: "当前无任务被主机资源卡住 · 暂无运行中会话", hosts: records.map((record) => record.viewHost), doorbells: [],
    },
  };
  const parsed = orchestratorViewSchema.safeParse(views[records[0].spec.serverId]);
  if (!parsed.success) throw new Error(`R188 fixture view violates the real RPC schema: ${JSON.stringify(parsed.error.issues.slice(0, 4))}`);
  return { records, hosts, snapshots, views };
}

const RGB = {
  // R188 r3: capacity rows use the approved lightly-deepened light muted token #6a6a73
  // (rgb 106,106,115) so the collapsed mobile bar on surface2 reaches >=4.5:1. The ordinary
  // host theme muted #71717a stays for non-row chrome such as icons/labels/supplements.
  light: { success: "rgb(32, 116, 74)", warning: "rgb(180, 83, 9)", danger: "rgb(176, 65, 56)", neutralBar: "rgb(161, 161, 170)", reservation: "rgb(212, 212, 216)", foreground: "rgb(26, 26, 30)", muted: "rgb(106, 106, 115)", themeMuted: "rgb(113, 113, 122)", surface: "rgb(255, 255, 255)", surface1: "rgb(250, 250, 250)", surface2: "rgb(244, 244, 245)" },
  dark: { success: "rgb(74, 222, 128)", warning: "rgb(245, 158, 11)", danger: "rgb(255, 123, 114)", neutralBar: "rgb(113, 113, 122)", reservation: "rgb(82, 82, 91)", foreground: "rgb(244, 244, 245)", muted: "rgb(161, 161, 170)", themeMuted: "rgb(161, 161, 170)", surface: "rgb(11, 11, 14)", surface1: "rgb(19, 19, 24)", surface2: "rgb(27, 27, 34)" },
};
const TRANSPARENT = "rgba(0, 0, 0, 0)";

async function mount(specs, { mobile, themeName }) {
  const fixture = fixtureFor(specs);
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1200, height: 900 });
  await fx(async (input) => {
    await window.fixture.mountHostResources(input);
  }, {
    mobile, compact: mobile, themeName, hosts: fixture.hosts, snapshots: fixture.snapshots, views: fixture.views,
    showTopSlot: true, sidebarWidth: mobile ? 390 : 320,
  });
  if (mobile) {
    await page.getByTestId("host-resource-summary").waitFor({ state: "visible" });
    await page.waitForFunction((count) => document.querySelectorAll('[data-testid^="host-resource-chip-name-"]').length === count, Math.min(4, fixture.hosts.length));
  } else {
    await page.getByTestId("host-resources-summary").waitFor({ state: "visible" });
    await page.waitForFunction((count) => document.querySelectorAll('[data-testid^="host-resources-pc-chip-"]').length === count, Math.min(4, fixture.hosts.length));
  }
  // The authoritative view is fetched asynchronously after the first resource poll; wait until
  // the runtime actually holds the scheduler capacity records before asserting pixels.
  await page.waitForFunction(() => {
    const key = Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1");
    const view = globalThis[key]?.getState?.()?.orchestratorView;
    return Boolean(view && view.hosts && view.hosts.some((host) => host.capacity && host.capacity.source === "scheduler"));
  }, null, { timeout: 8000 });
  await page.waitForTimeout(120);
  return fixture;
}

async function openExpanded(mobile) {
  await page.getByTestId(mobile ? "host-resource-summary" : "host-resources-summary").click();
  await page.getByTestId("host-capacity-panel").waitFor({ state: "visible" });
  await page.waitForTimeout(80);
}

async function readPanel(mobile) {
  return await fx((mobileFlag) => {
    const parseRgb = (value) => {
      const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?/.exec(String(value));
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    const lum = ({ r, g, b }) => {
      const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const contrast = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
    const panel = document.querySelector('[data-testid="host-capacity-panel"]');
    if (!panel) return null;
    const surface = parseRgb(getComputedStyle(panel).backgroundColor);
    const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const style = (el) => el ? getComputedStyle(el) : null;
    const q = (id) => panel.querySelector(`[data-testid="${id}"]`);
    const rows = [...panel.querySelectorAll('[data-testid^="host-capacity-row-"]')].map((row) => {
      const id = row.getAttribute('data-testid').slice('host-capacity-row-'.length);
      const dot = q(`host-capacity-dot-${id}`);
      const verdict = q(`host-capacity-verdict-${id}`);
      const name = q(`host-capacity-name-${id}`);
      const cpuValue = q(`host-capacity-cpu-value-${id}`);
      const memValue = q(`host-capacity-mem-value-${id}`);
      const cpuFill = q(`host-capacity-cpu-fill-${id}`);
      const memFill = q(`host-capacity-mem-fill-${id}`);
      const cpuBar = q(`host-capacity-cpu-bar-${id}`);
      const memBar = q(`host-capacity-mem-bar-${id}`);
      const cpuReserved = q(`host-capacity-cpu-reserved-${id}`);
      const memReserved = q(`host-capacity-mem-reserved-${id}`);
      const arrow = q(`host-capacity-cpu-arrow-${id}`);
      const star = q(`host-capacity-cpu-star-${id}`);
      const sessions = q(`host-capacity-sessions-${id}`);
      const dotStyle = style(dot);
      const children = dot ? [...dot.children].map((child) => ({ background: getComputedStyle(child).backgroundColor, ...rect(child) })) : [];
      return {
        id,
        row: rect(row),
        opacity: style(row)?.opacity,
        rowOverflow: row.scrollWidth - row.clientWidth,
        title: row.getAttribute('title'),
        aria: row.getAttribute('aria-label'),
        name: { text: name?.textContent ?? '', ...rect(name), overflow: name ? name.scrollWidth - name.clientWidth : null, css: name ? { overflow: style(name).overflow, textOverflow: style(name).textOverflow, whiteSpace: style(name).whiteSpace, color: style(name).color } : null },
        verdict: { text: verdict?.textContent ?? '', color: style(verdict)?.color, ...rect(verdict) },
        dot: { shapeChildren: children, background: dotStyle?.backgroundColor, borderColor: dotStyle?.borderTopColor, borderWidth: dotStyle?.borderTopWidth, borderRadius: dotStyle?.borderRadius, ...rect(dot) },
        cpu: { value: cpuValue?.textContent ?? '', color: style(cpuValue)?.color, rect: rect(cpuValue), bar: rect(cpuBar), fill: rect(cpuFill), fillColor: style(cpuFill)?.backgroundColor, reserved: cpuReserved ? { ...rect(cpuReserved), color: style(cpuReserved).backgroundColor } : null, arrow: arrow ? { text: arrow.textContent, color: style(arrow).color } : null, star: star ? star.textContent : null },
        mem: { value: memValue?.textContent ?? '', color: style(memValue)?.color, rect: rect(memValue), bar: rect(memBar), fill: rect(memFill), fillColor: style(memFill)?.backgroundColor, reserved: memReserved ? { ...rect(memReserved), color: style(memReserved).backgroundColor } : null },
        sessions: { text: sessions?.textContent ?? '', color: style(sessions)?.color, rect: rect(sessions) },
      };
    });
    const colorOfIcon = (button) => [...button.querySelectorAll('[data-icon]')].map((el) => ({ icon: el.getAttribute('data-icon'), color: getComputedStyle(el).color }));
    const buttons = {};
    for (const key of ['refresh', 'pause-toggle', 'settings-toggle']) {
      const prefix = mobileFlag ? 'host-resource' : 'host-resources';
      const button = panel.querySelector(`[data-testid="${prefix}-${key}"]`);
      if (!button) continue;
      const bs = style(button);
      const inner = button.firstElementChild;
      const is = style(inner);
      buttons[key] = {
        label: button.getAttribute('aria-label'), title: button.getAttribute('title'), ...rect(button), icons: colorOfIcon(button), expanded: button.getAttribute('aria-expanded'), inner: rect(inner),
        buttonStyle: { backgroundColor: bs?.backgroundColor, borderTopWidth: bs?.borderTopWidth, borderTopColor: bs?.borderTopColor, borderRadius: bs?.borderRadius, borderStyle: bs?.borderTopStyle, opacity: bs?.opacity },
        innerStyle: { backgroundColor: is?.backgroundColor, borderTopWidth: is?.borderTopWidth, borderTopColor: is?.borderTopColor, borderRadius: is?.borderRadius, borderStyle: is?.borderTopStyle, opacity: is?.opacity },
      };
    }
    const columns = {
      cpu: rect(q('host-capacity-col-cpu')), mem: rect(q('host-capacity-col-mem')), sessions: rect(q('host-capacity-col-sessions')),
      count: panel.querySelectorAll('[data-testid="host-capacity-col-cpu"]').length,
    };
    // Contrast of every visible text-bearing element inside the panel against the panel surface.
    const textChecks = [];
    for (const el of panel.querySelectorAll('*')) {
      const own = [...el.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent.trim()).join('');
      if (!own) continue;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || cs.visibility === 'hidden' || cs.display === 'none') continue;
      const fg = parseRgb(cs.color);
      if (!fg || !surface) continue;
      // R188 r2 R-06: real composited contrast includes every ancestor opacity, not just the raw color token.
      let effectiveOpacity = 1;
      for (let ancestor = el; ancestor; ancestor = ancestor.parentElement) {
        const value = Number.parseFloat(getComputedStyle(ancestor).opacity);
        if (Number.isFinite(value)) effectiveOpacity *= value;
        if (ancestor === panel) break;
      }
      const alpha = Math.max(0, Math.min(1, fg.a * effectiveOpacity));
      const effective = { r: fg.r * alpha + surface.r * (1 - alpha), g: fg.g * alpha + surface.g * (1 - alpha), b: fg.b * alpha + surface.b * (1 - alpha) };
      const owner = el.closest('[data-testid^="host-capacity-row-"]');
      const rowId = owner ? owner.getAttribute('data-testid').slice('host-capacity-row-'.length) : null;
      textChecks.push({ rowId, text: own.slice(0, 40), fontSize: cs.fontSize, color: cs.color, effectiveColor: `rgb(${Math.round(effective.r)}, ${Math.round(effective.g)}, ${Math.round(effective.b)})`, effectiveOpacity: Number(effectiveOpacity.toFixed(4)), contrast: contrast(effective, surface) });
    }
    return {
      panelText: panel.innerText,
      panel: rect(panel),
      overflowX: panel.scrollWidth - panel.clientWidth,
      columns,
      rows,
      buttons,
      colors: { surface: getComputedStyle(panel).backgroundColor, title: style(q('host-capacity-title'))?.color },
      textChecks,
      reservedNodes: panel.querySelectorAll('[data-testid^="host-capacity-"][data-testid*="-reserved-"]').length,
      arrowNodes: panel.querySelectorAll('[data-testid^="host-capacity-cpu-arrow-"]').length,
      panels: document.querySelectorAll('[data-testid="host-capacity-panel"]').length,
    };
  }, mobile);
}

function expectApprox(actual, expected, epsilon, message) {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${message}: expected ${expected} ±${epsilon}, got ${actual}`);
}

function formatGB(gb) {
  return gb.toFixed(1);
}

async function assertScenario(mobile, themeName, stateName, specs, saveScreenshots = true) {
  pageErrors.length = 0;
  consoleErrors.length = 0;
  const fixture = await mount(specs, { mobile, themeName });
  const colors = RGB[themeName];
  const isDark = themeName === "dark";
  const suffix = `${mobile ? "mobile-390" : "desktop"}-${themeName}-${stateName}`;
  if (saveScreenshots && EVIDENCE_DIR) {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    await page.screenshot({ path: join(EVIDENCE_DIR, `r188-${suffix}-collapsed.png`), fullPage: false });
  }
  // Collapsed: single line, shape-coded dot before short name, numbers neutral/trigger-coloured,
  // accessible text + native hover title carry the conclusion.
  const collapsed = await fx((mobileFlag) => {
    const bar = document.querySelector(`[data-testid="${mobileFlag ? 'host-resource' : 'host-resources'}-bar"]`);
    const summary = bar.querySelector(`[data-testid="${mobileFlag ? 'host-resource' : 'host-resources'}-summary"]`);
    const chips = [...bar.querySelectorAll(`[data-testid^="${mobileFlag ? 'host-resource-chip-' : 'host-resources-pc-chip-'}"]`)].filter((chip) => {
      const tid = chip.getAttribute('data-testid');
      return mobileFlag ? /^host-resource-chip-(?!dot-|name-)/.test(tid) : true;
    });
    return {
      title: summary.getAttribute('title'), aria: summary.getAttribute('aria-label'), rect: (() => { const r = bar.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; })(),
      chips: chips.map((chip) => {
        const id = chip.getAttribute('data-testid').replace(mobileFlag ? 'host-resource-chip-' : 'host-resources-pc-chip-', '');
        const prefix = mobileFlag ? 'host-resource' : 'host-resources-pc';
        const dot = chip.querySelector(`[data-testid="${prefix}-${mobileFlag ? 'chip-dot' : 'dot'}-${id}"]`);
        const cpu = chip.querySelector(`[data-testid="${prefix}-${mobileFlag ? 'value-cpu' : 'value-cpu'}-${id}"]`) ?? chip.querySelector(`[data-testid="host-resources-pc-value-cpu-${id}"]`);
        const mem = chip.querySelector(`[data-testid="host-resources-pc-value-mem-${id}"]`) ?? chip.querySelector(`[data-testid="host-resource-value-mem-${id}"]`);
        return { id, text: chip.innerText.replace(/\s+/g, ' ').trim(), height: chip.getBoundingClientRect().height, dotBg: dot ? getComputedStyle(dot).backgroundColor : null, dotBorder: dot ? getComputedStyle(dot).borderTopColor : null, cpuText: cpu?.textContent ?? '', cpuColor: cpu ? getComputedStyle(cpu).color : null, memText: mem?.textContent ?? '', memColor: mem ? getComputedStyle(mem).color : null };
      }),
    };
  }, mobile);
  assert.ok(collapsed.aria.includes("结论："), "collapsed accessibility text includes conclusions");
  assert.equal(collapsed.title, collapsed.aria, "desktop/mobile hover title mirrors full accessible semantics");
  for (const record of fixture.records) {
    const v = record.capacity.verdict;
    assert.ok(collapsed.aria.includes(`${record.spec.label}，结论：${v.label}`), `${suffix} collapsed aria includes ${record.spec.label} ${v.label}; actual=${collapsed.aria.slice(0, 800)}`);
    const chip = collapsed.chips[fixture.records.indexOf(record)];
    if (!chip) continue;
    // R190: collapsed single-line meters show remaining percentages (CPU keeps * for partial/legacy).
    const collapsedCpu = v.code === "offline" || record.capacity.metrics.remainingCpuPercent === null ? "—" : `${record.capacity.metrics.remainingCpuPercent}${record.capacity.metrics.cpuStar ? "*" : ""}`;
    const collapsedMem = v.code === "offline" || record.capacity.metrics.remainingMemPercent === null ? "—" : String(record.capacity.metrics.remainingMemPercent);
    assert.equal(chip.cpuText, collapsedCpu, `${suffix}/${record.spec.serverId} collapsed CPU percent`);
    assert.equal(chip.memText, collapsedMem, `${suffix}/${record.spec.serverId} collapsed memory percent`);
    if (v.code === "ok") {
      assert.equal(chip.cpuColor, colors.foreground, "green verdict leaves CPU number neutral");
      assert.equal(chip.memColor, colors.foreground, "green verdict leaves memory number neutral");
      assert.equal(chip.dotBg, colors.success, "green status dot solid success");
    } else if (v.code === "small_only" || v.code === "wait") {
      assert.equal(chip.dotBorder, colors.warning);
      if (v.cpuTriggered) { assert.equal(chip.cpuColor, colors.warning); assert.equal(chip.memColor, colors.foreground); }
    } else if (v.code === "red") {
      assert.equal(chip.dotBg, colors.danger, "red status dot solid square in danger colour");
      assert.equal(chip.cpuColor, colors.danger);
      assert.equal(chip.memColor, colors.foreground);
    } else if (v.code === "offline") {
      assert.equal(chip.cpuText, "—"); assert.equal(chip.memText, "—");
      assert.equal(chip.cpuColor, colors.muted, "offline collapsed CPU dash uses the muted row gray");
      assert.equal(chip.memColor, colors.muted, "offline collapsed memory dash uses the muted row gray");
    } else if (v.code === "controller") {
      assert.equal(chip.cpuColor, colors.muted, "controller collapsed CPU value uses the muted row gray");
      assert.equal(chip.memColor, colors.muted, "controller collapsed memory value uses the muted row gray");
    }
  }

  await openExpanded(mobile);
  const data = await readPanel(mobile);
  assert.ok(data, "expanded panel present");
  assert.equal(data.panels, 1, "exactly one unified panel (no duplicated desktop/mobile copies)");
  assert.match(data.panelText, /主机/);
  assert.equal(/优先派|推荐顺序|排名|台可承接|还能接\s*\d+\s*个任务|60 秒平均/.test(data.panelText), false, `forbidden copy absent from rows: ${data.panelText}`);
  assert.equal(data.rows.some((row) => row.verdict.text === "可承接"), fixture.records.some((record) => record.capacity.verdict.code === "ok"), "green conclusion word only when a green host exists");
  assert.equal(data.columns.count, 1, "column header appears once");
  assert.equal(data.rows.length, fixture.records.length, "fixed row count");
  assert.deepEqual(data.rows.map((row) => row.id), fixture.records.map((record) => record.spec.serverId), "fixed host order, never reordered by load");
  assert.ok(data.overflowX <= 0, `panel horizontal overflow ${data.overflowX}`);
  expectApprox(data.columns.cpu.left, data.rows[0].cpu.bar.left, 0.75, "CPU header aligns with first metric cell");
  expectApprox(data.columns.mem.left, data.rows[0].mem.bar.left, 0.75, "memory header aligns with first metric cell");
  assert.ok(data.columns.sessions.right <= data.rows[0].row.right + 0.75, "sessions column stays inside row");

  for (let i = 0; i < fixture.records.length; i += 1) {
    const record = fixture.records[i];
    const row = data.rows[i];
    const v = record.capacity.verdict;
    const m = record.capacity.metrics;
    assert.equal(row.verdict.text, v.label, `${suffix}/${record.spec.serverId} visible conclusion`);
    assert.equal(row.verdict.color, v.tone === "warning" ? colors.warning : v.tone === "danger" ? colors.danger : v.tone === "muted" ? colors.muted : colors.foreground, `${suffix}/${record.spec.serverId} conclusion colour (green uses foreground)`);
    if (v.code === "ok") assert.notEqual(row.verdict.color, colors.success, "green conclusion text is ordinary foreground, not green");
    assert.equal(row.dot.background, v.code === "ok" ? colors.success : v.code === "red" ? colors.danger : TRANSPARENT, `${suffix}/${record.spec.serverId} dot shape fill`);
    if (v.code === "ok") { assert.ok(parseFloat(row.dot.borderRadius) >= 3); assert.equal(row.dot.shapeChildren.length, 0); }
    if (v.code === "small_only") { assert.equal(row.dot.borderColor, colors.warning); assert.equal(row.dot.shapeChildren.length, 1); assert.equal(row.dot.shapeChildren[0].background, colors.warning); }
    if (v.code === "wait") { assert.equal(row.dot.borderColor, colors.warning); assert.equal(row.dot.shapeChildren.length, 0); assert.equal(row.dot.borderRadius !== "0px", true); }
    if (v.code === "red") { assert.equal(row.dot.borderRadius, "1.5px"); }
    if (v.code === "offline") { assert.equal(row.dot.shapeChildren.length, 1); assert.equal(row.dot.shapeChildren[0].background, colors.muted); assert.equal(row.dot.shapeChildren[0].height, 2); }

    assert.ok(row.title && row.title.includes(`结论：${v.label}`), `${suffix}/${i} hover title includes conclusion`);
    assert.ok(row.aria && row.aria.includes(`结论：${v.label}`), `${suffix}/${i} aria includes conclusion`);
    if (v.code !== "ok") assert.ok(row.aria.includes(v.reasonText), `${suffix}/${i} aria includes structured reason ${v.reasonText}`);
    if (v.code === "offline") {
      assert.equal(row.cpu.value, "—"); assert.equal(row.mem.value, "—"); assert.equal(row.sessions.text, "—");
      assert.equal(row.cpu.fill, null, "offline draws no CPU bar"); assert.equal(row.mem.fill, null, "offline draws no memory bar");
      assert.equal(row.opacity, "1", "offline row is weakened by a direct muted color, never by ancestor opacity");
      assert.equal(row.name.css?.color, colors.muted, "offline hostname uses the same muted gray as controller rows");
      assert.equal(row.verdict.color, colors.muted, "offline conclusion uses the muted gray");
      assert.equal(row.cpu.color, colors.muted, "offline CPU dash uses the muted gray");
      assert.equal(row.mem.color, colors.muted, "offline memory dash uses the muted gray");
      assert.equal(row.sessions.color, colors.muted, "offline sessions dash uses the muted gray");
      assert.equal(row.rowOverflow <= 1, true);
      continue;
    }
    assert.equal(row.cpu.value, String(m.remainingCpuPercent), `${suffix}/${i} CPU visible number is remaining percent based on the 60s avg`);
    assert.equal(row.mem.value, formatGB(m.availableAfterReserveGB), `${suffix}/${i} memory visible number is usable GB after reserve`);
    assert.equal(row.sessions.text, String(record.spec.runningCount ?? 0));
    assert.ok(row.aria.includes("60 秒平均"));
    assert.ok(row.aria.includes(`CPU 剩余 ${m.remainingCpuPercent}%`));
    assert.ok(row.aria.includes("剩余可派余量"));
    assert.ok(row.aria.includes(`内存剩余 ${formatGB(m.availableAfterReserveGB)} GB`));
    if (m.instantaneousRemainingCpuPercent !== null) assert.ok(row.aria.includes(`瞬时 CPU 剩余 ${m.instantaneousRemainingCpuPercent}%`));
    assert.ok(row.aria.includes(`内存总量 ${(m.totalMemMB / 1024).toFixed(1)} GB`));
    // Only the real trigger item is coloured; neutral stays neutral regardless of raw percentage.
    const cpuExpected = capacityMetricColor(v.cpuTriggered, v.tone, isDark, themeName === "dark" ? { foreground: "#f4f4f5", foregroundMuted: "#a1a1aa" } : { foreground: "#1a1a1e", foregroundMuted: "#71717a" });
    const memExpected = capacityMetricColor(v.memoryTriggered, v.tone, isDark, themeName === "dark" ? { foreground: "#f4f4f5", foregroundMuted: "#a1a1aa" } : { foreground: "#1a1a1e", foregroundMuted: "#71717a" });
    assert.equal(row.cpu.color, cpuExpected === "#b45309" ? colors.warning : cpuExpected === "#b04138" ? colors.danger : cpuExpected === "#f59e0b" ? colors.warning : cpuExpected === "#ff7b72" ? colors.danger : colors.foreground, `${suffix}/${i} CPU trigger colour`);
    assert.equal(row.mem.color, memExpected === colors.warning ? colors.warning : memExpected === colors.danger ? colors.danger : colors.foreground, `${suffix}/${i} memory trigger colour`);
    const palette = capacityPalette(isDark, { foreground: isDark ? "#f4f4f5" : "#1a1a1e", foregroundMuted: isDark ? "#a1a1aa" : "#71717a" });
    const neutralBar = isDark ? colors.neutralBar : colors.neutralBar;
    assert.equal(row.cpu.fillColor, v.cpuTriggered ? (v.tone === "danger" ? colors.danger : colors.warning) : neutralBar, `${suffix}/${i} CPU bar colour`);
    assert.equal(row.mem.fillColor, v.memoryTriggered ? (v.tone === "danger" ? colors.danger : colors.warning) : neutralBar, `${suffix}/${i} memory bar colour`);
    void palette; void capacityBarColor;
    // Bars: 2px high, width ratio equals metrics fraction (full at/above admit or zero usable memory).
    const rowHeight = row.row.height;
    if (mobile) expectApprox(rowHeight, 56, 0.75, `${suffix}/${i} mobile row height`); else expectApprox(rowHeight, 48, 0.6, `${suffix}/${i} desktop row height`);
    assert.ok(row.rowOverflow <= 1, `${suffix}/${i} row overflow ${row.rowOverflow}`);
    expectApprox(row.cpu.bar.height, 2, 0.6, `${suffix}/${i} CPU bar 2px`);
    expectApprox(row.mem.bar.height, 2, 0.6, `${suffix}/${i} memory bar 2px`);
    // R190 battery bars: solid fill = net remaining after reservations; solid+gray = physical remaining.
    expectApprox(row.cpu.fill.width / row.cpu.bar.width, m.netCpuRemaining, 0.03, `${suffix}/${i} CPU battery ratio follows net remaining`);
    expectApprox(row.mem.fill.width / row.mem.bar.width, m.netMemRemaining, 0.03, `${suffix}/${i} memory battery ratio follows net remaining`);
    assert.equal(m.reservedCpuSegment, 0, `${suffix}/${i}: no reservation segment in this scenario`);
    assert.equal(m.reservedMemSegment, 0);
    if (m.netCpuRemaining === 1) expectApprox(row.cpu.fill.width, row.cpu.bar.width, 0.75, "full remaining CPU battery is completely full");
    if (m.netMemRemaining === 1) expectApprox(row.mem.fill.width, row.mem.bar.width, 0.75, "full remaining memory battery is completely full");
    if (m.netCpuRemaining === 0) expectApprox(row.cpu.fill.width, 0, 0.75, "empty remaining CPU battery draws an empty solid fill");
    assert.equal(row.cpu.arrow ?? null, null, "non-burst rows never show a burst arrow");
    // Name ellipsis when too long, never pushing metric columns.
    if (mobile) {
      assert.ok(row.name.right <= row.row.right + 0.75 && row.name.right <= row.cpu.bar.left + 0.75, "mobile long name stays in its column");
    } else {
      expectApprox(row.name.width, 96, 0.75, "desktop hostname column width");
      assert.ok(["hidden", "clip"].includes(row.name.css.overflow), "long desktop name is clipped with ellipsis");
    }
    expectApprox(row.cpu.bar.width, mobile ? 76 : 88, 0.75, "CPU column width");
    expectApprox(row.mem.bar.width, mobile ? 84 : 96, 0.75, "memory column width");
  }
  const min = Math.min(...data.textChecks.map((entry) => entry.contrast));
  assert.ok(min >= 4.5, `${suffix}: minimum small-text contrast ${min.toFixed(2)} (${JSON.stringify(data.textChecks.filter((entry) => entry.contrast < 4.5).slice(0, 4))})`);
  // Icon-only title actions with readable names/titles and mobile 44px hit boxes.
  assert.equal(data.buttons.refresh?.label, "立即刷新");
  assert.equal(data.buttons.refresh?.title, "立即刷新");
  assert.equal(data.buttons["pause-toggle"]?.label, "暂停唤醒");
  assert.equal(data.buttons["pause-toggle"]?.title, "暂停唤醒");
  assert.equal(data.buttons["settings-toggle"]?.label, "设置");
  assert.equal(data.buttons["settings-toggle"]?.title, "设置");
  assert.equal(data.buttons.refresh.icons[0].icon, "RefreshCw");
  assert.equal(data.buttons["pause-toggle"].icons[0].icon, "Pause");
  assert.equal(data.buttons["settings-toggle"].icons[0].icon, "Settings");
  for (const key of ["refresh", "pause-toggle", "settings-toggle"]) {
    const button = data.buttons[key];
    assert.equal(button.buttonStyle.borderTopWidth, "0px", `${suffix} ${key} outer hit area has no ring border`);
    assert.equal(button.buttonStyle.backgroundColor, TRANSPARENT, `${suffix} ${key} rests on a transparent background`);
    assert.equal(button.innerStyle.borderTopWidth, "0px", `${suffix} ${key} icon wrapper has no circular border`);
    assert.equal(button.innerStyle.borderRadius, "0px", `${suffix} ${key} icon wrapper is not a bordered round chip`);
    assert.equal(button.innerStyle.backgroundColor, TRANSPARENT, `${suffix} ${key} icon wrapper has no resting fill`);
  }
  if (mobile) {
    for (const key of ["refresh", "pause-toggle", "settings-toggle"]) {
      assert.ok(data.buttons[key].width >= 44 && data.buttons[key].height >= 44, `${suffix} ${key} touch target >=44px`);
      assert.ok(data.buttons[key].inner.width <= 30 && data.buttons[key].inner.height <= 30, `${suffix} ${key} visual size unchanged`);
    }
  }
  // Settings inline row is collapsed by default and toggles open/closed.
  assert.equal(await page.getByTestId(`${mobile ? "host-resource" : "host-resources"}-settings-row`).count(), 0, "settings row default collapsed");
  await page.getByTestId(`${mobile ? "host-resource" : "host-resources"}-settings-toggle`).click();
  const settingsRow = page.getByTestId(`${mobile ? "host-resource" : "host-resources"}-settings-row`);
  await settingsRow.waitFor({ state: "visible" });
  assert.equal(await page.getByTestId(`${mobile ? "host-resource" : "host-resources"}-interval-10`).getAttribute("aria-selected"), "true", "default interval remains 10s");
  for (const seconds of [5, 10, 15, 30]) assert.equal(await page.getByTestId(`${mobile ? "host-resource" : "host-resources"}-interval-${seconds}`).count(), 1);
  assert.equal(await page.getByTestId(`${mobile ? "host-resource" : "host-resources"}-style-bars`).count(), 1);
  assert.equal(await page.getByTestId(`${mobile ? "host-resource" : "host-resources"}-style-rings`).count(), 1);
  const settingsBox = await settingsRow.boundingBox();
  assert.ok(settingsBox && settingsBox.width <= data.panel.width + 0.75, "settings row fits panel width");
  const settingsTextOverflow = await settingsRow.evaluate((el) => el.scrollWidth - el.clientWidth);
  assert.ok(settingsTextOverflow <= 1, `settings row no horizontal overflow: ${settingsTextOverflow}`);
  await page.getByTestId(`${mobile ? "host-resource" : "host-resources"}-settings-toggle`).click();
  assert.equal(await settingsRow.count(), 0, "settings row collapses again");
  if (saveScreenshots && EVIDENCE_DIR) {
    const locator = mobile ? page.getByTestId("host-resource-drawer") : page.getByTestId("host-resources-popover");
    await locator.screenshot({ path: join(EVIDENCE_DIR, `r188-${suffix}-expanded.png`) });
  }
  assert.deepEqual(pageErrors, [], `${suffix} page errors`);
  assert.deepEqual(consoleErrors, [], `${suffix} console errors`);
  await fx(() => window.fixture.r144Unmount());
  return data;
}

/**
 * R188 r2 R-06/R-07 — controller and offline rows are quiet but still readable: one direct muted
 * color on every cell (no ancestor opacity), composited contrast >=4.5:1 in both themes, and the
 * three title actions are borderless muted icons with a soft hover fill and enough hit area.
 */
async function assertMutedScenario(mobile, themeName) {
  pageErrors.length = 0;
  consoleErrors.length = 0;
  const fixture = await mount(MUTED_SPECS, { mobile, themeName });
  const colors = RGB[themeName];
  const suffix = `${mobile ? "mobile-390" : "desktop"}-${themeName}-muted`;
  if (EVIDENCE_DIR) {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    await page.screenshot({ path: join(EVIDENCE_DIR, `r188-${suffix}-collapsed.png`), fullPage: false });
  }
  // R188 r3 R2-01: collapsed muted chips must be measured against their real rendered
  // background (mobile opaque surface2 bar; desktop footer over sidebar surface1), including
  // foreground alpha and every ancestor opacity, before opening the drawer/popover.
  const mutedIds = fixture.records.filter((record) => ["controller", "offline"].includes(record.capacity.verdict.code)).map((record) => record.spec.serverId);
  const collapsedMuted = await fx(({ mobileFlag, ids }) => {
    const parseRgb = (value) => {
      const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?/.exec(String(value));
      return m ? { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) } : null;
    };
    const channel = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    const lum = ({ r, g, b }) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    const contrast = (a, b) => { const l1 = lum(a); const l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
    const backgroundOf = (el) => {
      // Collect nontransparent ancestor backgrounds from the nearest outward until an opaque layer,
      // then alpha-composite any translucent layers back over that base. Real fixture backgrounds
      // are opaque surface tokens, so this resolves the actual rendered bar/sidebar surface.
      const layers = [];
      for (let cur = el; cur; cur = cur.parentElement) {
        const c = parseRgb(getComputedStyle(cur).backgroundColor);
        if (c && c.a > 0) {
          layers.push(c);
          if (c.a >= 1) break;
        }
      }
      let composed = layers.length > 0 ? { ...layers[layers.length - 1] } : { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 2; i >= 0; i -= 1) {
        const top = layers[i];
        composed = { r: top.r * top.a + composed.r * (1 - top.a), g: top.g * top.a + composed.g * (1 - top.a), b: top.b * top.a + composed.b * (1 - top.a), a: 1 };
      }
      return composed;
    };
    const targets = (id) => mobileFlag
      ? [[`host-resource-chip-name-${id}`, "name"], [`host-resource-value-cpu-${id}`, "cpu"], [`host-resource-value-mem-${id}`, "mem"]]
      : [[`host-resources-pc-name-${id}`, "name"], [`host-resources-pc-value-cpu-${id}`, "cpu"], [`host-resources-pc-value-mem-${id}`, "mem"]];
    return ids.flatMap((id) => targets(id).map(([testId, kind]) => {
      const el = document.querySelector(`[data-testid="${testId}"]`);
      if (!el) return { id, kind, testId, missing: true };
      const cs = getComputedStyle(el);
      const fg = parseRgb(cs.color);
      const bg = backgroundOf(el);
      let opacity = 1;
      for (let cur = el; cur; cur = cur.parentElement) {
        const value = Number.parseFloat(getComputedStyle(cur).opacity);
        if (Number.isFinite(value)) opacity *= value;
      }
      const alpha = Math.max(0, Math.min(1, fg.a * opacity));
      const effective = { r: fg.r * alpha + bg.r * (1 - alpha), g: fg.g * alpha + bg.g * (1 - alpha), b: fg.b * alpha + bg.b * (1 - alpha) };
      return {
        id, kind, testId, text: el.textContent ?? "", rawColor: cs.color,
        background: `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})`,
        effectiveColor: `rgb(${Math.round(effective.r)}, ${Math.round(effective.g)}, ${Math.round(effective.b)})`,
        effectiveOpacity: Number(opacity.toFixed(4)), contrast: contrast(effective, bg),
      };
    }));
  }, { mobileFlag: mobile, ids: mutedIds });
  assert.equal(mutedIds.length, 2, `${suffix} fixture has controller and offline muted chips`);
  assert.equal(collapsedMuted.length, 6, `${suffix} six collapsed muted text nodes (alias + CPU + memory per quiet chip)`);
  const expectedCollapsedBackground = mobile ? colors.surface2 : colors.surface1;
  for (const entry of collapsedMuted) {
    assert.notEqual(entry.missing, true, `${suffix}/${entry.id} collapsed ${entry.kind} node exists`);
    assert.ok(entry.text.trim().length > 0, `${suffix}/${entry.id} collapsed ${entry.kind} has visible text`);
    assert.equal(entry.background, expectedCollapsedBackground, `${suffix}/${entry.id} ${entry.kind} measured on its real collapsed background surface`);
    assert.equal(entry.effectiveOpacity, 1, `${suffix}/${entry.id} collapsed ${entry.kind} has no ancestor opacity`);
    assert.ok(entry.contrast >= 4.5, `${suffix}/${entry.id} collapsed ${entry.kind} "${entry.text}" composited contrast ${entry.contrast.toFixed(4)} on ${entry.background} < 4.5`);
    assert.equal(entry.rawColor, colors.muted, `${suffix}/${entry.id} collapsed ${entry.kind} uses the approved muted row token`);
    assert.equal(entry.effectiveColor, colors.muted, `${suffix}/${entry.id} collapsed ${entry.kind} composites to the approved muted row token`);
  }
  if (themeName === "light") {
    const target = mobile ? 4.7 : 5.0;
    for (const entry of collapsedMuted) assert.ok(entry.contrast >= target, `${suffix}/${entry.id} collapsed ${entry.kind} approved token should reach >=${target}:1 on light ${mobile ? "surface2" : "surface1"}, got ${entry.contrast.toFixed(4)}`);
  }
  await openExpanded(mobile);
  const data = await readPanel(mobile);
  assert.ok(data, "muted panel present");
  const rowsById = new Map(data.rows.map((row) => [row.id, row]));
  for (const record of fixture.records) {
    const id = record.spec.serverId;
    const row = rowsById.get(id);
    assert.ok(row, `${suffix}/${id} row exists`);
    const verdict = record.capacity.verdict;
    assert.equal(row.opacity, "1", `${suffix}/${id} row has no ancestor opacity layer`);
    if (verdict.code === "controller" || verdict.code === "offline") {
      assert.equal(row.name.css?.color, colors.muted, `${suffix}/${id} hostname uses direct muted gray`);
      assert.equal(row.verdict.color, colors.muted, `${suffix}/${id} conclusion uses direct muted gray`);
      assert.equal(row.cpu.value.trim(), verdict.code === "controller" ? String(record.capacity.metrics.remainingCpuPercent) : "—");
      assert.equal(row.cpu.color, colors.muted, `${suffix}/${id} CPU cell uses direct muted gray`);
      assert.equal(row.mem.color, colors.muted, `${suffix}/${id} memory cell uses direct muted gray`);
      assert.equal(row.sessions.color, colors.muted, `${suffix}/${id} sessions cell uses direct muted gray`);
      if (verdict.code === "controller") {
        assert.equal(row.sessions.text, "", "controller session cell stays blank");
        assert.equal(row.dot.borderColor, colors.muted, "controller hollow circle is muted");
      } else {
        assert.equal(row.dot.shapeChildren[0]?.background, colors.muted, "offline dash is muted");
      }
      const mutedChecks = data.textChecks.filter((entry) => entry.rowId === id);
      assert.ok(mutedChecks.length >= 4, `${suffix}/${id} has visible muted cells covered by contrast checks`);
      for (const check of mutedChecks) {
        assert.equal(check.effectiveOpacity, 1, `${suffix}/${id} "${check.text}" effective opacity`);
        assert.equal(check.effectiveColor, colors.muted, `${suffix}/${id} "${check.text}" composites to the approved muted gray`);
        assert.ok(check.contrast >= 4.5, `${suffix}/${id} "${check.text}" muted contrast ${check.contrast.toFixed(2)} >= 4.5`);
      }
    } else {
      // Control: an ordinary green row remains full-strength foreground, not muted.
      assert.equal(row.name.css?.color, colors.foreground);
      assert.equal(row.sessions.color, colors.foreground);
      assert.equal(row.verdict.color, colors.foreground);
    }
  }
  const min = Math.min(...data.textChecks.map((entry) => entry.contrast));
  assert.ok(min >= 4.5, `${suffix}: composited minimum small-text contrast ${min.toFixed(2)}`);
  if (EVIDENCE_DIR) {
    const locator = mobile ? page.getByTestId("host-resource-drawer") : page.getByTestId("host-resources-popover");
    await locator.screenshot({ path: join(EVIDENCE_DIR, `r188-${suffix}-expanded.png`) });
  }

  const prefix = mobile ? "host-resource" : "host-resources";
  for (const key of ["refresh", "pause-toggle", "settings-toggle"]) {
    const button = data.buttons[key];
    assert.ok(button, `${suffix} ${key} exists`);
    assert.equal(button.buttonStyle.borderTopWidth, "0px", `${suffix} ${key} has no circular outer border`);
    assert.equal(button.buttonStyle.backgroundColor, TRANSPARENT, `${suffix} ${key} rests without fill`);
    assert.equal(button.innerStyle.borderTopWidth, "0px", `${suffix} ${key} wrapper has no border`);
    assert.equal(button.innerStyle.backgroundColor, TRANSPARENT, `${suffix} ${key} wrapper rests without fill`);
    assert.equal(button.innerStyle.borderRadius, "0px", `${suffix} ${key} wrapper has no circular chip radius`);
    assert.equal(button.icons[0].color, colors.themeMuted, `${suffix} ${key} icon uses the host muted chrome color at rest`);
    const testId = `${prefix}-${key}`;
    await page.getByTestId(testId).hover();
    await page.waitForFunction(({ id, expected }) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      return Boolean(el) && getComputedStyle(el).backgroundColor === expected;
    }, { id: testId, expected: colors.surface2 });
    const hovered = await fx((id) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      const cs = getComputedStyle(el);
      return { background: cs.backgroundColor, borderWidth: cs.borderTopWidth };
    }, testId);
    assert.equal(hovered.background, colors.surface2, `${suffix} ${key} has a soft hover fill`);
    assert.equal(hovered.borderWidth, "0px", `${suffix} ${key} stays borderless on hover`);
    await page.getByTestId("host-capacity-title").hover();
    await page.waitForFunction((id) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      return Boolean(el) && getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)";
    }, testId);
    if (mobile) assert.ok(button.width >= 44 && button.height >= 44, `${suffix} ${key} touch target >=44px`);
    else assert.ok(button.width >= 32 && button.height >= 32, `${suffix} ${key} desktop hit area >=32px`);
  }
  assert.deepEqual(pageErrors, [], `${suffix} page errors`);
  assert.deepEqual(consoleErrors, [], `${suffix} console errors`);
  await fx(() => window.fixture.r144Unmount());
  return data;
}

/* --------------------------------------------------------------------------------------------- */
/* Tests                                                                                         */
/* --------------------------------------------------------------------------------------------- */

r188Test("R188 real Edge desktop light: quiet all-normal and mixed conclusions in one aligned list, screenshots", async () => {
  await assertScenario(false, "light", "normal", NORMAL_SPECS, true);
  await assertScenario(false, "light", "mixed", MIXED_SPECS, true);
});
r188Test("R188 real Edge desktop dark: quiet all-normal and mixed conclusions in one aligned list, screenshots", async () => {
  await assertScenario(false, "dark", "normal", NORMAL_SPECS, true);
  await assertScenario(false, "dark", "mixed", MIXED_SPECS, true);
});
r188Test("R188 real Edge mobile 390×844 light: quiet all-normal and mixed conclusions, 3-line tap supplement, screenshots", async () => {
  await assertScenario(true, "light", "normal", NORMAL_SPECS, true);
  await assertScenario(true, "light", "mixed", MIXED_SPECS, true);
});
r188Test("R188 real Edge mobile 390×844 dark: quiet all-normal and mixed conclusions, 3-line tap supplement, screenshots", async () => {
  await assertScenario(true, "dark", "normal", NORMAL_SPECS, true);
  await assertScenario(true, "dark", "mixed", MIXED_SPECS, true);
});

r188Test("R188 real Edge stress: 7 hosts with long names, 128 sessions, 100% CPU and 128.5GB usable never wrap, overflow or misalign (desktop + 390, light + dark)", async () => {
  for (const mobile of [false, true]) {
    for (const themeName of ["light", "dark"]) {
      await assertScenario(mobile, themeName, "stress", STRESS_SPECS, false);
    }
  }
  // Explicit spot checks on the extreme row values in the real DOM.
  const data = await assertScenario(true, "dark", "stress", STRESS_SPECS, false);
  const first = data.rows[0];
  assert.equal(first.cpu.value, "0");
  assert.equal(first.mem.value, formatGB(134656 / 1024 - 3));
  assert.equal(first.sessions.text, "128");
  expectApprox(first.cpu.fill.width, 0, 0.75, "used 100% CPU leaves 0% remaining: the battery is empty");
});

r188Test("R188 real Edge burst and worker scale: short-window burst shows coloured ↓ with remaining-drop explanation; worker CPU remaining battery uses 80%; tap expands at most one supplemental row", async () => {
  const burstSpecs = [
    { serverId: "srv-burst", label: "突发-仅小任务", cores: 16, avg: 0.10, short: 0.50, totalMB: 32768, availMB: 24576, runningCount: 1, expect: "small_only" },
    { serverId: "srv-worker", label: "后台算力机", role: "worker", cores: 16, avg: 0.40, short: 0.40, totalMB: 32768, availMB: 24576, runningCount: 2, expect: "ok" },
    { serverId: "srv-sustained", label: "持续负载机", cores: 16, avg: 0.50, short: 0.50, totalMB: 32768, availMB: 24576, runningCount: 0, expect: "small_only" },
    // R188 r2 R-05 review counterexamples: projectedCpu60s is already .6625 >= 55% alert, so the
    // slightly higher 61% short sample is NOT a burst. Only when the sustained projection remains
    // below alert (.3725 < 55%) does a short spike (.65 -> peak .7125) get the ↑ marker.
    { serverId: "srv-alert60", label: "持续60%-警戒", cores: 16, avg: 0.60, short: 0.61, totalMB: 32768, availMB: 24576, runningCount: 0, expect: "wait" },
    { serverId: "srv-spike31", label: "短时冲高31→65", cores: 16, avg: 0.31, short: 0.65, totalMB: 32768, availMB: 24576, runningCount: 0, expect: "wait" },
  ];
  await mount(burstSpecs, { mobile: true, themeName: "light" });
  await openExpanded(true);
  const data = await readPanel(true);
  const burst = data.rows[0];
  assert.equal(burst.cpu.arrow?.text, "↓", "R190 burst-limited CPU shows the downward remaining arrow");
  assert.equal(burst.cpu.arrow?.color, RGB.light.warning, "↓ shares the triggered CPU colour");
  assert.equal(burst.cpu.value, "90", "remaining percent from the real 60s average (used 10%)");
  assert.equal(burst.cpu.color, RGB.light.warning);
  assert.equal(burst.mem.color, RGB.light.foreground, "memory stays neutral");
  assert.equal(data.rows[1].cpu.arrow ?? null, null, "green worker row has no burst arrow");
  // Worker admit line is 80% from scheduler-policy: remaining = 1 - 40 / 80 = 0.5, not 1 - 40/70.
  expectApprox(data.rows[1].cpu.fill.width / data.rows[1].cpu.bar.width, 1 - 0.40 / 0.80, 0.03, "worker CPU remaining battery uses the 80% admit line");
  assert.equal(data.rows[2].cpu.arrow ?? null, null, "sustained load is not marked as burst");
  const alert60 = data.rows[3];
  assert.equal(alert60.cpu.value, "40");
  assert.equal(alert60.cpu.color, RGB.light.warning);
  assert.equal(alert60.verdict.text, "稍后再派");
  assert.equal(alert60.cpu.arrow ?? null, null, "avg=.60/short=.61 is sustained alert load, never ↓");
  const spike31 = data.rows[4];
  assert.equal(spike31.cpu.value, "69");
  assert.equal(spike31.cpu.arrow?.text, "↓", "avg=.31/short=.65 is a genuine short spike into alert: 69% remaining ↓");
  assert.equal(spike31.cpu.arrow?.color, RGB.light.warning);
  assert.equal(spike31.verdict.text, "稍后再派");
  if (EVIDENCE_DIR) {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    await page.getByTestId("host-resource-drawer").screenshot({ path: join(EVIDENCE_DIR, "r188-mobile-390-light-burst-expanded.png") });
  }
  // Tap burst row: one 12px muted supplemental line with the structured burst sentence.
  await page.getByTestId("host-capacity-row-srv-burst").click();
  const supp = page.getByTestId("host-capacity-supplement-srv-burst");
  await supp.waitFor({ state: "visible" });
  assert.match(await supp.textContent(), /CPU 剩余骤降，当前剩 50%/);
  const suppStyle = await supp.evaluate((el) => ({ fontSize: getComputedStyle(el).fontSize, color: getComputedStyle(el).color }));
  assert.equal(suppStyle.fontSize, "12px");
  assert.equal(suppStyle.color, RGB.light.themeMuted);
  // Tap sustained row: burst supplement closes, only one supplemental row exists.
  await page.getByTestId("host-capacity-row-srv-sustained").click();
  await page.getByTestId("host-capacity-supplement-srv-sustained").waitFor({ state: "visible" });
  assert.equal(await page.getByTestId("host-capacity-supplement-srv-burst").count(), 0, "at most one row expanded");
  assert.match(await page.getByTestId("host-capacity-supplement-srv-sustained").textContent(), /CPU 剩余持续偏低/);
  assert.equal(await page.locator('[data-testid^="host-capacity-supplement-"]').count(), 1);
  // Explicit review examples in the real DOM: 60% sustained is explained as sustained; 31% average
  // with a 65% short spike is explained as a sudden rise and carries the arrow.
  await page.getByTestId("host-capacity-row-srv-alert60").click();
  await page.getByTestId("host-capacity-supplement-srv-alert60").waitFor({ state: "visible" });
  const alert60Supp = await page.getByTestId("host-capacity-supplement-srv-alert60").textContent();
  assert.match(alert60Supp, /CPU 剩余持续偏低/);
  assert.equal(/剩余骤降|突然升高|↑/.test(alert60Supp), false);
  assert.equal(await page.getByTestId("host-capacity-supplement-srv-sustained").count(), 0, "only one supplemental row");
  await page.getByTestId("host-capacity-row-srv-spike31").click();
  await page.getByTestId("host-capacity-supplement-srv-spike31").waitFor({ state: "visible" });
  assert.match(await page.getByTestId("host-capacity-supplement-srv-spike31").textContent(), /CPU 剩余骤降，当前剩 35%/);
  assert.equal(await page.getByTestId("host-capacity-supplement-srv-alert60").count(), 0);
  if (EVIDENCE_DIR) await page.screenshot({ path: join(EVIDENCE_DIR, "r188-mobile-390-light-burst-supplement.png"), fullPage: false });
  // Tap the currently open spike row again: collapses.
  await page.getByTestId("host-capacity-row-srv-spike31").click();
  assert.equal(await page.locator('[data-testid^="host-capacity-supplement-"]').count(), 0);
  await fx(() => window.fixture.r144Unmount());
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

r188Test("R188 r2 real Edge muted rows and borderless title actions: controller/offline use one contrast-safe gray without opacity; refresh/pause/settings are quiet icons with soft hover feedback", async () => {
  // R3 R2-01: mobile light first so a token regression surfaces the exact surface2 ratio.
  for (const [mobile, themeName] of [[true, "light"], [true, "dark"], [false, "light"], [false, "dark"]]) {
    const data = await assertMutedScenario(mobile, themeName);
    assert.equal(data.rows.length, 3);
    assert.equal(data.rows.some((row) => row.verdict.text === "主控机"), true);
    assert.equal(data.rows.some((row) => row.verdict.text === "离线"), true);
  }
});

r188Test("R188 real Edge reservations and header actions: gray segments follow the real ledger; refresh/pause/settings work, pause icon turns accent", async () => {
  const spec = { serverId: "srv-res", label: "公司-pc", cores: 16, avg: 0.20, short: 0.20, totalMB: 32768, availMB: 24576, runningCount: 1, expect: "ok" };
  // Build a real active heavy reservation in the same virtual ledger evaluateHost uses.
  const reservation = { id: "claim-1", serverId: "srv-res", taskWeight: "heavy", claimedAt: T0, expiresAt: T0 + HOST_RESERVATION_TTL_MS, knownSessionIds: [] };
  const record = buildRecord(spec, [reservation]);
  assert.equal(record.capacity.verdict.code, "ok", "0.20 + reserved/pending projected CPU stays green");
  assert.equal(record.capacity.metrics.reservedCores, 1);
  assert.equal(record.capacity.metrics.reservedMemMB, 1024);
  assert.ok(record.capacity.metrics.reservedCpuSegment > 0 && record.capacity.metrics.reservedMemSegment > 0, "R190 gray reservation segments are positive");
  assert.ok(record.capacity.metrics.reservedCpuBarFraction > 0 && record.capacity.metrics.reservedMemBarFraction > 0, "legacy used-scale reservation fields stay populated");
  const fixture = { records: [record], hosts: [{ serverId: spec.serverId, label: spec.label, status: "online" }], snapshots: { [spec.serverId]: record.snapshot }, views: { [spec.serverId]: { version: 1, role: "controller", generatedAt: new Date(T0).toISOString(), doorbellPaused: false, summaryLine: "当前无任务被主机资源卡住 · 1 个会话在跑", hosts: [record.viewHost], doorbells: [] } } };
  await page.setViewportSize({ width: 1200, height: 900 });
  await fx(async (input) => { await window.fixture.mountHostResources(input); }, { mobile: false, compact: false, themeName: "light", hosts: fixture.hosts, snapshots: fixture.snapshots, views: fixture.views, showTopSlot: true, sidebarWidth: 320 });
  await page.getByTestId("host-resources-summary").waitFor({ state: "visible" });
  await openExpanded(false);
  const data = await readPanel(false);
  const row = data.rows[0];
  assert.ok(row.cpu.reserved, "CPU gray reservation segment rendered"); assert.ok(row.mem.reserved, "memory gray reservation segment rendered");
  assert.equal(row.cpu.reserved.color, RGB.light.reservation);
  assert.equal(row.mem.reserved.color, RGB.light.reservation);
  expectApprox(row.cpu.reserved.left, row.cpu.fill.right, 0.75, "gray CPU segment starts immediately after the fill");
  expectApprox(row.mem.reserved.left, row.mem.fill.right, 0.75, "gray memory segment starts immediately after the fill");
  expectApprox(row.cpu.fill.width / row.cpu.bar.width, record.capacity.metrics.netCpuRemaining, 0.03, "CPU solid fill is the net remaining battery");
  expectApprox(row.cpu.reserved.width / row.cpu.bar.width, record.capacity.metrics.reservedCpuSegment, 0.04, "CPU gray segment is the reserved share of remaining");
  expectApprox(row.mem.fill.width / row.mem.bar.width, record.capacity.metrics.netMemRemaining, 0.03, "memory solid fill is the net remaining battery");
  expectApprox(row.mem.reserved.width / row.mem.bar.width, record.capacity.metrics.reservedMemSegment, 0.04, "memory gray segment is the reserved share of remaining");
  expectApprox((row.cpu.fill.width + row.cpu.reserved.width) / row.cpu.bar.width, record.capacity.metrics.cpuRemainingFraction, 0.05, "CPU solid+gray equals physical remaining");
  expectApprox((row.mem.fill.width + row.mem.reserved.width) / row.mem.bar.width, record.capacity.metrics.memRemainingFraction, 0.05, "memory solid+gray equals physical remaining");
  assert.ok(row.cpu.fill.right + row.cpu.reserved.width <= row.cpu.bar.right + 0.75);
  assert.ok(row.mem.fill.right + row.mem.reserved.width <= row.mem.bar.right + 0.75);
  assert.equal(data.reservedNodes, 2, "exactly one gray segment on each gauge");
  assert.equal(/已预留|预留\s*\d/.test(data.panelText), false, "reservation is expressed only by gray segments, no sentence");
  assert.ok(row.aria.includes("已预留 1 核 / 1 GB"));

  // Refresh action invokes a new live snapshot.
  const beforeRefresh = await fx(() => window.fixture.r144.invocations.filter((entry) => entry.name === 'cross-host-orchestrator.get-host-resources').length);
  await page.getByTestId("host-resources-refresh").click();
  await page.waitForFunction((before) => window.fixture.r144.invocations.filter((entry) => entry.name === 'cross-host-orchestrator.get-host-resources').length > before, beforeRefresh);
  // Pause icon action toggles paused; icon becomes Play/accent and label flips to 恢复唤醒.
  await page.getByTestId("host-resources-pause-toggle").click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-pause-toggle"]')?.getAttribute("aria-label") === "恢复唤醒");
  const pausedButton = await fx(() => { const b = document.querySelector('[data-testid="host-resources-pause-toggle"]'); const icon = b.querySelector('[data-icon]'); return { icon: icon.getAttribute('data-icon'), color: getComputedStyle(icon).color, label: b.getAttribute('aria-label'), calls: window.fixture.r144.controlCalls.map((c) => c.input) }; });
  assert.equal(pausedButton.icon, "Play");
  assert.equal(pausedButton.label, "恢复唤醒");
  assert.ok(pausedButton.calls.some((input) => input.action === "set_paused" && input.paused === true));
  assert.ok(record.capacity.verdict.code === "ok");
  // Settings: interval choice persists in runtime; style switch changes the mounted collapsed footer.
  await page.getByTestId("host-resources-settings-toggle").click();
  await page.getByTestId("host-resources-interval-15").click();
  assert.equal(await page.getByTestId("host-resources-interval-15").getAttribute("aria-selected"), "true");
  await page.getByTestId("host-resources-style-rings").click();
  await page.getByTestId("host-resources-pc-rings-srv-res").waitFor({ state: "visible" });
  // Restore default style for other tests.
  await page.getByTestId("host-resources-style-bars").click();
  await fx(() => window.fixture.r144Unmount());
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});
