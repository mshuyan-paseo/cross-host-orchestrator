/** R190 — real Edge (CA_BROWSER_CHANNEL=msedge) remaining-battery pixel/colour/shape/accessibility evidence. */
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
import { capacityMetricColor, capacityBarColor, capacityReservationColor } from "../../client/capacity-view-model.ts";
import { orchestratorViewSchema } from "../../shared/scheduler.ts";

const deferredCases = [];
const deferred = process.env.CHO_R190_VERIFY_HOST === "1";
function r190Test(name, fn) {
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
async function closeR190Browser() {
  const kill = () => browser.process()?.kill("SIGKILL");
  try { await Promise.race([browser.close(), new Promise((_, reject) => setTimeout(() => reject(new Error("browser close timeout")), 5000))]); } catch { try { kill(); } catch { /* gone */ } }
  server.closeAllConnections?.();
  try { await Promise.race([new Promise((ok) => server.close(ok)), new Promise((_, reject) => setTimeout(() => reject(new Error("server close timeout")), 5000))]); } catch { /* best effort */ }
}
if (!deferred) after(closeR190Browser);
export { closeR190Browser };
export const R190_EDGE_CASES = deferredCases;
const fx = (fn, arg) => page.evaluate(fn, arg);

/* --------------------------------------------------------------------------------------------- */
/* Real-judge fixture generation (same real engine + single builder as production)               */
/* --------------------------------------------------------------------------------------------- */

const T0 = 1_815_000_000_000;
const EVIDENCE_DIR = process.env.R190_UI_EVIDENCE_DIR?.trim() || null;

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
  const iso = (ms) => new Date(ms).toISOString();
  const sessions = Array.from({ length: Math.max(0, runningCount) }, (_, index) => ({
    id: `steady-${spec.serverId}-${index}`, status: "running", weight: "light", createdAt: iso(T0 - 60_000), updatedAt: iso(T0 - 60_000),
  }));
  const host = {
    serverId: spec.serverId, label: spec.label, online: !offline, reachable: !offline, status: offline ? "offline" : "ok",
    runningCount, running: [], sessions, dshRunningCount: spec.dshRunningCount ?? 0,
    requireAuthoritativeTelemetry: true, telemetry: signal,
  };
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
const BURST_SPECS = [
  { serverId: "srv-spike31", label: "突发69剩35", cores: 16, avg: 0.31, short: 0.65, totalMB: 32768, availMB: 24576, runningCount: 0, expect: "wait" },
  { serverId: "srv-burst", label: "突发90剩50", cores: 16, avg: 0.10, short: 0.50, totalMB: 32768, availMB: 24576, runningCount: 1, expect: "small_only" },
  { serverId: "srv-alert60", label: "剩余持续偏低", cores: 16, avg: 0.60, short: 0.61, totalMB: 32768, availMB: 24576, runningCount: 0, expect: "wait" },
  { serverId: "srv-sustained", label: "持续剩余50", cores: 16, avg: 0.50, short: 0.50, totalMB: 32768, availMB: 24576, runningCount: 0, expect: "small_only" },
];
const RING_SPECS = [
  { serverId: "srv-r75", label: "剩余75", cores: 16, avg: 0.25, short: 0.25, totalMB: 32768, availMB: 24576, memPercent: 25, runningCount: 0, expect: "ok" },
  { serverId: "srv-r10", label: "剩余10", cores: 8, avg: 0.90, short: 0.90, totalMB: 32768, availMB: 3277, memPercent: 90, runningCount: 0, expect: "red" },
  { serverId: "srv-r100", label: "剩余100", cores: 16, avg: 0, short: 0, totalMB: 32768, availMB: 32768, memPercent: 0, runningCount: 0, expect: "ok" },
  { serverId: "srv-r0", label: "剩余0", cores: 8, avg: 1.0, short: 1.0, totalMB: 32768, availMB: 22528, memPercent: 100, runningCount: 0, expect: "red" },
];
const EXTREME_REMAINING_SPECS = [
  { serverId: "srv-x-ben", label: "公司-笔记本", cores: 16, avg: 0, short: 0, spanMs: 30_000, totalMB: 32768, availMB: 32768, memPercent: 0, runningCount: 0, expect: "ok" },
  { serverId: "srv-x-gong", label: "公司-pc", cores: 16, avg: 0, short: 0, spanMs: 30_000, totalMB: 65536, availMB: 65536, memPercent: 0, runningCount: 0, expect: "ok" },
  { serverId: "srv-x-jia", label: "家里-pc", cores: 16, avg: 0, short: 0, spanMs: 30_000, totalMB: 32768, availMB: 32768, memPercent: 0, runningCount: 0, expect: "ok" },
  { serverId: "srv-x-cage", label: "公司-pc-cage", cores: 16, avg: 0, short: 0, spanMs: 30_000, totalMB: 65536, availMB: 65536, memPercent: 0, runningCount: 0, expect: "ok" },
];
const PARTIAL_SPEC = { serverId: "srv-partial", label: "半窗机", cores: 16, avg: 0.25, short: 0.25, spanMs: 30_000, totalMB: 32768, availMB: 24576, memPercent: 38, runningCount: 0, expect: "ok" };

function fixtureFromRecords(records) {
  const hosts = records.map((record) => ({ serverId: record.spec.serverId, label: record.spec.label, status: record.spec.offline ? "offline" : "online" }));
  const snapshots = Object.fromEntries(records.map((record) => [record.spec.serverId, record.snapshot]));
  const views = {
    [records[0].spec.serverId]: {
      version: 1, role: "controller", generatedAt: new Date(T0).toISOString(), doorbellPaused: false,
      summaryLine: "当前无任务被主机资源卡住 · 暂无运行中会话", hosts: records.map((record) => record.viewHost), doorbells: [],
    },
  };
  const parsed = orchestratorViewSchema.safeParse(views[records[0].spec.serverId]);
  if (!parsed.success) throw new Error(`R190 fixture view violates the real RPC schema: ${JSON.stringify(parsed.error.issues.slice(0, 4))}`);
  return { records, hosts, snapshots, views };
}

function fixtureFor(specs) {
  const records = specs.map((spec) => buildRecord(spec));
  for (let i = 0; i < records.length; i += 1) assert.equal(records[i].capacity.verdict.code, specs[i].expect, `${specs[i].label} real judge conclusion`);
  return fixtureFromRecords(records);
}

const RGB = {
  light: { success: "rgb(32, 116, 74)", warning: "rgb(180, 83, 9)", danger: "rgb(176, 65, 56)", neutralBar: "rgb(161, 161, 170)", reservation: "rgb(212, 212, 216)", foreground: "rgb(26, 26, 30)", muted: "rgb(106, 106, 115)", themeMuted: "rgb(113, 113, 122)", surface: "rgb(255, 255, 255)", surface1: "rgb(250, 250, 250)", surface2: "rgb(244, 244, 245)" },
  dark: { success: "rgb(74, 222, 128)", warning: "rgb(245, 158, 11)", danger: "rgb(255, 123, 114)", neutralBar: "rgb(113, 113, 122)", reservation: "rgb(82, 82, 91)", foreground: "rgb(244, 244, 245)", muted: "rgb(161, 161, 170)", themeMuted: "rgb(161, 161, 170)", surface: "rgb(11, 11, 14)", surface1: "rgb(19, 19, 24)", surface2: "rgb(27, 27, 34)" },
};
const HEX_TO_RGB = {
  "#20744A": RGB.light.success, "#b45309": RGB.light.warning, "#b04138": RGB.light.danger,
  "#4ade80": RGB.dark.success, "#f59e0b": RGB.dark.warning, "#ff7b72": RGB.dark.danger,
  "#1a1a1e": "rgb(26, 26, 30)", "#f4f4f5": "rgb(244, 244, 245)", "#6a6a73": "rgb(106, 106, 115)", "#a1a1aa": "rgb(161, 161, 170)",
  "#71717a": "rgb(113, 113, 122)", "#d4d4d8": "rgb(212, 212, 216)", "#52525b": "rgb(82, 82, 91)",
};
const cssColor = (hex) => HEX_TO_RGB[hex] ?? hex;

async function mount(specsOrFixture, { mobile, themeName }) {
  const fixture = Array.isArray(specsOrFixture) ? fixtureFor(specsOrFixture) : specsOrFixture;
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
  await page.waitForFunction(() => {
    const key = Symbol.for("paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1");
    const view = globalThis[key]?.getState?.()?.orchestratorView;
    return Boolean(view && view.hosts && view.hosts.some((host) => host.capacity && host.capacity.source === "scheduler"));
  }, null, { timeout: 8000 });
  await page.waitForTimeout(100);
  return fixture;
}

async function openExpanded(mobile) {
  await page.getByTestId(mobile ? "host-resource-summary" : "host-resources-summary").click();
  await page.getByTestId("host-capacity-panel").waitFor({ state: "visible" });
  await page.waitForTimeout(60);
}

async function closeExpanded(mobile) {
  await page.getByTestId(mobile ? "host-resource-backdrop" : "r144-popover-backdrop").click({ position: { x: 4, y: 4 } });
  await page.waitForFunction(() => !document.querySelector('[data-testid="host-capacity-panel"]'));
}

async function unmount() {
  await fx(() => window.fixture.r144Unmount());
}

async function readCollapsed(mobile) {
  return await fx((mobileFlag) => {
    const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const barScope = mobileFlag ? "host-resource" : "host-resources";
    const meterPrefix = mobileFlag ? "host-resource" : "host-resources-pc";
    const bar = document.querySelector(`[data-testid="${barScope}-bar"]`);
    const summary = document.querySelector(`[data-testid="${barScope}-summary"]`);
    const chipPrefix = mobileFlag ? "host-resource-chip-" : "host-resources-pc-chip-";
    const chips = [...bar.querySelectorAll(`[data-testid^="${chipPrefix}"]`)].filter((chip) => {
      const tid = chip.getAttribute("data-testid");
      return mobileFlag ? /^host-resource-chip-(?!dot-|name-)/.test(tid) : true;
    });
    const readRing = (kind, ringSid) => {
      const get = (suffix) => document.querySelector(`[data-testid="host-resource-ring-${kind}-${suffix}-${ringSid}"]`);
      const full = get("full");
      const rightArc = get("right-arc");
      const leftArc = get("left-arc");
      const rightRot = get("right-rot");
      const leftRot = get("left-rot");
      return {
        full: full ? { borderColor: getComputedStyle(full).borderTopColor } : null,
        rightClip: Boolean(get("right-clip")),
        rightRotInline: rightRot?.style.transform ?? null,
        rightRotComputed: rightRot ? getComputedStyle(rightRot).transform : null,
        rightArcColor: rightArc ? getComputedStyle(rightArc).borderTopColor : null,
        leftClip: Boolean(get("left-clip")),
        leftRotInline: leftRot?.style.transform ?? null,
        leftRotComputed: leftRot ? getComputedStyle(leftRot).transform : null,
        leftArcColor: leftArc ? getComputedStyle(leftArc).borderTopColor : null,
      };
    };
    return {
      viewport,
      bar: { ...rect(bar), overflow: bar.scrollWidth - bar.clientWidth, text: (bar.textContent ?? "").replace(/\s+/g, " ").trim() },
      summary: { title: summary.getAttribute("title"), aria: summary.getAttribute("aria-label"), ...rect(summary), overflow: summary.scrollWidth - summary.clientWidth },
      chips: chips.map((chip) => {
        const id = chip.getAttribute("data-testid").slice(chipPrefix.length);
        const cpuValue = chip.querySelector(`[data-testid="${meterPrefix}-value-cpu-${id}"]`);
        const memValue = chip.querySelector(`[data-testid="${meterPrefix}-value-mem-${id}"]`);
        const readColumn = (kind) => {
          const track = chip.querySelector(`[data-testid="${meterPrefix}-meter-${kind}-track-${id}"]`);
          const fill = chip.querySelector(`[data-testid="${meterPrefix}-meter-${kind}-fill-${id}"]`);
          return {
            track: rect(track),
            trackColor: track ? getComputedStyle(track).backgroundColor : null,
            fill: rect(fill),
            fillColor: fill ? getComputedStyle(fill).backgroundColor : null,
          };
        };
        const ringSid = mobileFlag ? id : `pc-${id}`;
        return {
          id,
          rect: rect(chip),
          overflow: chip.scrollWidth - chip.clientWidth,
          text: (chip.textContent ?? "").replace(/\s+/g, " ").trim(),
          cpuText: cpuValue?.textContent ?? "",
          cpuColor: cpuValue ? getComputedStyle(cpuValue).color : null,
          memText: memValue?.textContent ?? "",
          memColor: memValue ? getComputedStyle(memValue).color : null,
          cpu: readColumn("cpu"),
          mem: readColumn("mem"),
          rings: (mobileFlag ? document.querySelector(`[data-testid="host-resource-rings-${id}"]`) : document.querySelector(`[data-testid="host-resources-pc-rings-${id}"]`))
            ? { cpu: readRing("cpu", ringSid), mem: readRing("mem", ringSid) }
            : null,
        };
      }),
    };
  }, mobile);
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
    const textInfo = (el) => {
      if (!el) return null;
      const cs = style(el);
      return {
        text: el.textContent ?? "", ...rect(el),
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
        css: { whiteSpace: cs.whiteSpace, overflow: cs.overflow, textOverflow: cs.textOverflow, fontSize: cs.fontSize, lineHeight: cs.lineHeight, color: cs.color, fontWeight: cs.fontWeight, textAlign: cs.textAlign },
      };
    };
    const rows = [...panel.querySelectorAll('[data-testid^="host-capacity-row-"]')].map((row) => {
      const id = row.getAttribute('data-testid').slice('host-capacity-row-'.length);
      const dot = q(`host-capacity-dot-${id}`);
      const verdict = q(`host-capacity-verdict-${id}`);
      const name = q(`host-capacity-name-${id}`);
      const cpuValue = q(`host-capacity-cpu-value-${id}`);
      const memValue = q(`host-capacity-mem-value-${id}`);
      const cpuUnit = q(`host-capacity-cpu-unit-${id}`);
      const memUnit = q(`host-capacity-mem-unit-${id}`);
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
      return {
        id,
        row: rect(row),
        opacity: style(row)?.opacity,
        rowOverflow: row.scrollWidth - row.clientWidth,
        title: row.getAttribute('title'),
        aria: row.getAttribute('aria-label'),
        name: { text: name?.textContent ?? '', ...rect(name), overflow: name ? name.scrollWidth - name.clientWidth : null, css: name ? { overflow: style(name).overflow, textOverflow: style(name).textOverflow, whiteSpace: style(name).whiteSpace, color: style(name).color } : null },
        verdict: { text: verdict?.textContent ?? '', color: style(verdict)?.color, ...rect(verdict) },
        dot: { background: dotStyle?.backgroundColor, borderColor: dotStyle?.borderTopColor, borderRadius: dotStyle?.borderRadius, ...rect(dot) },
        cpu: { value: cpuValue?.textContent ?? '', unit: cpuUnit?.textContent ?? '', color: style(cpuValue)?.color, rect: rect(cpuValue), bar: rect(cpuBar), fill: rect(cpuFill), fillColor: style(cpuFill)?.backgroundColor, reserved: cpuReserved ? { ...rect(cpuReserved), color: style(cpuReserved).backgroundColor } : null, arrow: arrow ? { text: arrow.textContent, color: style(arrow).color } : null, star: star ? star.textContent : null },
        mem: { value: memValue?.textContent ?? '', unit: memUnit?.textContent ?? '', color: style(memValue)?.color, rect: rect(memValue), bar: rect(memBar), fill: rect(memFill), fillColor: style(memFill)?.backgroundColor, reserved: memReserved ? { ...rect(memReserved), color: style(memReserved).backgroundColor } : null },
        sessions: { text: sessions?.textContent ?? '', color: style(sessions)?.color, rect: rect(sessions) },
      };
    });
    const columns = {
      cpu: textInfo(q('host-capacity-col-cpu')),
      mem: textInfo(q('host-capacity-col-mem')),
      sessions: textInfo(q('host-capacity-col-sessions')),
      count: panel.querySelectorAll('[data-testid="host-capacity-col-cpu"]').length,
      bar: rect(q('host-capacity-columns')),
    };
    const textChecks = [];
    for (const el of panel.querySelectorAll('*')) {
      const own = [...el.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent.trim()).join('');
      if (!own) continue;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || cs.visibility === 'hidden' || cs.display === 'none') continue;
      const fg = parseRgb(cs.color);
      if (!fg || !surface) continue;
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
      textChecks.push({ rowId, text: own.slice(0, 40), fontSize: cs.fontSize, color: cs.color, effectiveOpacity: Number(effectiveOpacity.toFixed(4)), contrast: contrast(effective, surface) });
    }
    const buttons = {};
    for (const key of ['refresh', 'pause-toggle', 'settings-toggle']) {
      const prefix = mobileFlag ? 'host-resource' : 'host-resources';
      const button = panel.querySelector(`[data-testid="${prefix}-${key}"]`);
      if (!button) continue;
      const bs = style(button);
      const clickable = button.firstElementChild;
      const is = style(clickable);
      buttons[key] = {
        label: button.getAttribute('aria-label'), ...rect(button),
        buttonBorder: bs?.borderTopWidth, buttonBackground: bs?.backgroundColor,
        innerBorder: is?.borderTopWidth, innerRadius: is?.borderRadius, innerBackground: is?.backgroundColor,
      };
    }
    return {
      panelText: panel.innerText,
      panelHtml: panel.innerHTML,
      panel: rect(panel),
      overflowX: panel.scrollWidth - panel.clientWidth,
      columns,
      rows,
      buttons,
      textChecks,
      reservedNodes: panel.querySelectorAll('[data-testid^="host-capacity-"][data-testid*="-reserved-"]').length,
      arrowNodes: panel.querySelectorAll('[data-testid^="host-capacity-cpu-arrow-"]').length,
      panels: document.querySelectorAll('[data-testid="host-capacity-panel"]').length,
    };
  }, mobile);
}

