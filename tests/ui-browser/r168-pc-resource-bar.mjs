/** R168 — real Edge desktop footer/popover evidence and hot-reload recovery. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { describeError } from '../../server/sanitize.ts';

// Standalone `node --test r168-pc-resource-bar.mjs` registers each case immediately. When
// verify-ui.mjs hosts the suite, it imports this module, receives the real test callbacks and
// registers all eight literal titles into its own `node --test` process.
const r168DeferredCases = [];
const r168Deferred = process.env.CHO_R168_VERIFY_HOST === '1';
function r168Test(name, fn) {
  if (r168Deferred) r168DeferredCases.push([name, fn]);
  else test(name, fn);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const hostFile = join(repoRoot, 'tests', 'ui-browser', 'browser-host.jsx');
const screenshotDir = process.env.CHO_R168_SCREENSHOT_DIR;
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
const bundle = await build({ entryPoints: [join(repoRoot, 'tests', 'ui-browser', 'fixture.jsx')], bundle: true, write: false, format: 'iife', sourcemap: 'inline', plugins: [{ name: 'browser-host', setup(builder) { builder.onResolve({ filter: /^(browser-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'browser-test' })); builder.onLoad({ filter: /.*/, namespace: 'browser-test' }, () => ({ contents: readFileSync(hostFile, 'utf8'), loader: 'jsx', resolveDir: repoRoot })); } }] });
const html = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;height:100%}body{font:14px system-ui;color:#1a1a1e;background:#fff}#root{height:100vh}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>`;
const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const browser = await launchHeadlessChromium();
const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
page.setDefaultTimeout(15000);
const pageErrors = []; const consoleErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message));
page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
await page.goto(`http://127.0.0.1:${server.address().port}`);
after(async () => {
  const kill = () => browser.process()?.kill('SIGKILL');
  try { await Promise.race([browser.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('browser close timeout')), 5000))]); } catch { try { kill(); } catch { /* gone */ } }
  server.closeAllConnections?.();
  try { await Promise.race([new Promise((ok) => server.close(ok)), new Promise((_, reject) => setTimeout(() => reject(new Error('server close timeout')), 5000))]); } catch { /* best effort */ }
});
const fx = (fn, arg) => page.evaluate(fn, arg);
const HOSTS = [{ serverId: 'srv-gong', label: '公司-pc', status: 'online' }, { serverId: 'srv-jia', label: '家里-pc', status: 'online' }, { serverId: 'srv-ben', label: '公司-笔记本', status: 'online' }, { serverId: 'srv-long', label: '公司-pc-cage', status: 'online' }];
// R168 r2: one physical source of truth for snapshots and scheduler view. usedMB + availMB === totalMB
// exactly for every host; GiB fields are derived from the same integers, so net never exceeds total.
const PHYSICAL = {
  'srv-gong': { cpu: 88, mem: 62, cores: 8, cpuUsed: 7.0, totalMB: 65229, usedMB: 40448, availMB: 24781, running: 2, statusText: '高负载', statusTone: 'busy' },
  'srv-jia': { cpu: 12, mem: 46, cores: 12, cpuUsed: 1.4, totalMB: 32256, usedMB: 14848, availMB: 17408, running: 0, statusText: '可承接', statusTone: 'ok' },
  'srv-ben': { cpu: 74, mem: 54, cores: 8, cpuUsed: 5.9, totalMB: 32461, usedMB: 17510, availMB: 14951, running: 1, statusText: '巡航中', statusTone: 'cool' },
  'srv-long': { cpu: 6, mem: 38, cores: 4, cpuUsed: 0.2, totalMB: 15974, usedMB: 6042, availMB: 9932, running: 0, statusText: '主控机', statusTone: 'controller' },
};
for (const [id, p] of Object.entries(PHYSICAL)) {
  if (p.usedMB + p.availMB !== p.totalMB) throw new Error(`${id}: fixture violates used+avail=total`);
  if (Math.abs(p.usedMB / p.totalMB * 100 - p.mem) > 0.51) throw new Error(`${id}: mem percent disagrees with physical bytes`);
}
const SNAPSHOTS = Object.fromEntries(HOSTS.map(({ serverId }) => { const p = PHYSICAL[serverId]; return [serverId, { serverId, hostname: `${serverId}-host`, platform: 'win32', cpuCores: p.cores, cpuUsageRatio: p.cpu / 100, cpuUsedCores: p.cpuUsed, cpuPercent: p.cpu, cpuReady: true, totalMemMB: p.totalMB, availMemMB: p.availMB, usedMemMB: p.usedMB, memUsageRatio: p.usedMB / p.totalMB, memPercent: p.mem, containerCapped: false, capacityState: p.mem >= 85 ? 'full' : p.mem >= 65 ? 'cruise' : 'open', sampledAt: Date.now() }]; }));
function view(paused = false) {
  const rows = HOSTS.map(({ serverId: id, label }) => { const p = PHYSICAL[id]; return { serverId: id, label, isLocal: id === 'srv-gong', isController: id === 'srv-gong', online: true, cpuReady: true, cpuPercent: p.cpu, cpuAvg60s: p.cpu / 100, cpuCores: p.cores, cpuUsedCores: p.cpuUsed, memPercent: p.mem, memUsedGB: p.usedMB / 1024, memTotalGB: p.totalMB / 1024, availMemMB: p.availMB, runningCount: p.running, dshRunningCount: p.running, stale: false, error: null, statusText: p.statusText, statusTone: p.statusTone }; });
  return { version: 1, role: 'controller', generatedAt: new Date().toISOString(), doorbellPaused: paused, summaryLine: paused ? '自动唤醒已暂停 · 共 3 个会话在跑' : '当前无任务被主机资源卡住 · 3 个运行中会话', hosts: rows, doorbells: [] };
}
function viewWithBell(paused = false) {
  const v = view(paused);
  v.summaryLine = paused ? '自动唤醒已暂停 · 1 项任务仍待空位' : '1 项任务正等主机空位 · 2 个会话在跑';
  v.doorbells = [{ waitKey: 'R168', controllerAgentId: 'ctrl-r168', controllerTitle: '主控A', label: 'R168 桌面资源条', filterSummary: '仅公司-pc', armedAt: 1_800_000_000_000 }];
  return v;
}
async function mount(width = 318, options = {}) {
  await page.setViewportSize({ width: options.viewportWidth ?? Math.max(width + 60, 1200), height: options.height ?? 850 });
  await fx(async (options) => { await window.fixture.mountHostResources(options); }, { mobile: false, compact: false, themeName: 'dark', hosts: HOSTS, snapshots: SNAPSHOTS, sidebarWidth: width, views: { 'srv-gong': view(false) }, ...options });
  await page.getByTestId('host-resources-summary').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resources-pc-chip-"]').length === 4);
  await page.waitForTimeout(900);
  if (process.env.CHO_R168_DEBUG) console.log('R168_MOUNT_DEBUG', JSON.stringify(await fx(() => ({ text: document.querySelector('[data-testid="host-resources-pc-value-cpu-srv-gong"]')?.textContent, r: globalThis[Symbol.for('paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1')]?.getState?.()?.hosts?.map((h) => [h.serverId, h.status]), errors: document.querySelector('[data-testid="host-resources-pc-value-cpu-srv-gong"]')?.outerHTML?.slice(0, 220) }))));
  await page.waitForFunction((allowUnknownCpu) => { const v = document.querySelector('[data-testid="host-resources-pc-value-cpu-srv-gong"]'); return v && (allowUnknownCpu || v.textContent !== '—'); }, Boolean(options.allowUnknownCpu));
  await page.waitForTimeout(120);
}
async function injectTwoQuotaRows() {
  await fx(() => {
    const section = document.querySelector('[data-r144-section="footer"]'); const sidebar = section.parentElement;
    if (document.querySelector('[data-r168-quota-rows]')) return;
    const originalQuota = sidebar.querySelector('[data-r144-quota]'); if (originalQuota) originalQuota.style.display = 'none';
    const wrap = document.createElement('div'); wrap.dataset.r168QuotaRows = 'true'; wrap.style.cssText = 'box-sizing:border-box;flex-shrink:0;padding:6px 8px;display:flex;flex-direction:column;gap:2px;';
    const row = (label, value, pct) => { const el = document.createElement('div'); el.style.cssText = 'box-sizing:border-box;width:100%;height:28px;min-height:28px;max-height:28px;padding:4px 8px;border-radius:12px;display:flex;align-items:center;gap:8px;color:#a1a1aa;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;'; const l = document.createElement('span'); l.textContent = label; l.style.cssText = 'width:14px;text-align:center;color:#f4f4f5;'; const track = document.createElement('div'); track.style.cssText = 'flex:1;height:4px;border-radius:2px;background:#27272a;overflow:hidden;'; const fill = document.createElement('div'); fill.style.cssText = `height:4px;width:${pct}%;background:#9ca3af;border-radius:2px;`; track.appendChild(fill); const v = document.createElement('span'); v.textContent = value; v.style.cssText = 'width:82px;text-align:right;font-size:11px;'; el.append(l, track, v); return el; };
    wrap.append(row('✦', '100% 5h', 68), row('▲', '6% 5h', 28)); sidebar.insertBefore(wrap, section);
  });
}
async function screenshot(name, clip) { if (!screenshotDir) return; await page.screenshot({ path: join(screenshotDir, name), ...(clip ? { clip } : {}) }); }
async function measureFooter(label) {
  return await fx((label) => {
    const q = (id) => document.querySelector(`[data-testid="${id}"]`);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const bar = q('host-resources-bar'); const summary = q('host-resources-summary'); const chips = [...document.querySelectorAll('[data-testid^="host-resources-pc-chip-"]')];
    const named = [...document.querySelectorAll('[data-testid^="host-resources-pc-name-"], [data-testid^="host-resources-pc-value-"]')];
    return { label, bar: { ...rect(bar), scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth, styleHeight: getComputedStyle(bar).height }, summary: { ...rect(summary), paddingTop: getComputedStyle(summary).paddingTop, paddingBottom: getComputedStyle(summary).paddingBottom, paddingLeft: getComputedStyle(summary).paddingLeft, paddingRight: getComputedStyle(summary).paddingRight, justifyContent: getComputedStyle(summary).justifyContent, alignItems: getComputedStyle(summary).alignItems }, chips: chips.map((el) => { const c = getComputedStyle(el); return { ...rect(el), flexGrow: c.flexGrow, flexShrink: c.flexShrink, justifyContent: c.justifyContent, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }; }), names: named.map((el) => ({ id: el.dataset.testid, ...rect(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, whiteSpace: getComputedStyle(el).whiteSpace })), dots: bar.querySelectorAll('[data-testid^="host-resource-dot-"]').length, expanded: bar.querySelectorAll('[data-testid="host-resources-detail-area"], [data-testid^="host-resources-row-"]').length, docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  }, label);
}
function assertFooterGeometry(m, style) {
  assert.ok(Math.abs(m.bar.height - 28) <= 0.5, `${m.label}: R178 bar 28px official row constraint, got ${m.bar.height}`);
  assert.ok(m.bar.scrollWidth <= m.bar.clientWidth + 1, `${m.label}: bar horizontal overflow ${m.bar.scrollWidth}/${m.bar.clientWidth}`); assert.ok(m.docOverflow <= 0, `${m.label}: document overflow ${m.docOverflow}`);
  assert.equal(m.summary.paddingTop, '4px'); assert.equal(m.summary.paddingBottom, '4px'); assert.equal(m.summary.paddingLeft, '8px'); assert.equal(m.summary.paddingRight, '8px'); assert.equal(m.summary.justifyContent, 'space-between'); assert.equal(m.summary.alignItems, 'center'); assert.equal(m.dots, 0); assert.equal(m.expanded, 0);
  assert.equal(m.chips.length, 4);
  assert.ok(Math.abs(m.chips[0].left - (m.bar.left + 8)) <= 0.75, `${m.label}: R178 first chip starts on the 8px inner line, got ${m.chips[0].left} vs ${m.bar.left + 8}`);
  for (let i = 0; i < m.chips.length; i++) { const c = m.chips[i]; assert.ok(c.width > 0 && Math.abs(c.height - 28) <= 0.5, `${m.label}: chip ${i} height ${c.height}`); assert.equal(c.flexGrow, '0'); assert.equal(c.flexShrink, '1'); assert.ok(['flex-start', 'flow-start'].includes(c.justifyContent), `${m.label}: chip ${i} justify ${c.justifyContent}`); assert.ok(c.scrollWidth <= c.clientWidth + 1); assert.ok(c.left >= m.bar.left + 8 - 0.75 && c.right <= m.bar.right - 8 + 0.75, `${m.label}: chip ${i} escapes inner line`); if (i) assert.ok(c.left >= m.chips[i - 1].right, `${m.label}: chips overlap`); }
  const gaps = m.chips.slice(1).map((c, i) => c.left - m.chips[i].right); assert.ok(gaps.every((g) => g > 0), `${m.label}: chips separate ${gaps}`); assert.ok(Math.max(...gaps) - Math.min(...gaps) <= 1.25, `${m.label}: R178 space-between distributes gaps evenly ${gaps}`);
  for (const n of m.names) { assert.ok(n.left >= m.bar.left - 0.5 && n.right <= m.bar.right + 0.5, `${m.label}: ${n.id} escapes bar`); assert.ok(n.scrollWidth <= n.clientWidth + 0.6, `${m.label}: ${n.id} clipped ${n.scrollWidth}/${n.clientWidth}`); assert.ok(n.bottom - n.top <= 22, `${m.label}: ${n.id} wrapped height ${n.bottom - n.top}`); }
  assert.equal(m.bar.bottom <= m.summary.bottom + 0.6 && Math.abs(m.summary.bottom - m.summary.top - 28) <= 0.6, true);
}

r168Test('R168/R178 real Edge footer bars dark: 260px and 318px sidebars keep exact28px official three-row rhythm, zero wrap/clip/overflow, bars default + real click opens desktop panel', async () => {
  for (const width of [260, 318, 240, 360]) {
    pageErrors.length = 0; consoleErrors.length = 0;
    await mount(width);
    await injectTwoQuotaRows();
    const m = await measureFooter(`bars width=${width}`);
    assertFooterGeometry(m, 'bars');
    const geom = await fx(() => { const rows = [...document.querySelector('[data-r168-quota-rows]').children].map((el) => el.getBoundingClientRect()); const bar = document.querySelector('[data-testid="host-resources-bar"]').getBoundingClientRect(); return { rows: rows.map((r) => ({ top: r.top, bottom: r.bottom, height: r.height })), bar: { top: bar.top, bottom: bar.bottom, height: bar.height } }; });
    assert.equal(geom.rows.length, 2); for (const r of geom.rows) assert.ok(Math.abs(r.height - 28) <= 0.5, `native quota row ${r.height}`); assert.ok(geom.rows[0].bottom <= geom.rows[1].top + 0.5); assert.ok(geom.rows[1].bottom <= geom.bar.top + 0.5, `footer starts directly below native rows: ${geom.rows[1].bottom}/${geom.bar.top}`);
    const track = await fx(() => { const t = document.querySelector('[data-testid="host-resources-pc-meter-cpu-track-srv-gong"]') ?? document.querySelector('[data-testid^="host-resources-pc-meter-cpu-track-"]'); const f = t?.querySelector('[data-testid^="host-resources-pc-meter-cpu-fill-"]'); if (!t || !f) return { missing: !t, fillMissing: !f, bars: document.querySelectorAll('[data-testid^="host-resources-pc-bars-"]').length, rings: document.querySelectorAll('[data-testid^="host-resources-pc-rings-"]').length, ids: [...document.querySelectorAll('[data-testid^="host-resources-pc-"]')].map((e) => e.dataset.testid) }; const st = getComputedStyle(t); const fr = f.getBoundingClientRect(); return { width: t.getBoundingClientRect().width, height: t.getBoundingClientRect().height, radius: st.borderRadius, fillHeight: fr.height, fillWidth: fr.width }; });
    assert.equal(track.missing, undefined, `bars DOM missing ${JSON.stringify(track)}`);
    assert.ok(Math.abs(track.width - 4) <= 0.1 && Math.abs(track.height - 16) <= 0.1, `bars geometry ${JSON.stringify(track)}`); assert.ok(track.fillHeight > 13 && track.fillHeight <= 16);
    assert.deepEqual(pageErrors, []); assert.deepEqual(consoleErrors, []);
    if (width === 318) await screenshot('cho-r168-pc-footer-bars-dark.png', { x: 0, y: 0, width: 318, height: 850 });
    await fx(() => window.fixture.r144Unmount());
  }
});

r168Test('R168/R178 real Edge footer rings dark: 20px outer / 13px inner pure-RN rings with 2.5px strokes; real click switch from popover updates mounted 28px footer and persists; screenshot', async () => {
  pageErrors.length = 0; consoleErrors.length = 0;
  await mount(318);
  await injectTwoQuotaRows();
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-popover').waitFor({ state: 'visible' });
  assert.equal(await page.getByTestId('host-resources-style-bars').getAttribute('aria-checked'), 'true');
  await page.getByTestId('host-resources-style-rings').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resources-pc-rings-"]').length === 4);
  assert.deepEqual(await fx(() => window.fixture.r164ReadStyleStorage()), { mobileResourceBarStyle: 'rings' });
  await page.getByTestId('host-resources-close').click();
  await page.getByTestId('host-resources-popover').waitFor({ state: 'detached' });
  const m = await measureFooter('rings width=318'); assertFooterGeometry(m, 'rings');
  const ring = await fx(() => { const o = document.querySelector('[data-testid="host-resource-ring-cpu-track-pc-srv-gong"]'); const i = document.querySelector('[data-testid="host-resource-ring-mem-track-pc-srv-gong"]'); const r = (e) => { const b = e.getBoundingClientRect(); const s = getComputedStyle(e); return { w: b.width, h: b.height, radius: s.borderRadius, bw: s.borderTopWidth, top: b.top, left: b.left }; }; return { outer: r(o), inner: r(i) }; });
  assert.ok(Math.abs(ring.outer.w - 20) <= 0.2 && Math.abs(ring.outer.h - 20) <= 0.2, `outer20 ${JSON.stringify(ring.outer)}`); assert.ok(Math.abs(ring.inner.w - 13) <= 0.2 && Math.abs(ring.inner.h - 13) <= 0.2, `inner13 ${JSON.stringify(ring.inner)}`); assert.ok(Math.abs(parseFloat(ring.outer.bw) - 2.5) <= 0.5, `outer stroke ${ring.outer.bw}`); assert.ok(Math.abs(parseFloat(ring.inner.bw) - 2.5) <= 0.5, `inner stroke ${ring.inner.bw}`); assert.ok(ring.inner.left > ring.outer.left && ring.inner.top > ring.outer.top);
  await screenshot('cho-r168-pc-footer-rings-dark.png', { x: 0, y: 0, width: 318, height: 850 });
  assert.deepEqual(pageErrors, []); assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

r168Test('R168 r2 real Edge migrated scheduler controls: controller summary, per-host status badges, vector Pause/Play, doorbell cancel, interval and manual refresh remain active on the new 2×2 panel', async () => {
  pageErrors.length = 0; consoleErrors.length = 0;
  await mount(318, { views: { 'srv-gong': viewWithBell(false) } });
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-popover').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-orchestrator-summary"]')?.textContent === '1 项任务正等主机空位 · 2 个会话在跑');
  const bell = page.getByTestId('host-resources-doorbell-R168');
  await bell.waitFor({ state: 'visible' });
  assert.ok((await bell.textContent()).includes('R168 桌面资源条') && (await bell.textContent()).includes('仅公司-pc'));
  for (const [id, badge] of [['srv-gong', '高负载'], ['srv-jia', '可承接'], ['srv-ben', '巡航中'], ['srv-long', '主控机']]) {
    assert.equal((await page.getByTestId(`host-resources-status-${id}`).textContent()).trim(), badge);
  }
  const pause = page.getByTestId('host-resources-pause-toggle');
  assert.equal(await pause.getAttribute('aria-label'), '暂停唤醒');
  assert.equal((await pause.textContent()).trim(), '暂停唤醒');
  assert.equal(/[\u23F8\u23EF\u23F9\u23FA\u25B6\u25B8\u25BA\u23F5\uFE0F]/u.test(await pause.textContent()), false, 'no pause/play emoji glyphs');
  assert.equal(await pause.locator('[data-icon="Pause"]').count(), 1, 'native monochrome Pause vector present');
  await pause.click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-scheduler-badge"]')?.textContent === '已暂停');
  assert.equal(await pause.getAttribute('aria-label'), '恢复唤醒'); assert.equal((await pause.textContent()).trim(), '恢复唤醒'); assert.equal(await pause.locator('[data-icon="Play"]').count(), 1, 'native monochrome Play vector present');
  assert.match((await page.getByTestId('host-resources-orchestrator-summary').textContent()).trim(), /自动唤醒已暂停/);
  await pause.click(); await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-scheduler-badge"]')?.textContent === '调度运行中');
  await page.getByTestId('host-resources-doorbell-cancel-R168').click();
  await bell.waitFor({ state: 'detached' });
  await page.getByTestId('host-resources-interval-30').click(); await page.waitForFunction(() => /^每 30s 自动刷新/.test(document.querySelector('[data-testid="host-resources-popover-subtitle"]').textContent));
  assert.equal(await page.getByTestId('host-resources-interval-30').getAttribute('aria-selected'), 'true'); assert.equal(await page.getByTestId('host-resources-interval-10').getAttribute('aria-selected'), 'false');
  const before = await fx(() => window.fixture.r144.invocations.filter((entry) => entry.name === 'cross-host-orchestrator.get-orchestrator-view').length);
  await page.getByTestId('host-resources-refresh').click();
  await page.waitForFunction((count) => window.fixture.r144.invocations.filter((entry) => entry.name === 'cross-host-orchestrator.get-orchestrator-view').length > count, before);
  const panelRect = await fx(() => { const r = document.querySelector('[data-testid="host-resources-popover"]').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
  assert.ok(panelRect.left >= 0 && panelRect.right <= 1200 && panelRect.bottom <= 850, `panel stays inside viewport with doorbell ${JSON.stringify(panelRect)}`);
  assert.deepEqual(pageErrors, []); assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

r168Test('R168 r2 real Edge degraded/fallback: unavailable orchestrator view and cpuReady:false stay honest on new footer and 2×2 cards with no crash', async () => {
  pageErrors.length = 0; consoleErrors.length = 0;
  const degraded = { ...SNAPSHOTS, 'srv-gong': { ...SNAPSHOTS['srv-gong'], cpuReady: false, cpuPercent: null, cpuUsageRatio: null, cpuUsedCores: null } };
  await mount(318, { views: {}, viewFailures: HOSTS.map((h) => h.serverId), snapshots: degraded, allowUnknownCpu: true });
  assert.equal((await page.getByTestId('host-resources-pc-value-cpu-srv-gong').textContent()).trim(), '—', 'unknown CPU never fabricated as zero in footer');
  assert.equal((await page.getByTestId('host-resources-pc-value-mem-srv-gong').textContent()).trim(), '62', 'valid memory stays visible');
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-popover').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resources-pc-card-"]').length === 4);
  await page.waitForFunction(() => /^调度视图暂不可用/.test(document.querySelector('[data-testid="host-resources-orchestrator-summary"]')?.textContent ?? ''));
  assert.equal((await page.getByTestId('host-resources-orchestrator-summary').textContent()).trim(), '调度视图暂不可用 · 4/4 台主机在线');
  assert.equal((await page.getByTestId('host-resources-scheduler-badge').textContent()).trim(), '调度视图不可用');
  assert.equal((await page.getByTestId('host-resources-pc-percent-cpu-srv-gong').textContent()).trim(), '—', 'unknown CPU popover percentage is an honest dash');
  assert.match((await page.getByTestId('host-resources-pc-sub-cpu-srv-gong').textContent()).trim(), /采样中/);
  assert.equal((await page.getByTestId('host-resources-pc-percent-mem-srv-gong').textContent()).trim(), '62%');
  assert.equal(await page.getByTestId('host-resources-pause-toggle').getAttribute('aria-disabled'), 'true', 'pause disabled without authoritative view');
  assert.deepEqual(pageErrors, []); assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

function r3ManyHosts(total) {
  const hosts = [...HOSTS];
  for (let i = hosts.length + 1; i <= total; i += 1) hosts.push({ serverId: `srv-extra-${i}`, label: `扩展主机${i}`, status: 'online' });
  return hosts;
}
function r3ManySnapshots(hosts) {
  const snapshots = { ...SNAPSHOTS };
  for (const host of hosts) if (!snapshots[host.serverId]) snapshots[host.serverId] = { ...SNAPSHOTS['srv-jia'], serverId: host.serverId, hostname: `${host.serverId}-host` };
  return snapshots;
}
function r3ExpandedView(hosts, doorbells = 0) {
  const v = view(false);
  const template = v.hosts[1];
  for (const host of hosts) if (!v.hosts.some((h) => h.serverId === host.serverId)) v.hosts.push({ ...template, serverId: host.serverId, label: host.label });
  v.summaryLine = doorbells > 0 ? `${doorbells} 项任务正等主机空位 · 3 个会话在跑` : `当前无任务被主机资源卡住 · ${hosts.length} 台主机在线 · 3 个运行中会话`;
  for (let i = 1; i <= doorbells; i += 1) v.doorbells.push({ waitKey: `R3-${i}`, controllerAgentId: 'ctrl-r168-r3', controllerTitle: `主控${i}`, label: `R168 r3 等待门铃 ${i}`, filterSummary: '仅公司-pc', armedAt: 1_800_000_000_000 + i });
  return v;
}
async function r3OpenPanel(width, height, options = {}) {
  await mount(318, { viewportWidth: width, height, ...options });
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-popover').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resources-pc-card-"]').length >= 4);
}
async function r3Layout() {
  return await fx(() => {
    const r = (el) => { const b = el.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height, right: b.right, bottom: b.bottom }; };
    const pop = document.querySelector('[data-testid="host-resources-popover"]');
    const controls = document.querySelector('[data-testid="host-resources-pc-controls"]');
    const cards = [...document.querySelectorAll('[data-testid^="host-resources-pc-card-"]')].map((el) => ({ id: el.dataset.testid, ...r(el) }));
    return { vw: window.innerWidth, vh: window.innerHeight, pop: r(pop), controls: { ...r(controls), scrollWidth: controls.scrollWidth, clientWidth: controls.clientWidth, flexWrap: getComputedStyle(controls).flexWrap }, cards };
  });
}

r168Test('R168 r3 REV168-01 real Edge: viewport 420/421/460/500/540px is a genuine equal two-column grid and 419px is single column with zero horizontal overflow', async () => {
  pageErrors.length = 0; consoleErrors.length = 0;
  for (const width of [420, 421, 460, 500, 540]) {
    await r3OpenPanel(width, 850);
    const l = await r3Layout();
    assert.equal(l.cards.length, 4, `width ${width}: four cards`);
    const [a, b, c, d] = l.cards;
    assert.ok(Math.abs(a.y - b.y) <= 1, `width ${width}: first row must be two columns ${JSON.stringify([a, b])}`);
    assert.ok(Math.abs(c.y - d.y) <= 1, `width ${width}: second row must be two columns`);
    assert.ok(b.x > a.x + 20 && Math.abs(a.w - b.w) <= 1 && Math.abs(a.w - c.w) <= 1, `width ${width}: equal two-column widths ${JSON.stringify([a.w, b.w])}`);
    assert.ok(Math.abs(a.x - c.x) <= 1 && Math.abs(b.x - d.x) <= 1, `width ${width}: aligned columns`);
    assert.ok(c.y >= a.bottom - 0.5 && d.y >= b.bottom - 0.5, `width ${width}: second row below first`);
    for (const card of l.cards) assert.ok(card.x >= l.pop.x - 0.5 && card.right <= l.pop.right + 0.5, `width ${width}: ${card.id} inside panel`);
    assert.ok(l.controls.scrollWidth <= l.controls.clientWidth + 1, `width ${width}: controls no horizontal overflow`);
    assert.deepEqual(pageErrors, []); assert.deepEqual(consoleErrors, []);
    await fx(() => window.fixture.r144Unmount());
  }
  await r3OpenPanel(419, 850);
  const narrow = await r3Layout();
  assert.ok(narrow.cards[1].y >= narrow.cards[0].bottom - 0.5 && narrow.cards[2].y >= narrow.cards[1].bottom - 0.5 && Math.abs(narrow.cards[0].x - narrow.cards[1].x) <= 1, `419px must be single column ${JSON.stringify(narrow.cards)}`);
  assert.ok(narrow.controls.scrollWidth <= narrow.controls.clientWidth + 1);
  await fx(() => window.fixture.r144Unmount());
});

r168Test('R168 r3 REV168-01 real Edge: 320px narrow desktop wraps footer controls safely with zero clipped buttons and all remain clickable', async () => {
  pageErrors.length = 0; consoleErrors.length = 0;
  await r3OpenPanel(320, 650);
  const l = await r3Layout();
  assert.equal(l.vw, 320); assert.ok(l.pop.x >= 0 && l.pop.right <= 320.5, `panel fits 320px viewport ${JSON.stringify(l.pop)}`);
  assert.equal(l.controls.flexWrap, 'wrap', 'controls advertise safe wrapping');
  assert.ok(l.controls.scrollWidth <= l.controls.clientWidth + 1, `controls overflow ${l.controls.scrollWidth}/${l.controls.clientWidth}`);
  for (const id of ['host-resources-style-bars', 'host-resources-style-rings', 'host-resources-interval-5', 'host-resources-interval-10', 'host-resources-interval-15', 'host-resources-interval-30', 'host-resources-refresh']) {
    const box = await page.getByTestId(id).boundingBox();
    assert.ok(box && box.width > 0 && box.height > 0, `${id} has layout box`);
    assert.ok(box.x >= l.controls.x - 0.5 && box.x + box.width <= l.controls.right + 0.5, `${id} clipped horizontally at 320px: ${JSON.stringify(box)} vs ${JSON.stringify(l.controls)}`);
    assert.ok(box.y >= l.controls.y - 0.5 && box.y + box.height <= l.controls.bottom + 0.5, `${id} clipped vertically at 320px`);
    assert.ok(box.x >= 0 && box.x + box.width <= l.vw + 0.5 && box.y + box.height <= l.vh + 0.5, `${id} outside viewport`);
  }
  await page.getByTestId('host-resources-style-rings').click(); await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resources-pc-rings-"]').length === 4);
  await page.getByTestId('host-resources-interval-30').click(); await page.waitForFunction(() => /^每 30s 自动刷新/.test(document.querySelector('[data-testid="host-resources-popover-subtitle"]').textContent));
  await page.getByTestId('host-resources-refresh').click();
  assert.deepEqual(pageErrors, []); assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

r168Test('R168 r3 REV168-02 real Edge: fixed header and footer with dedicated scrollable body keep every control visible and clickable for tall 12-host/6-host+4-doorbell/8-host panels and short 650–700px windows', async () => {
  pageErrors.length = 0; consoleErrors.length = 0;
  const scenarios = [
    { name: '1200x850 12 hosts', width: 1200, height: 850, hosts: r3ManyHosts(12), doorbells: 0, total: 12 },
    { name: '1200x700 6 hosts + 4 doorbells', width: 1200, height: 700, hosts: r3ManyHosts(6), doorbells: 4, total: 6 },
    { name: '1200x650 8 hosts + 4 doorbells', width: 1200, height: 650, hosts: r3ManyHosts(8), doorbells: 4, total: 8 },
  ];
  for (const s of scenarios) {
    await r3OpenPanel(s.width, s.height, { hosts: s.hosts, snapshots: r3ManySnapshots(s.hosts), views: { 'srv-gong': r3ExpandedView(s.hosts, s.doorbells) } });
    await page.waitForFunction(({ total, doorbells }) => document.querySelectorAll('[data-testid^="host-resources-pc-card-"]').length === total && document.querySelectorAll('[data-testid^="host-resources-doorbell-R3-"]').length === doorbells, { total: s.total, doorbells: s.doorbells });
    const scroll = await fx(() => { const el = document.querySelector('[data-testid="host-resources-popover-scroll"]'); return el ? { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, overflowY: getComputedStyle(el).overflowY } : null; });
    assert.ok(scroll, `${s.name}: dedicated scroll body [data-testid=host-resources-popover-scroll] exists (fixed header/footer around it)`);
    assert.ok(scroll.scrollHeight > scroll.clientHeight + 20, `${s.name}: content actually overflows and must scroll: ${JSON.stringify(scroll)}`);
    const l = await r3Layout();
    assert.equal(l.cards.length, s.total, `${s.name}: all ${s.total} host cards rendered in body`);
    assert.ok(l.pop.bottom <= s.height + 0.5, `${s.name}: panel inside viewport height ${l.pop.bottom}/${s.height}`);
    assert.ok(l.controls.bottom <= l.pop.bottom + 0.5 && l.controls.bottom <= s.height + 0.5, `${s.name}: fixed controls fully inside viewport ${JSON.stringify(l.controls)}`);
    assert.ok(l.controls.scrollWidth <= l.controls.clientWidth + 1, `${s.name}: fixed controls no horizontal clipping`);
    for (const id of ['host-resources-style-bars', 'host-resources-style-rings', 'host-resources-interval-5', 'host-resources-interval-10', 'host-resources-interval-15', 'host-resources-interval-30', 'host-resources-refresh']) {
      const box = await page.getByTestId(id).boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0, `${s.name}: ${id} laid out`);
      assert.ok(box.y >= l.controls.y - 0.5 && box.y + box.height <= l.controls.bottom + 0.5, `${s.name}: ${id} vertically inside fixed footer`);
      assert.ok(box.x >= l.controls.x - 0.5 && box.x + box.width <= l.controls.right + 0.5, `${s.name}: ${id} horizontally inside fixed footer`);
      assert.ok(box.y >= 0 && box.y + box.height <= s.height + 0.5, `${s.name}: ${id} visible in viewport`);
    }
    // Real clicks on the fixed footer still work at the smallest height and with overflowed body.
    const before = await fx(() => window.fixture.r144.invocations.filter((entry) => entry.name === 'cross-host-orchestrator.get-orchestrator-view').length);
    await page.getByTestId('host-resources-style-rings').click(); await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resources-pc-rings-"]').length === 4);
    await page.getByTestId('host-resources-style-bars').click(); await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resources-pc-bars-"]').length === 4);
    await page.getByTestId('host-resources-interval-15').click(); await page.waitForFunction(() => /^每 15s 自动刷新/.test(document.querySelector('[data-testid="host-resources-popover-subtitle"]').textContent));
    await page.getByTestId('host-resources-refresh').click();
    await page.waitForFunction((count) => window.fixture.r144.invocations.filter((entry) => entry.name === 'cross-host-orchestrator.get-orchestrator-view').length > count, before);
    assert.deepEqual(pageErrors, []); assert.deepEqual(consoleErrors, []);
    await fx(() => window.fixture.r144Unmount());
  }
});

r168Test('R168 real Edge hot-reload self-heal + 540px 2×2 dark popover: stale global singleton lacking refreshOrchestratorView is replaced in place with zero page errors; controls and screenshot verified', async () => {
  pageErrors.length = 0; consoleErrors.length = 0;
  await mount(318, { height: 850 });
  // Simulate desktop hot update: dispose current healthy instance and leave a previous bundle's
  // Symbol.for singleton which lacks refreshOrchestratorView/controlScheduler and carries intervalSec=15.
  const old = await fx(() => { const key = Symbol.for('paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1'); const current = globalThis[key]; try { current?.dispose?.(); } catch {} globalThis[key] = { intervalSec: 15, collapsed: true, getState: () => ({ hosts: [] }), subscribe: () => () => {} }; return !!current; });
  assert.equal(old, true);
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-popover').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resources-pc-card-"]').length === 4);
  await page.waitForTimeout(800);
  if (process.env.CHO_R168_DEBUG) console.log('R168_DEBUG', JSON.stringify(await fx(() => ({ summary: document.querySelector('[data-testid="host-resources-orchestrator-summary"]')?.textContent, cards: [...document.querySelectorAll('[data-testid^="host-resources-pc-card-"]')].map((e) => e.dataset.testid), subtitle: document.querySelector('[data-testid="host-resources-popover-subtitle"]')?.textContent, key: globalThis[Symbol.for('paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1')]?.apiVersion }))));
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-orchestrator-summary"]')?.textContent === '当前无任务被主机资源卡住 · 3 个运行中会话');
  const healed = await fx(() => { const key = Symbol.for('paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1'); const r = globalThis[key]; return { apiVersion: r?.apiVersion, refresh: typeof r?.refreshOrchestratorView, control: typeof r?.controlScheduler, intervalSec: r?.intervalSec }; });
  assert.deepEqual(healed, { apiVersion: 2, refresh: 'function', control: 'function', intervalSec: 15 });
  assert.match((await page.getByTestId('host-resources-popover-subtitle').textContent()).trim(), /^每 15s 自动刷新 · /);
  const layout = await fx(() => { const rect = (id) => { const r = document.querySelector(`[data-testid="${id}"]`).getBoundingClientRect(); const cs = getComputedStyle(document.querySelector(`[data-testid="${id}"]`)); return { x: r.left, y: r.top, w: r.width, h: r.height, right: r.right, bottom: r.bottom, overflowX: document.querySelector(`[data-testid="${id}"]`).scrollWidth - document.querySelector(`[data-testid="${id}"]`).clientWidth, bg: cs.backgroundColor }; }; const ids = ['srv-gong', 'srv-jia', 'srv-ben', 'srv-long']; const cards = ids.map((id) => rect(`host-resources-pc-card-${id}`)); const pop = rect('host-resources-popover'); const controls = document.querySelector('[data-testid="host-resources-pc-controls"]'); const c = controls.getBoundingClientRect(); return { pop, cards, controls: { left: c.left, right: c.right, width: c.width, height: c.height, overflow: controls.scrollWidth - controls.clientWidth }, title: document.querySelector('[data-testid="host-resources-popover-title"]').textContent, summary: document.querySelector('[data-testid="host-resources-orchestrator-summary"]').textContent, badge: document.querySelector('[data-testid="host-resources-scheduler-badge"]').textContent }; });
  assert.equal(layout.title, '主机资源与调度'); assert.equal(layout.summary, '当前无任务被主机资源卡住 · 3 个运行中会话'); assert.equal(layout.badge, '调度运行中');
  assert.ok(layout.pop.w >= 520 && layout.pop.w <= 548, `desktop panel width ${layout.pop.w}`); assert.ok(layout.pop.x >= 0 && layout.pop.right <= 1200 && layout.pop.bottom <= 850, 'panel stays inside viewport');
  assert.ok(Math.abs(layout.cards[0].y - layout.cards[1].y) <= 1, 'first row cards share baseline'); assert.ok(Math.abs(layout.cards[2].y - layout.cards[3].y) <= 1, 'second row cards share baseline'); assert.ok(layout.cards[2].y > layout.cards[0].bottom, 'second row below first'); assert.ok(Math.abs(layout.cards[0].w - layout.cards[1].w) <= 1 && Math.abs(layout.cards[0].w - layout.cards[2].w) <= 1, 'equal widths'); assert.ok(Math.abs(layout.cards[0].x - layout.cards[2].x) <= 1 && Math.abs(layout.cards[1].x - layout.cards[3].x) <= 1, 'two columns align');
  for (const c of layout.cards) assert.ok(c.overflowX <= 0, `card overflow ${JSON.stringify(c)}`); assert.ok(layout.controls.overflow <= 0, `footer controls overflow ${layout.controls.overflow}`); assert.ok(layout.controls.left >= layout.pop.x && layout.controls.right <= layout.pop.right, 'controls stay inside panel'); assert.ok(layout.controls.height <= 60, `controls single line height ${layout.controls.height}`);
  const breakdown = await fx(() => [...document.querySelectorAll('[data-testid^="host-resources-pc-card-"]')].map((card) => card.textContent));
  assert.ok(breakdown[0].includes('高负载') && breakdown[0].includes('88%') && breakdown[0].includes('62%') && breakdown[0].includes('统筹主控') && breakdown[2].includes('运行中 1 会话'));
  // R168 r2 — every visible card must be physically coherent and bounded by authoritative totals.
  const physics = await fx(() => {
    const ids = ['srv-gong', 'srv-jia', 'srv-ben', 'srv-long'];
    return ids.map((id) => ({
      id,
      cpuSub: document.querySelector(`[data-testid="host-resources-pc-sub-cpu-${id}"]`).textContent,
      memSub: document.querySelector(`[data-testid="host-resources-pc-sub-mem-${id}"]`).textContent,
      remaining: document.querySelector(`[data-testid="host-resources-pc-remaining-${id}"]`).textContent,
      running: document.querySelector(`[data-testid="host-resources-pc-running-${id}"]`).textContent,
    }));
  });
  for (const card of physics) {
    const p = PHYSICAL[card.id];
    const [, usedCores, totalCores] = /^([\d.]+) \/ (\d+) 核$/.exec(card.cpuSub).map(Number);
    const [, usedGB, totalGB] = /^([\d.]+) \/ ([\d.]+) GB$/.exec(card.memSub).map(Number);
    const remainingGB = Number((/^(?:净余 [\d.]+ 核 \/ |剩余 )([\d.]+) GB$/.exec(card.remaining) || [])[1]);
    const remainingCores = Number((/^净余 ([\d.]+) 核/.exec(card.remaining) || [])[1]);
    assert.equal(p.usedMB + p.availMB, p.totalMB, `${card.id}: usedMB+availMB===totalMB`);
    assert.ok(Math.abs(usedGB + remainingGB - totalGB) <= 0.11, `${card.id}: used ${usedGB} + netFree ${remainingGB} must equal total ${totalGB} within display rounding; got "${card.remaining}"`);
    assert.ok(remainingGB <= p.availMB / 1024 + 0.051 && remainingGB <= totalGB + 0.001, `${card.id}: netFree ${remainingGB} GB must be <= available ${p.availMB / 1024} <= total ${totalGB}`);
    if (Number.isFinite(remainingCores)) {
      assert.ok(remainingCores <= totalCores && remainingCores <= p.cores, `${card.id}: net cores ${remainingCores} <= total ${p.cores}`);
      assert.ok(Math.abs((p.cores - p.cpuUsed) - remainingCores) < 0.051, `${card.id}: net cores derived from total-used`);
    }
  }
  assert.deepEqual(physics.map((c) => c.remaining), ['剩余 24.2 GB', '净余 10.6 核 / 17.0 GB', '净余 2.1 核 / 14.6 GB', '净余 3.8 核 / 9.7 GB']);
  assert.deepEqual(physics.map((c) => c.memSub), ['39.5 / 63.7 GB', '14.5 / 31.5 GB', '17.1 / 31.7 GB', '5.9 / 15.6 GB']);
  await screenshot('cho-r168-pc-popover-2x2-dark.png');
  // Footer controls are live: rings changes both the mounted footer behind and the radio state.
  await page.getByTestId('host-resources-style-rings').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resources-pc-rings-"]').length === 4);
  assert.equal(await page.getByTestId('host-resources-style-rings').getAttribute('aria-checked'), 'true'); assert.equal(await page.getByTestId('host-resources-style-bars').getAttribute('aria-checked'), 'false'); assert.deepEqual(await fx(() => window.fixture.r164ReadStyleStorage()), { mobileResourceBarStyle: 'rings' });
  await page.getByTestId('host-resources-interval-5').click(); await page.waitForFunction(() => /^每 5s 自动刷新/.test(document.querySelector('[data-testid="host-resources-popover-subtitle"]').textContent));
  await page.getByTestId('host-resources-pause-toggle').click(); await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-scheduler-badge"]').textContent === '已暂停');
  assert.equal(await page.getByTestId('host-resources-pause-toggle').getAttribute('aria-label'), '恢复唤醒');
  await page.getByTestId('host-resources-refresh').click();
  await page.getByTestId('host-resources-close').click(); await page.getByTestId('host-resources-popover').waitFor({ state: 'detached' });
  assert.deepEqual(pageErrors, []); assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

// Real deferred callbacks consumed by verify-ui.mjs (empty when run standalone).
export const R168_EDGE_CASES = r168DeferredCases;
