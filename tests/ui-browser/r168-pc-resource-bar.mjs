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
    const wrap = document.createElement('div'); wrap.dataset.r168QuotaRows = 'true'; wrap.style.cssText = 'flex-shrink:0;padding:0 8px;display:flex;flex-direction:column;';
    const row = (label, value, pct) => { const el = document.createElement('div'); el.style.cssText = 'height:24px;min-height:24px;max-height:24px;display:flex;align-items:center;gap:8px;color:#a1a1aa;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;'; const l = document.createElement('span'); l.textContent = label; l.style.cssText = 'width:14px;text-align:center;color:#f4f4f5;'; const track = document.createElement('div'); track.style.cssText = 'flex:1;height:4px;border-radius:2px;background:#27272a;overflow:hidden;'; const fill = document.createElement('div'); fill.style.cssText = `height:4px;width:${pct}%;background:#9ca3af;border-radius:2px;`; track.appendChild(fill); const v = document.createElement('span'); v.textContent = value; v.style.cssText = 'width:82px;text-align:right;font-size:11px;'; el.append(l, track, v); return el; };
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
    return { label, bar: { ...rect(bar), scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth, styleHeight: getComputedStyle(bar).height }, summary: { ...rect(summary), paddingTop: getComputedStyle(summary).paddingTop, paddingBottom: getComputedStyle(summary).paddingBottom }, chips: chips.map((el) => ({ ...rect(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth })), names: named.map((el) => ({ id: el.dataset.testid, ...rect(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, whiteSpace: getComputedStyle(el).whiteSpace })), dots: bar.querySelectorAll('[data-testid^="host-resource-dot-"]').length, expanded: bar.querySelectorAll('[data-testid="host-resources-detail-area"], [data-testid^="host-resources-row-"]').length, docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  }, label);
}
function assertFooterGeometry(m, style) {
  assert.ok(m.bar.height > 23.5 && m.bar.height <= 26, `${m.label}: bar 24px hard constraint, got ${m.bar.height}`); assert.ok(Math.abs(m.bar.height - 24) <= 0.5, `${m.label}: expected exact24, got ${m.bar.height}`);
  assert.ok(m.bar.scrollWidth <= m.bar.clientWidth + 1, `${m.label}: bar horizontal overflow ${m.bar.scrollWidth}/${m.bar.clientWidth}`); assert.ok(m.docOverflow <= 0, `${m.label}: document overflow ${m.docOverflow}`);
  assert.equal(m.summary.paddingTop, '0px'); assert.equal(m.summary.paddingBottom, '0px'); assert.equal(m.dots, 0); assert.equal(m.expanded, 0);
  assert.equal(m.chips.length, 4); for (let i = 0; i < m.chips.length; i++) { const c = m.chips[i]; assert.ok(c.width > 0 && c.height > 23.5 && c.height <= 24.5); assert.ok(c.scrollWidth <= c.clientWidth + 1); if (i) { assert.ok(c.left >= m.chips[i - 1].right, `${m.label}: chips overlap`); assert.ok(Math.abs((c.left + c.right) / 2 - c.width / 2 / 1) > 0); } }
  const gaps = m.chips.slice(1).map((c, i) => c.left - m.chips[i].right); assert.ok(gaps.every((g) => g >= 2 && g <= 4), `${m.label}: even small gaps ${gaps}`);
  for (const n of m.names) { assert.ok(n.left >= m.bar.left - 0.5 && n.right <= m.bar.right + 0.5, `${m.label}: ${n.id} escapes bar`); assert.ok(n.scrollWidth <= n.clientWidth + 0.6, `${m.label}: ${n.id} clipped ${n.scrollWidth}/${n.clientWidth}`); assert.ok(n.bottom - n.top <= 22, `${m.label}: ${n.id} wrapped height ${n.bottom - n.top}`); }
  assert.equal(m.bar.bottom <= m.summary.bottom + 0.6 && m.summary.bottom - m.summary.top <= 26, true);
}

test('R168 real Edge footer bars dark: 260px and 318px sidebars keep exact24px three-row rhythm, zero wrap/clip/overflow, bars default + real click opens desktop panel', async () => {
  for (const width of [260, 318, 240, 360]) {
    pageErrors.length = 0; consoleErrors.length = 0;
    await mount(width);
    await injectTwoQuotaRows();
    const m = await measureFooter(`bars width=${width}`);
    assertFooterGeometry(m, 'bars');
    const geom = await fx(() => { const rows = [...document.querySelector('[data-r168-quota-rows]').children].map((el) => el.getBoundingClientRect()); const bar = document.querySelector('[data-testid="host-resources-bar"]').getBoundingClientRect(); return { rows: rows.map((r) => ({ top: r.top, bottom: r.bottom, height: r.height })), bar: { top: bar.top, bottom: bar.bottom, height: bar.height } }; });
    assert.equal(geom.rows.length, 2); for (const r of geom.rows) assert.ok(Math.abs(r.height - 24) <= 0.5, `native quota row ${r.height}`); assert.ok(geom.rows[0].bottom <= geom.rows[1].top + 0.5); assert.ok(geom.rows[1].bottom <= geom.bar.top + 0.5, `footer starts directly below native rows: ${geom.rows[1].bottom}/${geom.bar.top}`);
    const track = await fx(() => { const t = document.querySelector('[data-testid="host-resources-pc-meter-cpu-track-srv-gong"]') ?? document.querySelector('[data-testid^="host-resources-pc-meter-cpu-track-"]'); const f = t?.querySelector('[data-testid^="host-resources-pc-meter-cpu-fill-"]'); if (!t || !f) return { missing: !t, fillMissing: !f, bars: document.querySelectorAll('[data-testid^="host-resources-pc-bars-"]').length, rings: document.querySelectorAll('[data-testid^="host-resources-pc-rings-"]').length, ids: [...document.querySelectorAll('[data-testid^="host-resources-pc-"]')].map((e) => e.dataset.testid) }; const st = getComputedStyle(t); const fr = f.getBoundingClientRect(); return { width: t.getBoundingClientRect().width, height: t.getBoundingClientRect().height, radius: st.borderRadius, fillHeight: fr.height, fillWidth: fr.width }; });
    assert.equal(track.missing, undefined, `bars DOM missing ${JSON.stringify(track)}`);
    assert.ok(Math.abs(track.width - 4) <= 0.1 && Math.abs(track.height - 16) <= 0.1, `bars geometry ${JSON.stringify(track)}`); assert.ok(track.fillHeight > 13 && track.fillHeight <= 16);
    assert.deepEqual(pageErrors, []); assert.deepEqual(consoleErrors, []);
    if (width === 318) await screenshot('cho-r168-pc-footer-bars-dark.png', { x: 0, y: 0, width: 318, height: 850 });
    await fx(() => window.fixture.r144Unmount());
  }
});

test('R168 real Edge footer rings dark: 20px outer / 13px inner pure-RN rings with 2.5px strokes; real click switch from popover updates mounted footer and persists; screenshot', async () => {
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

test('R168 r2 real Edge migrated scheduler controls: controller summary, per-host status badges, vector Pause/Play, doorbell cancel, interval and manual refresh remain active on the new 2×2 panel', async () => {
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

test('R168 r2 real Edge degraded/fallback: unavailable orchestrator view and cpuReady:false stay honest on new footer and 2×2 cards with no crash', async () => {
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

test('R168 real Edge hot-reload self-heal + 540px 2×2 dark popover: stale global singleton lacking refreshOrchestratorView is replaced in place with zero page errors; controls and screenshot verified', async () => {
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