function expectApprox(actual, expected, epsilon, message) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= epsilon, `${message}: expected ${expected} ±${epsilon}, got ${actual}`);
}

function expectedCollapsedCpu(record) {
  const v = record.capacity.verdict;
  const m = record.capacity.metrics;
  if (v.code === "offline" || m.remainingCpuPercent === null) return "—";
  return `${m.remainingCpuPercent}${m.cpuStar ? "*" : ""}`;
}

function expectedCollapsedMem(record) {
  const v = record.capacity.verdict;
  const m = record.capacity.metrics;
  if (v.code === "offline" || m.remainingMemPercent === null) return "—";
  return String(m.remainingMemPercent);
}

async function assertCollapsedRemaining(mobile, themeName, fixture, stateName) {
  const colors = RGB[themeName];
  const isDark = themeName === "dark";
  const suffix = `${mobile ? "mobile-390" : "desktop"}-${themeName}-${stateName}`;
  const collapsed = await readCollapsed(mobile);
  assert.equal(collapsed.summary.title, collapsed.summary.aria, `${suffix}: collapsed tooltip mirrors accessible label`);
  assert.ok(collapsed.summary.aria.includes("结论："), `${suffix}: collapsed accessibility includes conclusions`);
  assert.ok(collapsed.summary.aria.includes("CPU 剩余"), `${suffix}: collapsed accessibility uses remaining wording`);
  assert.ok(collapsed.summary.aria.includes("内存剩余"), `${suffix}: collapsed memory accessibility uses remaining wording`);
  assert.equal(collapsed.summary.aria.includes("距承接上限还剩"), false, `${suffix}: old used-pressure wording is gone`);
  assert.ok(collapsed.bar.overflow <= 0, `${suffix}: collapsed bar horizontal overflow ${collapsed.bar.overflow}`);
  assert.equal(collapsed.chips.length, Math.min(4, fixture.records.length), `${suffix}: visible collapsed chips`);
  for (let i = 0; i < collapsed.chips.length; i += 1) {
    const record = fixture.records[i];
    const chip = collapsed.chips[i];
    const v = record.capacity.verdict;
    const m = record.capacity.metrics;
    const id = record.spec.serverId;
    assert.equal(chip.id, id, `${suffix}: chip order fixed`);
    assert.equal(chip.cpuText, expectedCollapsedCpu(record), `${suffix}/${id} collapsed CPU shows remaining percent`);
    assert.equal(chip.memText, expectedCollapsedMem(record), `${suffix}/${id} collapsed memory shows remaining percent`);
    const muted = v.code === "controller" || v.code === "offline";
    const neutralText = muted ? colors.muted : colors.foreground;
    const cpuTextColor = v.code === "offline" ? colors.muted : (record.capacity.verdict.cpuTriggered ? cssColor(capacityMetricColor(true, v.tone, isDark, isDark ? { foreground: "#f4f4f5", foregroundMuted: "#a1a1aa" } : { foreground: "#1a1a1e", foregroundMuted: "#6a6a73" })) : neutralText);
    const memTextColor = v.code === "offline" ? colors.muted : (v.memoryTriggered ? cssColor(capacityMetricColor(true, v.tone, isDark, isDark ? { foreground: "#f4f4f5", foregroundMuted: "#a1a1aa" } : { foreground: "#1a1a1e", foregroundMuted: "#6a6a73" })) : neutralText);
    assert.equal(chip.cpuColor, cpuTextColor, `${suffix}/${id} collapsed CPU colour`);
    assert.equal(chip.memColor, memTextColor, `${suffix}/${id} collapsed memory colour`);
    if (v.code === "offline") {
      assert.equal(chip.cpu.track, null, `${suffix}/${id} offline draws no CPU column`);
      assert.equal(chip.mem.track, null, `${suffix}/${id} offline draws no memory column`);
      continue;
    }
    const expectBar = (kind, column, remainingPercent, triggered, label) => {
      assert.ok(column.track, `${suffix}/${id} ${label} track exists`);
      const expectedHeight = column.track.height * (remainingPercent / 100);
      if (remainingPercent > 0) {
        assert.ok(column.fill, `${suffix}/${id} ${label} fill exists for remaining ${remainingPercent}%`);
        expectApprox(column.fill.height, expectedHeight, 0.9, `${suffix}/${id} ${label} column height follows remaining ${remainingPercent}%`);
        expectApprox(column.fill.bottom, column.track.bottom, 0.75, `${suffix}/${id} ${label} battery fills from the bottom`);
        const expectedFillColor = triggered ? cssColor(capacityBarColor(true, v.tone, isDark)) : colors.neutralBar;
        assert.equal(column.fillColor, expectedFillColor, `${suffix}/${id} ${label} fill colour neutral/triggered only`);
      } else {
        assert.equal(column.fill, null, `${suffix}/${id} ${label} empty battery draws no fill`);
      }
    };
    expectBar("cpu", chip.cpu, m.remainingCpuPercent, v.cpuTriggered === true, "CPU");
    expectBar("mem", chip.mem, m.remainingMemPercent, v.memoryTriggered === true, "memory");
  }
  return collapsed;
}

async function assertExpandedRemaining(mobile, themeName, fixture, stateName) {
  const colors = RGB[themeName];
  const isDark = themeName === "dark";
  const suffix = `${mobile ? "mobile-390" : "desktop"}-${themeName}-${stateName}`;
  const data = await readPanel(mobile);
  assert.ok(data, `${suffix}: expanded panel present`);
  assert.equal(data.panels, 1, `${suffix}: exactly one unified panel`);
  assert.equal(data.columns.count, 1, `${suffix}: one column header`);
  assert.equal(data.columns.cpu.text, "剩余 CPU", `${suffix}: CPU column header says remaining`);
  assert.equal(data.columns.mem.text, "剩余内存", `${suffix}: memory column header says remaining`);
  assert.equal(data.columns.sessions.text, "会话", `${suffix}: sessions header unchanged`);
  for (const key of ["cpu", "mem", "sessions"]) {
    const col = data.columns[key];
    assert.ok(col && col.width > 0 && col.height > 0, `${suffix}: ${key} header has real pixels`);
    assert.ok(col.scrollWidth <= col.clientWidth + 0.5, `${suffix}: ${key} header text not truncated (${col.scrollWidth} > ${col.clientWidth})`);
    assert.ok(col.scrollHeight <= col.clientHeight + 1.5, `${suffix}: ${key} header stays on one line (${col.scrollHeight} > ${col.clientHeight})`);
  }
  assert.ok(Math.abs(data.columns.cpu.top - data.columns.mem.top) <= 0.75, `${suffix}: CPU and memory headers share the same baseline`);
  assert.ok(Math.abs(data.columns.cpu.height - data.columns.mem.height) <= 0.75, `${suffix}: CPU and memory header heights align`);
  assert.ok(data.overflowX <= 0, `${suffix}: panel horizontal overflow ${data.overflowX}`);
  assert.equal(data.rows.length, fixture.records.length, `${suffix}: fixed row count`);
  assert.deepEqual(data.rows.map((row) => row.id), fixture.records.map((record) => record.spec.serverId), `${suffix}: fixed host order`);
  expectApprox(data.columns.cpu.left, data.rows[0].cpu.bar.left, 0.75, `${suffix}: CPU header aligns with metric cell`);
  expectApprox(data.columns.mem.left, data.rows[0].mem.bar.left, 0.75, `${suffix}: memory header aligns with metric cell`);
  assert.ok(data.columns.sessions.right <= data.rows[0].row.right + 0.75, `${suffix}: sessions header stays inside row`);
  assert.equal(/突然升高|持续偏高|距承接上限还剩|可用内存 \d/.test(data.panelText), false, `${suffix}: old used wording absent from visible rows`);
  assert.equal(data.panelText.includes("↑"), false, `${suffix}: no upward used-style arrow anywhere in the panel`);
  for (let i = 0; i < fixture.records.length; i += 1) {
    const record = fixture.records[i];
    const row = data.rows[i];
    const v = record.capacity.verdict;
    const m = record.capacity.metrics;
    const id = record.spec.serverId;
    assert.equal(row.verdict.text, v.label, `${suffix}/${id}: visible conclusion`);
    assert.ok(row.title && row.title.includes(`结论：${v.label}`), `${suffix}/${id}: hover title carries conclusion`);
    assert.ok(row.aria && row.aria.includes(`结论：${v.label}`), `${suffix}/${id}: aria carries conclusion`);
    if (v.code === "offline") {
      assert.equal(row.cpu.value, "—", `${suffix}/${id}: offline CPU dash`);
      assert.equal(row.mem.value, "—", `${suffix}/${id}: offline memory dash`);
      assert.equal(row.cpu.unit, "");
      assert.equal(row.mem.unit, "");
      assert.equal(row.cpu.fill, null, `${suffix}/${id}: offline draws no CPU battery`);
      assert.equal(row.mem.fill, null, `${suffix}/${id}: offline draws no memory battery`);
      assert.equal(row.sessions.text, "—");
      assert.equal(row.opacity, "1");
      assert.equal(row.name.css?.color, colors.muted);
      assert.equal(row.verdict.color, colors.muted);
      assert.equal(row.cpu.color, colors.muted);
      assert.equal(row.mem.color, colors.muted);
      continue;
    }
    assert.equal(row.cpu.value, String(m.remainingCpuPercent), `${suffix}/${id}: expanded CPU shows remaining percent`);
    assert.equal(row.cpu.unit, "%", `${suffix}/${id}: CPU unit`);
    assert.equal(row.mem.value, m.availableAfterReserveGB.toFixed(1), `${suffix}/${id}: expanded memory shows net available GB`);
    assert.equal(row.mem.unit, "GB", `${suffix}/${id}: memory unit`);
    if (v.code === "controller") assert.equal(row.sessions.text, "", `${suffix}/${id}: controller sessions blank`);
    else assert.equal(row.sessions.text, String(record.spec.runningCount ?? 0), `${suffix}/${id}: sessions count`);
    assert.ok(row.aria.includes(`CPU 剩余 ${m.remainingCpuPercent}%`), `${suffix}/${id}: aria speaks remaining CPU`);
    assert.ok(row.aria.includes(`内存剩余 ${m.availableAfterReserveGB.toFixed(1)} GB`), `${suffix}/${id}: aria speaks remaining memory`);
    assert.ok(row.aria.includes("剩余可派余量"), `${suffix}/${id}: aria explains remaining headroom`);
    assert.ok(row.aria.includes("60 秒平均"));
    assert.ok(row.aria.includes(`内存总量 ${(m.totalMemMB / 1024).toFixed(1)} GB`));
    if (m.cpuPartialWindow) assert.ok(row.aria.includes(`已统计 ${m.cpuSpanSeconds} 秒，不足 60 秒平均`));
    if (v.code !== "ok") assert.ok(row.aria.includes(v.reasonText), `${suffix}/${id}: aria includes structured remaining reason ${v.reasonText}`);
    const ctx = isDark ? { foreground: "#f4f4f5", foregroundMuted: "#a1a1aa" } : { foreground: "#1a1a1e", foregroundMuted: "#6a6a73" };
    const mutedRow = v.code === "controller";
    const cpuExpected = v.cpuTriggered ? cssColor(capacityMetricColor(true, v.tone, isDark, ctx)) : (mutedRow ? colors.muted : colors.foreground);
    const memExpected = v.memoryTriggered ? cssColor(capacityMetricColor(true, v.tone, isDark, ctx)) : (mutedRow ? colors.muted : colors.foreground);
    assert.equal(row.cpu.color, cpuExpected, `${suffix}/${id}: CPU number colour neutral/triggered only`);
    assert.equal(row.mem.color, memExpected, `${suffix}/${id}: memory number colour neutral/triggered only`);
    const neutralFill = colors.neutralBar;
    assert.equal(row.cpu.fillColor, v.cpuTriggered ? cssColor(capacityBarColor(true, v.tone, isDark)) : neutralFill, `${suffix}/${id}: CPU battery fill colour`);
    assert.equal(row.mem.fillColor, v.memoryTriggered ? cssColor(capacityBarColor(true, v.tone, isDark)) : neutralFill, `${suffix}/${id}: memory battery fill colour`);
    const rowHeight = row.row.height;
    if (mobile) expectApprox(rowHeight, 56, 0.75, `${suffix}/${id}: mobile row height`);
    else expectApprox(rowHeight, 48, 0.6, `${suffix}/${id}: desktop row height`);
    assert.ok(row.rowOverflow <= 1, `${suffix}/${id}: row overflow ${row.rowOverflow}`);
    expectApprox(row.cpu.bar.height, 2, 0.6, `${suffix}/${id}: CPU battery 2px`);
    expectApprox(row.mem.bar.height, 2, 0.6, `${suffix}/${id}: memory battery 2px`);
    const cpuFillPct = m.netCpuRemaining * 100;
    const cpuReservedPct = m.reservedCpuSegment * 100;
    const memFillPct = m.netMemRemaining * 100;
    const memReservedPct = m.reservedMemSegment * 100;
    expectApprox(row.cpu.fill.width / row.cpu.bar.width, m.netCpuRemaining, 0.035, `${suffix}/${id}: CPU solid fill = net remaining`);
    expectApprox(row.mem.fill.width / row.mem.bar.width, m.netMemRemaining, 0.035, `${suffix}/${id}: memory solid fill = net remaining`);
    expectApprox(row.cpu.fill.width + (row.cpu.reserved?.width ?? 0), row.cpu.bar.width * (cpuFillPct + cpuReservedPct) / 100, 1.6, `${suffix}/${id}: CPU solid+gray = physical remaining`);
    expectApprox(row.mem.fill.width + (row.mem.reserved?.width ?? 0), row.mem.bar.width * (memFillPct + memReservedPct) / 100, 1.6, `${suffix}/${id}: memory solid+gray = physical remaining`);
    if (m.reservedCpuSegment > 0) {
      assert.ok(row.cpu.reserved, `${suffix}/${id}: CPU gray reserved segment rendered`);
      expectApprox(row.cpu.reserved.width / row.cpu.bar.width, m.reservedCpuSegment, 0.045, `${suffix}/${id}: CPU gray width`);
      expectApprox(row.cpu.reserved.left, row.cpu.fill.right, 0.75, `${suffix}/${id}: CPU gray starts immediately right of solid net fill`);
      assert.equal(row.cpu.reserved.color, colors.reservation);
    } else {
      assert.equal(row.cpu.reserved, null, `${suffix}/${id}: no CPU gray without reservation`);
    }
    if (m.reservedMemSegment > 0) {
      assert.ok(row.mem.reserved, `${suffix}/${id}: memory gray reserved segment rendered`);
      expectApprox(row.mem.reserved.width / row.mem.bar.width, m.reservedMemSegment, 0.045, `${suffix}/${id}: memory gray width`);
      expectApprox(row.mem.reserved.left, row.mem.fill.right, 0.75, `${suffix}/${id}: memory gray starts immediately right of solid net fill`);
      assert.equal(row.mem.reserved.color, colors.reservation);
    } else {
      assert.equal(row.mem.reserved, null, `${suffix}/${id}: no memory gray without reservation`);
    }
    if (v.code === "controller") {
      assert.equal(row.sessions.text, "", `${suffix}/${id}: controller sessions blank`);
      assert.equal(row.name.css?.color, colors.muted);
      assert.equal(row.verdict.color, colors.muted);
    }
    if (v.cpuTriggered && v.burst) {
      assert.equal(row.cpu.arrow?.text, "↓", `${suffix}/${id}: burst-limited CPU shows downward arrow`);
      assert.equal(row.cpu.arrow?.color, cpuExpected, `${suffix}/${id}: arrow shares triggered CPU colour`);
    } else {
      assert.equal(row.cpu.arrow ?? null, null, `${suffix}/${id}: only burst-limited CPU shows an arrow`);
    }
    if (m.cpuStar) assert.equal(row.cpu.star, "*", `${suffix}/${id}: partial CPU keeps star`);
    else assert.equal(row.cpu.star ?? null, null, `${suffix}/${id}: full-window CPU has no star`);
  }
  const min = Math.min(...data.textChecks.map((entry) => entry.contrast));
  assert.ok(min >= 4.5, `${suffix}: minimum small-text contrast ${min.toFixed(2)}`);
  return data;
}

function parseRotation(ringInfo, side) {
  const inline = side === "right" ? ringInfo.rightRotInline : ringInfo.leftRotInline;
  if (typeof inline === "string") {
    const m = /rotate\((-?[\d.]+)deg\)/.exec(inline);
    if (m) return Number(m[1]);
  }
  const computed = side === "right" ? ringInfo.rightRotComputed : ringInfo.leftRotComputed;
  if (typeof computed === "string") {
    const m = /matrix\(([-\d.e]+),\s*([-\d.e]+)/.exec(computed);
    if (m) return (Math.atan2(Number(m[2]), Number(m[1])) * 180) / Math.PI;
  }
  return null;
}

/* --------------------------------------------------------------------------------------------- */
/* Tests                                                                                         */
/* --------------------------------------------------------------------------------------------- */

r190Test("R190 real Edge desktop light and dark normal+mixed: remaining integers, battery bars, 剩余 CPU/剩余内存 headers and net GB values", async () => {
  for (const themeName of ["light", "dark"]) {
    for (const [stateName, specs] of [["normal", NORMAL_SPECS], ["mixed", MIXED_SPECS]]) {
      pageErrors.length = 0;
      consoleErrors.length = 0;
      const fixture = await mount(specs, { mobile: false, themeName });
      const collapsed = await assertCollapsedRemaining(false, themeName, fixture, stateName);
      assert.equal(collapsed.chips[0].cpuText, stateName === "normal" ? "93" : String(fixture.records[0].capacity.metrics.remainingCpuPercent));
      await openExpanded(false);
      const data = await assertExpandedRemaining(false, themeName, fixture, stateName);
      assert.equal(data.rows[0].cpu.value, stateName === "normal" ? "93" : String(fixture.records[0].capacity.metrics.remainingCpuPercent));
      assert.equal(data.rows[0].mem.value, fixture.records[0].capacity.metrics.availableAfterReserveGB.toFixed(1));
      await unmount();
      assert.deepEqual(pageErrors, [], `${themeName}-${stateName} page errors`);
      assert.deepEqual(consoleErrors, [], `${themeName}-${stateName} console errors`);
    }
  }
});

r190Test("R190 real Edge mobile 390 light and dark normal+mixed: single-line remaining integers and battery bars, aligned headers and GB values", async () => {
  for (const themeName of ["light", "dark"]) {
    for (const [stateName, specs] of [["normal", NORMAL_SPECS], ["mixed", MIXED_SPECS]]) {
      pageErrors.length = 0;
      consoleErrors.length = 0;
      const fixture = await mount(specs, { mobile: true, themeName });
      const collapsed = await assertCollapsedRemaining(true, themeName, fixture, stateName);
      assert.equal(collapsed.chips[0].cpuText, stateName === "normal" ? "93" : String(fixture.records[0].capacity.metrics.remainingCpuPercent));
      assert.equal(collapsed.chips[0].memText, String(fixture.records[0].capacity.metrics.remainingMemPercent));
      await openExpanded(true);
      const data = await assertExpandedRemaining(true, themeName, fixture, stateName);
      assert.equal(data.rows[0].cpu.value, stateName === "normal" ? "93" : String(fixture.records[0].capacity.metrics.remainingCpuPercent));
      await unmount();
      assert.deepEqual(pageErrors, [], `${themeName}-${stateName} page errors`);
      assert.deepEqual(consoleErrors, [], `${themeName}-${stateName} console errors`);
    }
  }
});

r190Test("R190 real Edge burst and star: ↓ arrow on burst-limited rows, remaining-drop/remaining-low explanations, partial star wording collapsed and expanded", async () => {
  for (const [mobile, themeName] of [[true, "light"], [false, "dark"]]) {
    pageErrors.length = 0;
    consoleErrors.length = 0;
    const fixture = await mount(BURST_SPECS, { mobile, themeName });
    const suffix = `${mobile ? "mobile-390" : "desktop"}-${themeName}-burst`;
    await assertCollapsedRemaining(mobile, themeName, fixture, "burst");
    await openExpanded(mobile);
    const data = await assertExpandedRemaining(mobile, themeName, fixture, "burst");
    const byId = new Map(data.rows.map((row) => [row.id, row]));
    const spike = byId.get("srv-spike31");
    assert.equal(spike.cpu.value, "69");
    assert.equal(spike.cpu.arrow?.text, "↓", `${suffix}: avg31/short65 shows 69% ↓`);
    assert.equal(spike.cpu.arrow?.color, RGB[themeName].warning);
    assert.ok(spike.aria.includes("CPU 剩余骤降，当前剩 35%"), spike.aria);
    assert.ok(spike.title.includes("CPU 剩余骤降，当前剩 35%"));
    const smallBurst = byId.get("srv-burst");
    assert.equal(smallBurst.cpu.value, "90");
    assert.equal(smallBurst.cpu.arrow?.text, "↓");
    assert.ok(smallBurst.aria.includes("CPU 剩余骤降，当前剩 50%"));
    const alert60 = byId.get("srv-alert60");
    assert.equal(alert60.cpu.value, "40");
    assert.equal(alert60.cpu.arrow ?? null, null, `${suffix}: sustained load never shows the burst arrow`);
    assert.ok(alert60.aria.includes("CPU 剩余持续偏低"));
    assert.equal(/突然升高|↑/.test(alert60.aria), false);
    const sustained = byId.get("srv-sustained");
    assert.equal(sustained.cpu.value, "50");
    assert.equal(sustained.cpu.arrow ?? null, null);
    assert.ok(sustained.aria.includes("CPU 剩余持续偏低"));
    assert.equal(data.arrowNodes, 2, `${suffix}: exactly two downward-arrow rows`);
    assert.equal(/↑|突然升高|持续偏高/.test(data.panelText), false, `${suffix}: no upward or used-rise wording`);
    if (mobile) {
      await page.getByTestId("host-capacity-row-srv-spike31").click();
      const supp = page.getByTestId("host-capacity-supplement-srv-spike31");
      await supp.waitFor({ state: "visible" });
      assert.match(await supp.textContent(), /CPU 剩余骤降，当前剩 35%/);
      assert.equal(/↑|突然升高/.test(await supp.textContent()), false);
      await page.getByTestId("host-capacity-row-srv-alert60").click();
      await page.getByTestId("host-capacity-supplement-srv-alert60").waitFor({ state: "visible" });
      assert.match(await page.getByTestId("host-capacity-supplement-srv-alert60").textContent(), /CPU 剩余持续偏低/);
      assert.equal(await page.getByTestId("host-capacity-supplement-srv-spike31").count(), 0, "at most one supplemental row");
      assert.equal(await page.locator('[data-testid^="host-capacity-supplement-"]').count(), 1);
    }
    await unmount();
    assert.deepEqual(pageErrors, [], `${suffix} page errors`);
    assert.deepEqual(consoleErrors, [], `${suffix} console errors`);

    // Partial 30-second window: star survives on the collapsed remaining integer and on the expanded value.
    const partial = await mount([PARTIAL_SPEC], { mobile, themeName });
    const collapsed = await assertCollapsedRemaining(mobile, themeName, partial, "partial");
    assert.equal(collapsed.chips[0].cpuText, "75*", `${suffix}: partial collapsed CPU carries remaining star`);
    await openExpanded(mobile);
    const panel = await assertExpandedRemaining(mobile, themeName, partial, "partial");
    assert.equal(panel.rows[0].cpu.value, "75");
    assert.equal(panel.rows[0].cpu.star, "*");
    assert.ok(panel.rows[0].aria.includes("已统计 30 秒，不足 60 秒平均"), panel.rows[0].aria);
    assert.ok(panel.rows[0].title.includes("已统计 30 秒，不足 60 秒平均"), panel.rows[0].title);
    assert.ok(panel.rows[0].aria.includes("CPU 剩余 75%*"));
    if (mobile) {
      await page.getByTestId("host-capacity-row-srv-partial").click();
      const supp = page.getByTestId("host-capacity-supplement-srv-partial");
      await supp.waitFor({ state: "visible" });
      assert.match(await supp.textContent(), /CPU 剩余平均已统计 30 秒，不足 60 秒/);
    }
    await unmount();
    assert.deepEqual(pageErrors, [], `${suffix} partial page errors`);
    assert.deepEqual(consoleErrors, [], `${suffix} partial console errors`);
  }
});

r190Test("R190 real Edge muted and offline: controller shows remaining numbers in muted token, offline shows dashes and no bars, collapsed contrast >=4.5 and borderless icons", async () => {
  for (const [mobile, themeName] of [[true, "light"], [true, "dark"], [false, "light"], [false, "dark"]]) {
    pageErrors.length = 0;
    consoleErrors.length = 0;
    const colors = RGB[themeName];
    const suffix = `${mobile ? "mobile-390" : "desktop"}-${themeName}-muted`;
    const fixture = await mount(MUTED_SPECS, { mobile, themeName });
    const collapsed = await assertCollapsedRemaining(mobile, themeName, fixture, "muted");
    const ctrlRecord = fixture.records.find((record) => record.capacity.verdict.code === "controller");
    const ctrl = collapsed.chips.find((chip) => chip.id === ctrlRecord.spec.serverId);
    assert.equal(ctrl.cpuText, "88");
    assert.equal(ctrl.memText, "75");
    assert.equal(ctrl.cpuColor, colors.muted);
    assert.equal(ctrl.memColor, colors.muted);
    assert.ok(ctrl.cpu.fill, "controller keeps its muted remaining battery column");
    expectApprox(ctrl.cpu.fill.height, ctrl.cpu.track.height * 0.88, 0.9, `${suffix}: controller CPU column 88% remaining`);
    expectApprox(ctrl.mem.fill.height, ctrl.mem.track.height * 0.75, 0.9, `${suffix}: controller memory column 75% remaining`);
    const offlineChip = collapsed.chips.find((chip) => chip.id === "srv-home");
    assert.equal(offlineChip.cpuText, "—");
    assert.equal(offlineChip.memText, "—");
    assert.equal(offlineChip.cpu.track, null);
    assert.equal(offlineChip.mem.track, null);
    assert.equal(offlineChip.cpuColor, colors.muted);
    assert.equal(offlineChip.memColor, colors.muted);
    assert.equal(offlineChip.rings, null, "offline row paints no ring either");
    // Collapsed muted nodes: real rendered background + ancestor opacity composited contrast.
    const mutedIds = ["srv-controller", "srv-home"];
    const collapsedMuted = await fx(({ mobileFlag, ids }) => {
      const parseRgb = (value) => {
        const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?/.exec(String(value));
        return m ? { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) } : null;
      };
      const ch = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      const lum = ({ r, g, b }) => 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
      const contrast = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
      const backgroundOf = (el) => {
        const layers = [];
        for (let cur = el; cur; cur = cur.parentElement) {
          const c = parseRgb(getComputedStyle(cur).backgroundColor);
          if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; }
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
        return { id, kind, text: el.textContent ?? "", rawColor: cs.color, background: `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})`, contrast: contrast(effective, bg) };
      }));
    }, { mobileFlag: mobile, ids: mutedIds });
    assert.equal(collapsedMuted.length, 6);
    for (const entry of collapsedMuted) {
      assert.ok(entry.text.trim().length > 0, `${suffix}/${entry.id} ${entry.kind} visible`);
      assert.equal(entry.background, mobile ? colors.surface2 : colors.surface1, `${suffix}/${entry.id} ${entry.kind} measured on real collapsed surface`);
      assert.equal(entry.rawColor, colors.muted, `${suffix}/${entry.id} ${entry.kind} uses approved muted token`);
      assert.ok(entry.contrast >= 4.5, `${suffix}/${entry.id} collapsed ${entry.kind} "${entry.text}" contrast ${entry.contrast.toFixed(4)} < 4.5`);
      if (themeName === "light") assert.ok(entry.contrast >= (mobile ? 4.7 : 5.0), `${suffix}/${entry.id} ${entry.kind} light headroom ${entry.contrast.toFixed(4)}`);
    }
    await openExpanded(mobile);
    const data = await assertExpandedRemaining(mobile, themeName, fixture, "muted");
    const offlineRow = data.rows.find((row) => row.id === "srv-home");
    assert.equal(offlineRow.cpu.value, "—");
    assert.equal(offlineRow.mem.value, "—");
    assert.equal(offlineRow.cpu.fill, null);
    assert.equal(offlineRow.mem.fill, null);
    assert.equal(offlineRow.cpu.reserved, null);
    assert.equal(offlineRow.mem.reserved, null);
    const ctrlRow = data.rows.find((row) => row.id === "srv-controller");
    assert.equal(ctrlRow.cpu.value, "88");
    assert.equal(ctrlRow.mem.value, (24576 - 3072) / 1024 + ".0");
    // Title actions stay three borderless quiet icons; settings expands interval + top-bar style.
    for (const key of ["refresh", "pause-toggle", "settings-toggle"]) {
      const button = data.buttons[key];
      assert.ok(button, `${suffix} ${key} exists`);
      assert.equal(button.buttonBorder, "0px", `${suffix} ${key} borderless hit area`);
      assert.equal(button.buttonBackground, "rgba(0, 0, 0, 0)", `${suffix} ${key} transparent rest`);
      assert.equal(button.innerBorder, "0px", `${suffix} ${key} icon wrapper borderless`);
      assert.equal(button.innerRadius, "0px", `${suffix} ${key} icon wrapper not round chip`);
      assert.equal(button.innerBackground, "rgba(0, 0, 0, 0)", `${suffix} ${key} icon wrapper transparent`);
    }
    const prefix = mobile ? "host-resource" : "host-resources";
    await page.getByTestId(`${prefix}-settings-toggle`).click();
    const settingsRow = page.getByTestId(`${prefix}-settings-row`);
    await settingsRow.waitFor({ state: "visible" });
    const settingsText = await settingsRow.innerText();
    assert.ok(settingsText.includes("刷新间隔"));
    assert.ok(settingsText.includes("顶栏样式"));
    for (const seconds of [5, 10, 15, 30]) assert.equal(await page.getByTestId(`${prefix}-interval-${seconds}`).count(), 1);
    assert.equal(await page.getByTestId(`${prefix}-style-bars`).count(), 1);
    assert.equal(await page.getByTestId(`${prefix}-style-rings`).count(), 1);
    await unmount();
    assert.deepEqual(pageErrors, [], `${suffix} page errors`);
    assert.deepEqual(consoleErrors, [], `${suffix} console errors`);
  }
});

r190Test("R190 real Edge rings: concentric ring arcs strictly follow remainingCpuPercent and remainingMemPercent in both themes and form factors", async () => {
  for (const [mobile, themeName] of [[true, "light"], [true, "dark"], [false, "light"], [false, "dark"]]) {
    pageErrors.length = 0;
    consoleErrors.length = 0;
    const isDark = themeName === "dark";
    const suffix = `${mobile ? "mobile-390" : "desktop"}-${themeName}-rings`;
    const fixture = await mount(RING_SPECS, { mobile, themeName });
    await openExpanded(mobile);
    const prefix = mobile ? "host-resource" : "host-resources";
    await page.getByTestId(`${prefix}-settings-toggle`).click();
    await page.getByTestId(`${prefix}-style-rings`).click();
    const firstRecord = fixture.records[0];
    await page.waitForFunction(({ mobileFlag, id }) => {
      const selector = mobileFlag ? `[data-testid="host-resource-rings-${id}"]` : `[data-testid="host-resources-pc-rings-${id}"]`;
      return Boolean(document.querySelector(selector));
    }, { mobileFlag: mobile, id: firstRecord.spec.serverId });
    await page.waitForTimeout(60);
    const collapsed = await readCollapsed(mobile);
    for (const record of fixture.records) {
      const chip = collapsed.chips.find((entry) => entry.id === record.spec.serverId);
      assert.ok(chip && chip.rings, `${suffix}/${record.spec.serverId} ring meter rendered`);
      const v = record.capacity.verdict;
      const m = record.capacity.metrics;
      for (const kind of ["cpu", "mem"]) {
        const remaining = kind === "cpu" ? m.remainingCpuPercent : m.remainingMemPercent;
        const triggered = kind === "cpu" ? v.cpuTriggered : v.memoryTriggered;
        const expectedColor = triggered ? cssColor(capacityBarColor(true, v.tone, isDark)) : RGB[themeName].neutralBar;
        const ring = chip.rings[kind];
        const theta = remaining === null ? 0 : Math.min(360, Math.max(0, remaining * 3.6));
        if (theta >= 360) {
          assert.ok(ring.full, `${suffix}/${record.spec.serverId} ${kind}: remaining ${remaining}% is a full ring`);
          assert.equal(ring.full.borderColor, expectedColor, `${suffix}/${record.spec.serverId} ${kind}: full ring colour`);
          assert.equal(ring.rightClip, false);
          assert.equal(ring.leftClip, false);
        } else if (theta <= 0) {
          assert.equal(ring.full, null, `${suffix}/${record.spec.serverId} ${kind}: remaining ${remaining}% draws no ring fill`);
          assert.equal(ring.rightClip, false);
          assert.equal(ring.leftClip, false);
        } else {
          assert.equal(ring.full, null, `${suffix}/${record.spec.serverId} ${kind}: partial ring has no full overlay`);
          const rightDeg = Math.min(theta, 180);
          const leftDeg = Math.max(0, theta - 180);
          assert.equal(ring.rightClip, true, `${suffix}/${record.spec.serverId} ${kind}: right arc exists`);
          assert.equal(ring.rightArcColor, expectedColor, `${suffix}/${record.spec.serverId} ${kind}: right arc colour`);
          const rightRotation = parseRotation(ring, "right");
          assert.ok(rightRotation !== null, `${suffix}/${record.spec.serverId} ${kind}: right rotation parseable (${ring.rightRotInline ?? ring.rightRotComputed})`);
          expectApprox(rightRotation, -(180 - rightDeg), 0.6, `${suffix}/${record.spec.serverId} ${kind}: right arc rotation follows remaining ${remaining}%`);
          if (leftDeg > 0) {
            assert.equal(ring.leftClip, true, `${suffix}/${record.spec.serverId} ${kind}: left arc exists when remaining ${remaining}% exceeds half`);
            assert.equal(ring.leftArcColor, expectedColor);
            const leftRotation = parseRotation(ring, "left");
            assert.ok(leftRotation !== null, `${suffix}/${record.spec.serverId} ${kind}: left rotation parseable (${ring.leftRotInline ?? ring.leftRotComputed})`);
            expectApprox(leftRotation, -(180 - leftDeg), 0.6, `${suffix}/${record.spec.serverId} ${kind}: left arc rotation follows remaining ${remaining}%`);
          } else {
            assert.equal(ring.leftClip, false, `${suffix}/${record.spec.serverId} ${kind}: no left arc at remaining ${remaining}%`);
          }
        }
      }
    }
    await unmount();
    assert.deepEqual(pageErrors, [], `${suffix} page errors`);
    assert.deepEqual(consoleErrors, [], `${suffix} console errors`);
  }
});

r190Test("R190 real Edge reservations: gray segment immediately follows net-remaining solid fill; solid+gray equals physical remaining", async () => {
  const spec = { serverId: "srv-res", label: "公司-pc", cores: 16, avg: 0.20, short: 0.20, totalMB: 32768, availMB: 24576, runningCount: 1, expect: "ok" };
  const reservation = { id: "claim-1", serverId: "srv-res", taskWeight: "heavy", claimedAt: T0, expiresAt: T0 + HOST_RESERVATION_TTL_MS, knownSessionIds: [] };
  const record = buildRecord(spec, [reservation]);
  assert.equal(record.capacity.verdict.code, "ok");
  const m = record.capacity.metrics;
  assert.ok(m.reservedCpuSegment > 0 && m.reservedMemSegment > 0, "CPU and memory reservations produce gray segments");
  assert.ok(m.netCpuRemaining < m.cpuRemainingFraction, "solid CPU segment is smaller than physical remaining");
  assert.ok(m.netMemRemaining < m.memRemainingFraction, "solid memory segment is smaller than physical remaining");
  expectApprox(m.netCpuRemaining + m.reservedCpuSegment, m.cpuRemainingFraction, 1e-12, "CPU solid+gray = physical remaining");
  expectApprox(m.netMemRemaining + m.reservedMemSegment, m.memRemainingFraction, 1e-12, "memory solid+gray = physical remaining");
  const fixture = fixtureFromRecords([record]);
  for (const [mobile, themeName] of [[false, "light"], [true, "dark"]]) {
    pageErrors.length = 0;
    consoleErrors.length = 0;
    const suffix = `${mobile ? "mobile-390" : "desktop"}-${themeName}-res`;
    const mounted = await mount(fixture, { mobile, themeName });
    await assertCollapsedRemaining(mobile, themeName, mounted, "res");
    await openExpanded(mobile);
    const data = await assertExpandedRemaining(mobile, themeName, mounted, "res");
    const row = data.rows[0];
    assert.ok(row.cpu.reserved && row.mem.reserved, `${suffix}: both gray segments rendered`);
    expectApprox(row.cpu.fill.width / row.cpu.bar.width, m.netCpuRemaining, 0.035, `${suffix}: CPU solid fill is net remaining`);
    expectApprox(row.cpu.reserved.width / row.cpu.bar.width, m.reservedCpuSegment, 0.045, `${suffix}: CPU gray is reserved segment`);
    expectApprox(row.cpu.reserved.left, row.cpu.fill.right, 0.75, `${suffix}: CPU gray sits immediately right of solid`);
    expectApprox((row.cpu.fill.width + row.cpu.reserved.width) / row.cpu.bar.width, m.cpuRemainingFraction, 0.05, `${suffix}: CPU solid+gray = physical remaining`);
    expectApprox(row.mem.fill.width / row.mem.bar.width, m.netMemRemaining, 0.035, `${suffix}: memory solid fill is net remaining`);
    expectApprox(row.mem.reserved.width / row.mem.bar.width, m.reservedMemSegment, 0.045, `${suffix}: memory gray is reserved segment`);
    expectApprox(row.mem.reserved.left, row.mem.fill.right, 0.75, `${suffix}: memory gray sits immediately right of solid`);
    expectApprox((row.mem.fill.width + row.mem.reserved.width) / row.mem.bar.width, m.memRemainingFraction, 0.05, `${suffix}: memory solid+gray = physical remaining`);
    assert.equal(row.cpu.reserved.color, RGB[themeName].reservation);
    assert.equal(row.mem.reserved.color, RGB[themeName].reservation);
    assert.equal(row.cpu.fillColor, RGB[themeName].neutralBar, "green row keeps neutral solid battery");
    assert.equal(row.mem.fillColor, RGB[themeName].neutralBar);
    assert.equal(data.reservedNodes, 2, `${suffix}: exactly one gray segment on each gauge`);
    assert.ok(row.aria.includes("已预留 1 核 / 1 GB"), row.aria);
    assert.equal(/已预留|预留\s*\d/.test(data.panelText), false, `${suffix}: reservation expressed only by gray segments in visible text`);
    await unmount();
    assert.deepEqual(pageErrors, [], `${suffix} page errors`);
    assert.deepEqual(consoleErrors, [], `${suffix} console errors`);
    void capacityReservationColor;
  }
});

r190Test("R190 real Edge mobile 390 stress: four hosts with 3-digit remaining 100*/100 stay single-line with zero overflow", async () => {
  for (const themeName of ["light", "dark"]) {
    pageErrors.length = 0;
    consoleErrors.length = 0;
    const suffix = `mobile-390-${themeName}-extreme`;
    const fixture = await mount(EXTREME_REMAINING_SPECS, { mobile: true, themeName });
    const collapsed = await readCollapsed(true);
    assert.equal(collapsed.viewport.width, 390);
    assert.ok(collapsed.bar.overflow <= 0, `${suffix}: bar overflow ${collapsed.bar.overflow}`);
    assert.ok(collapsed.summary.overflow <= 0, `${suffix}: summary overflow ${collapsed.summary.overflow}`);
    assert.equal(collapsed.chips.length, 4, `${suffix}: four host chips stay visible in one line`);
    assert.ok(collapsed.summary.aria.includes("CPU 剩余"), `${suffix}: summary aria uses remaining`);
    for (let i = 0; i < 4; i += 1) {
      const record = fixture.records[i];
      const chip = collapsed.chips[i];
      assert.equal(chip.id, record.spec.serverId);
      assert.equal(chip.cpuText, "100*", `${suffix}/${chip.id}: 100% remaining CPU keeps star for partial 30s window`);
      assert.equal(chip.memText, "100", `${suffix}/${chip.id}: 100% remaining memory`);
      assert.ok(chip.rect.left >= collapsed.bar.left - 0.75 && chip.rect.right <= collapsed.bar.right - 15.25, `${suffix}/${chip.id}: chip stays inside the 16px inscription lines`);
      assert.ok(chip.overflow <= 1, `${suffix}/${chip.id}: chip content does not overflow (${chip.overflow})`);
      assert.ok(chip.cpu.track && chip.cpu.fill, `${suffix}/${chip.id}: CPU battery present`);
      expectApprox(chip.cpu.fill.height, chip.cpu.track.height, 0.75, `${suffix}/${chip.id}: 100% remaining fills the CPU column`);
      expectApprox(chip.mem.fill.height, chip.mem.track.height, 0.75, `${suffix}/${chip.id}: 100% remaining fills the memory column`);
      assert.equal(chip.cpu.fillColor, RGB[themeName].neutralBar, `${suffix}/${chip.id}: full neutral battery stays quiet`);
      assert.equal(chip.mem.fillColor, RGB[themeName].neutralBar);
    }
    await unmount();
    assert.deepEqual(pageErrors, [], `${suffix} page errors`);
    assert.deepEqual(consoleErrors, [], `${suffix} console errors`);
  }
});

r190Test("R190 real Edge screenshots: desktop and mobile-390 × light and dark × normal/mixed/burst/muted collapsed and expanded", async () => {
  const states = [["normal", NORMAL_SPECS], ["mixed", MIXED_SPECS], ["burst", BURST_SPECS], ["muted", MUTED_SPECS]];
  for (const mobile of [false, true]) {
    for (const themeName of ["light", "dark"]) {
      for (const [stateName, specs] of states) {
        pageErrors.length = 0;
        consoleErrors.length = 0;
        const fixture = await mount(specs, { mobile, themeName });
        const form = mobile ? "mobile-390" : "desktop";
        const chipSelector = mobile ? '[data-testid^="host-resource-value-cpu-"]' : '[data-testid^="host-resources-pc-value-cpu-"]';
        await page.waitForFunction((selector) => document.querySelectorAll(selector).length > 0, chipSelector);
        const collapsed = await readCollapsed(mobile);
        assert.ok(collapsed.summary.aria.includes("CPU 剩余"), `${form}-${themeName}-${stateName}: collapsed remaining semantics`);
        if (EVIDENCE_DIR) {
          mkdirSync(EVIDENCE_DIR, { recursive: true });
          await page.screenshot({ path: join(EVIDENCE_DIR, `r190-${form}-${themeName}-${stateName}-collapsed.png`), fullPage: false });
        }
        await openExpanded(mobile);
        const panel = await readPanel(mobile);
        assert.equal(panel.columns.cpu.text, "剩余 CPU");
        assert.equal(panel.columns.mem.text, "剩余内存");
        if (stateName === "burst") {
          assert.ok(panel.rows.some((row) => row.cpu.arrow?.text === "↓"), `${form}-${themeName}-burst: ↓ arrow visible`);
        }
        if (EVIDENCE_DIR) {
          const locator = mobile ? page.getByTestId("host-resource-drawer") : page.getByTestId("host-resources-popover");
          await locator.screenshot({ path: join(EVIDENCE_DIR, `r190-${form}-${themeName}-${stateName}-expanded.png`) });
        }
        await unmount();
        assert.deepEqual(pageErrors, [], `${form}-${themeName}-${stateName} page errors`);
        assert.deepEqual(consoleErrors, [], `${form}-${themeName}-${stateName} console errors`);
        void fixture;
      }
    }
  }
});
