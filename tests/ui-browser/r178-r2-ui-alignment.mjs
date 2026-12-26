/** R178 r2 — real Edge pixel/layout evidence for official Paseo 0.22.4 quota-row alignment. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchHeadlessChromium } from './launch-chromium.mjs';

const r178DeferredCases = [];
const r178Deferred = process.env.CHO_R178_R2_VERIFY_HOST === '1';
function r178Test(name, fn) {
  if (r178Deferred) r178DeferredCases.push([name, fn]);
  else test(name, fn);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const hostFile = join(repoRoot, 'tests', 'ui-browser', 'browser-host.jsx');
const bundle = await build({
  entryPoints: [join(repoRoot, 'tests', 'ui-browser', 'fixture.jsx')],
  bundle: true,
  write: false,
  format: 'iife',
  sourcemap: 'inline',
  plugins: [{
    name: 'browser-host',
    setup(builder) {
      builder.onResolve({ filter: /^(browser-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'browser-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'browser-test' }, () => ({ contents: readFileSync(hostFile, 'utf8'), loader: 'jsx', resolveDir: repoRoot }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;height:100%}body{font:14px system-ui;color:#1a1a1e;background:#fff}#root{height:100vh}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>`;
const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const browser = await launchHeadlessChromium();
const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
page.setDefaultTimeout(15000);
const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message));
page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
await page.goto(`http://127.0.0.1:${server.address().port}`);
async function closeR178R2Browser() {
  const kill = () => browser.process()?.kill('SIGKILL');
  try { await Promise.race([browser.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('browser close timeout')), 5000))]); } catch { try { kill(); } catch { /* gone */ } }
  server.closeAllConnections?.();
  try { await Promise.race([new Promise((ok) => server.close(ok)), new Promise((_, reject) => setTimeout(() => reject(new Error('server close timeout')), 5000))]); } catch { /* best effort */ }
}
if (!r178Deferred) after(closeR178R2Browser);
const fx = (fn, arg) => page.evaluate(fn, arg);

const HOSTS = [
  { serverId: 'srv-gong', label: '公司-pc', status: 'online' },
  { serverId: 'srv-jia', label: '家里-pc', status: 'online' },
  { serverId: 'srv-ben', label: '公司-笔记本', status: 'online' },
  { serverId: 'srv-long', label: '公司-pc-cage', status: 'online' },
];
const PHYSICAL = {
  'srv-gong': { cpu: 88, mem: 62, cores: 8, cpuUsed: 7.0, totalMB: 65229, usedMB: 40448, availMB: 24781, running: 2, statusText: '高负载', statusTone: 'busy' },
  'srv-jia': { cpu: 12, mem: 46, cores: 12, cpuUsed: 1.4, totalMB: 32256, usedMB: 14848, availMB: 17408, running: 0, statusText: '可承接', statusTone: 'ok' },
  'srv-ben': { cpu: 74, mem: 54, cores: 8, cpuUsed: 5.9, totalMB: 32461, usedMB: 17510, availMB: 14951, running: 1, statusText: '巡航中', statusTone: 'cool' },
  'srv-long': { cpu: 16, mem: 38, cores: 4, cpuUsed: 0.6, totalMB: 15974, usedMB: 6042, availMB: 9932, running: 0, statusText: '主控机', statusTone: 'controller' },
};
const SNAPSHOTS = Object.fromEntries(HOSTS.map(({ serverId }) => {
  const p = PHYSICAL[serverId];
  return [serverId, {
    serverId, hostname: `${serverId}-host`, platform: 'win32', cpuCores: p.cores,
    cpuUsageRatio: p.cpu / 100, cpuUsedCores: p.cpuUsed, cpuPercent: p.cpu, cpuReady: true,
    totalMemMB: p.totalMB, availMemMB: p.availMB, usedMemMB: p.usedMB, memUsageRatio: p.usedMB / p.totalMB,
    memPercent: p.mem, containerCapped: false, capacityState: p.mem >= 85 ? 'full' : p.mem >= 65 ? 'cruise' : 'open', sampledAt: Date.now(),
  }];
}));
function controllerView() {
  return {
    version: 1, role: 'controller', generatedAt: new Date().toISOString(), doorbellPaused: false,
    summaryLine: '当前无任务被主机资源卡住 · 暂无运行中会话', hosts: [], doorbells: [],
  };
}

async function mountDesktop(width, options = {}) {
  await page.setViewportSize({ width: options.viewportWidth ?? Math.max(width + 60, 1200), height: options.height ?? 850 });
  await fx(async (input) => { await window.fixture.mountHostResources(input); }, {
    mobile: false, compact: false, themeName: 'dark', hosts: HOSTS, snapshots: SNAPSHOTS,
    sidebarWidth: width, views: { 'srv-ben': controllerView() }, ...options,
  });
  await page.getByTestId('host-resources-summary').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resources-pc-chip-"]').length === 4);
  await page.waitForTimeout(120);
}

async function mountMobile(width, options = {}) {
  await page.setViewportSize({ width, height: options.height ?? 844 });
  await fx(async (input) => { await window.fixture.mountHostResources(input); }, {
    mobile: true, compact: true, themeName: 'light', hosts: HOSTS, snapshots: SNAPSHOTS,
    views: { 'srv-ben': controllerView() }, showTopSlot: true, ...options,
  });
  await page.getByTestId('host-resource-summary').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resource-bars-"]').length === 4);
  await page.waitForTimeout(120);
}

/** Faithful official footerRows + UsageSidebarItem.trigger simulation (Paseo 0.22.4 bundle values). */
async function injectOfficialQuotaRows(mode) {
  await fx((mode) => {
    if (document.querySelector(`[data-r178-quota="${mode}"]`)) return;
    const originalQuota = document.querySelector('[data-r144-quota]');
    if (originalQuota) originalQuota.style.display = 'none';
    const wrap = document.createElement('div');
    wrap.dataset.r178Quota = mode;
    wrap.style.cssText = mode === 'desktop'
      ? 'box-sizing:border-box;flex-shrink:0;padding:6px 8px;display:flex;flex-direction:column;gap:2px;'
      : 'box-sizing:border-box;flex-shrink:0;padding:4px 8px 6px;display:flex;flex-direction:column;';
    const trigger = (label, primary) => {
      const row = document.createElement('div');
      row.dataset.r178UsageTrigger = primary ? mode : '';
      row.style.cssText = mode === 'desktop'
        ? 'box-sizing:border-box;width:100%;min-height:28px;display:flex;flex-direction:row;align-items:center;gap:8px;padding:4px 8px;border-radius:12px;'
        : 'box-sizing:border-box;width:100%;min-height:44px;display:flex;flex-direction:row;align-items:center;gap:8px;padding:4px 8px;border-radius:12px;';
      const icon = document.createElement('span');
      icon.dataset.r178UsageIcon = primary ? mode : '';
      icon.style.cssText = 'display:inline-block;width:14px;height:14px;flex-shrink:0;border-radius:3px;background:#71717a;';
      const text = document.createElement('span');
      text.textContent = label;
      text.style.cssText = 'font-size:12px;line-height:16px;color:#a1a1aa;white-space:nowrap;';
      row.append(icon, text);
      return row;
    };
    if (mode === 'desktop') {
      wrap.append(trigger('5h 额度', true), trigger('周额度', false));
      const section = document.querySelector('[data-r144-section="footer"]');
      section.parentElement.insertBefore(wrap, section);
    } else {
      wrap.append(trigger('Usage', true));
      const slot = document.querySelector('[data-r164-slot="mobile-top"]');
      slot.parentElement.insertBefore(wrap, slot);
    }
  }, mode);
}

const rectFn = `(el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; }`;

r178Test('R178 r2 real Edge PC footer: exact 28px trigger aligns first chip with official UsageSidebarItem content at 260/318/320/360', async () => {
  for (const width of [260, 318, 320, 360]) {
    pageErrors.length = 0;
    consoleErrors.length = 0;
    await mountDesktop(width);
    await injectOfficialQuotaRows('desktop');
    const m = await fx(new Function('width', `
      const rect = ${rectFn};
      const q = (id) => document.querySelector('[data-testid="' + id + '"]');
      const bar = q('host-resources-bar');
      const summary = q('host-resources-summary');
      const chips = [...document.querySelectorAll('[data-testid^="host-resources-pc-chip-"]')];
      const names = [...document.querySelectorAll('[data-testid^="host-resources-pc-name-"]')];
      const trigger = document.querySelector('[data-r178-usage-trigger="desktop"]');
      const icon = document.querySelector('[data-r178-usage-icon="desktop"]');
      const b = getComputedStyle(bar);
      const s = getComputedStyle(summary);
      return {
        width,
        bar: { ...rect(bar), paddingLeft: b.paddingLeft, paddingRight: b.paddingRight, paddingTop: b.paddingTop, paddingBottom: b.paddingBottom, marginTop: b.marginTop, marginBottom: b.marginBottom, borderTopWidth: b.borderTopWidth, borderBottomWidth: b.borderBottomWidth, overflow: b.overflow, scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth },
        summary: { ...rect(summary), paddingLeft: s.paddingLeft, paddingRight: s.paddingRight, paddingTop: s.paddingTop, paddingBottom: s.paddingBottom, justifyContent: s.justifyContent, alignItems: s.alignItems, heightCss: s.height, minHeightCss: s.minHeight, maxHeightCss: s.maxHeight, marginTop: s.marginTop, marginBottom: s.marginBottom, scrollWidth: summary.scrollWidth, clientWidth: summary.clientWidth },
        chips: chips.map((el) => { const c = getComputedStyle(el); return { ...rect(el), flexGrow: c.flexGrow, flexShrink: c.flexShrink, flexBasis: c.flexBasis, justifyContent: c.justifyContent, alignItems: c.alignItems, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }; }),
        names: names.map((el) => ({ ...rect(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth })),
        quota: { trigger: rect(trigger), icon: rect(icon), wrapper: rect(document.querySelector('[data-r178-quota="desktop"]')) },
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    `), width);
    const tag = `PC ${width}px`;
    assert.ok(Math.abs(m.bar.height - 28) <= 0.5, `${tag}: resource row height must be exact 28px, got ${m.bar.height}`);
    assert.ok(Math.abs(m.summary.height - 28) <= 0.5, `${tag}: trigger box height must be exact 28px, got ${m.summary.height}`);
    assert.equal(m.summary.minHeightCss, '28px');
    assert.equal(m.summary.heightCss, '28px');
    assert.equal(m.summary.paddingLeft, '8px');
    assert.equal(m.summary.paddingRight, '8px');
    assert.equal(m.summary.paddingTop, '4px');
    assert.equal(m.summary.paddingBottom, '4px');
    assert.equal(m.summary.justifyContent, 'space-between');
    assert.equal(m.summary.alignItems, 'center');
    assert.equal(m.summary.marginTop, '0px');
    assert.equal(m.summary.marginBottom, '0px');
    assert.equal(m.bar.marginTop, '0px');
    assert.equal(m.bar.marginBottom, '0px');
    assert.equal(m.bar.borderTopWidth, '0px');
    assert.equal(m.bar.borderBottomWidth, '0px');
    assert.equal(m.bar.paddingTop, '0px');
    assert.equal(m.bar.paddingBottom, '0px');
    assert.equal(m.chips.length, 4);
    assert.equal(m.names.length, 4);
    const expectedLeft = m.bar.left + 8;
    assert.ok(Math.abs(m.chips[0].left - expectedLeft) <= 0.75, `${tag}: first chip must start at the 8px inner padding line ${expectedLeft}, got ${m.chips[0].left}`);
    assert.ok(Math.abs(m.chips[0].left - m.quota.icon.left) <= 1, `${tag}: first chip left ${m.chips[0].left} must align with simulated official UsageSidebarItem content left ${m.quota.icon.left} within 1px`);
    assert.ok(Math.abs((m.quota.icon.left - m.quota.trigger.left) - 8) <= 0.6, `${tag}: official trigger keeps 8px horizontal padding`);
    for (const chip of m.chips) {
      assert.equal(chip.flexGrow, '0');
      assert.equal(chip.flexShrink, '1');
      assert.notEqual(chip.flexBasis, '0px');
      // Chromium serializes the computed flex-start keyword as flow-start.
      assert.ok(['flex-start', 'flow-start'].includes(chip.justifyContent), `${tag}: chip justifyContent must be flex-start, got ${chip.justifyContent}`);
      assert.equal(chip.alignItems, 'center');
      assert.ok(Math.abs(chip.height - 28) <= 0.5, `${tag}: chip height ${chip.height}`);
      assert.ok(chip.left >= m.bar.left - 0.5 && chip.right <= m.bar.right + 0.5, `${tag}: chip escapes bar`);
      assert.ok(chip.scrollWidth <= chip.clientWidth + 1, `${tag}: chip clips ${chip.scrollWidth}/${chip.clientWidth}`);
    }
    const last = m.chips[m.chips.length - 1];
    assert.ok(last.right <= m.bar.right - 8 + 0.75, `${tag}: last chip must respect the 8px right padding, got ${last.right} vs ${m.bar.right - 8}`);
    const gaps = m.chips.slice(1).map((chip, index) => chip.left - m.chips[index].right);
    assert.ok(gaps.every((gap) => gap > 0), `${tag}: chips must not overlap ${gaps}`);
    assert.ok(Math.max(...gaps) - Math.min(...gaps) <= 1, `${tag}: space-between must distribute inter-chip gaps evenly ${gaps}`);
    for (const name of m.names) {
      assert.ok(name.left >= m.bar.left - 0.5 && name.right <= m.bar.right + 0.5, `${tag}: name escapes bar`);
      assert.ok(name.scrollWidth <= name.clientWidth + 1, `${tag}: name clips ${name.scrollWidth}/${name.clientWidth}`);
    }
    assert.ok(m.bar.scrollWidth <= m.bar.clientWidth + 1, `${tag}: bar horizontal overflow ${m.bar.scrollWidth}/${m.bar.clientWidth}`);
    assert.ok(m.summary.scrollWidth <= m.summary.clientWidth + 1, `${tag}: trigger horizontal overflow ${m.summary.scrollWidth}/${m.summary.clientWidth}`);
    assert.ok(m.docOverflow <= 0, `${tag}: document overflow ${m.docOverflow}`);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
    await fx(() => window.fixture.r144Unmount());
  }
});

r178Test('R178 r2 real Edge mobile bar: 44px trigger left-aligns first chip with official touch UsageSidebarItem at 320/375/390', async () => {
  for (const width of [320, 375, 390]) {
    pageErrors.length = 0;
    consoleErrors.length = 0;
    await mountMobile(width);
    await injectOfficialQuotaRows('mobile');
    const m = await fx(new Function('width', `
      const rect = ${rectFn};
      const q = (id) => document.querySelector('[data-testid="' + id + '"]');
      const bar = q('host-resource-bar');
      const summary = q('host-resource-summary');
      const row = q('host-resource-summary-row');
      const chips = [...document.querySelectorAll('[data-testid^="host-resource-chip-"]')].filter((el) => !el.dataset.testid.startsWith('host-resource-chip-name-'));
      const names = [...document.querySelectorAll('[data-testid^="host-resource-chip-name-"]')];
      const trigger = document.querySelector('[data-r178-usage-trigger="mobile"]');
      const icon = document.querySelector('[data-r178-usage-icon="mobile"]');
      const b = getComputedStyle(bar);
      const s = getComputedStyle(summary);
      const r = getComputedStyle(row);
      return {
        width,
        viewportWidth: window.innerWidth,
        bar: { ...rect(bar), paddingLeft: b.paddingLeft, paddingRight: b.paddingRight, paddingTop: b.paddingTop, paddingBottom: b.paddingBottom, scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth },
        summary: { ...rect(summary), paddingLeft: s.paddingLeft, paddingRight: s.paddingRight, paddingTop: s.paddingTop, paddingBottom: s.paddingBottom, justifyContent: s.justifyContent, alignItems: s.alignItems, heightCss: s.height, minHeightCss: s.minHeight, scrollWidth: summary.scrollWidth, clientWidth: summary.clientWidth },
        row: { ...rect(row), flexDirection: r.flexDirection, justifyContent: r.justifyContent, alignItems: r.alignItems, gap: r.gap, scrollWidth: row.scrollWidth, clientWidth: row.clientWidth },
        chips: chips.map((el) => { const c = getComputedStyle(el); return { ...rect(el), flexGrow: c.flexGrow, flexShrink: c.flexShrink, flexBasis: c.flexBasis, justifyContent: c.justifyContent, alignItems: c.alignItems, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }; }),
        names: names.map((el) => ({ ...rect(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth })),
        quota: { trigger: rect(trigger), icon: rect(icon) },
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    `), width);
    const tag = `mobile ${width}px`;
    assert.equal(m.viewportWidth, width);
    assert.equal(m.bar.width, width, `${tag}: top bar spans shell`);
    assert.equal(m.bar.paddingLeft, '8px', `${tag}: outer MobileHostResourceBar starts at paddingHorizontal 8`);
    assert.equal(m.bar.paddingRight, '8px');
    assert.equal(m.summary.paddingLeft, '8px', `${tag}: trigger keeps its own 8px horizontal padding`);
    assert.equal(m.summary.paddingRight, '8px');
    assert.equal(m.summary.paddingTop, '4px');
    assert.equal(m.summary.paddingBottom, '4px');
    assert.equal(m.summary.minHeightCss, '44px', `${tag}: mobile trigger must match official 44px touch row height`);
    assert.ok(Math.abs(m.summary.height - 44) <= 0.6, `${tag}: mobile resource row height must be 44px, got ${m.summary.height}`);
    assert.equal(m.summary.justifyContent, 'space-between');
    assert.equal(m.summary.alignItems, 'center');
    assert.ok(m.summary.height >= 44, `${tag}: comfortable touch row`);
    assert.ok(Math.abs(m.bar.height - (m.summary.height + 1)) <= 0.7, `${tag}: bar adds only the 1px bottom hairline; bar=${m.bar.height} summary=${m.summary.height}`);
    assert.equal(m.row.flexDirection, 'row');
    assert.equal(m.row.alignItems, 'center');
    assert.equal(m.chips.length, 4);
    const expectedLeft = m.bar.left + 16;
    assert.ok(Math.abs(m.chips[0].left - expectedLeft) <= 0.75, `${tag}: first chip must align at 16px (official strip 8 + trigger 8), got ${m.chips[0].left} expected ${expectedLeft}`);
    assert.ok(Math.abs(m.chips[0].left - m.quota.icon.left) <= 1, `${tag}: first chip left ${m.chips[0].left} must align with official mobile UsageSidebarItem content left ${m.quota.icon.left} within 1px`);
    assert.ok(Math.abs(m.quota.icon.left - 16) <= 0.75, `${tag}: simulated official mobile quota content left ${m.quota.icon.left}`);
    for (const chip of m.chips) {
      assert.equal(chip.flexGrow, '0');
      assert.equal(chip.flexShrink, '1');
      assert.notEqual(chip.flexBasis, '0px');
      assert.ok(['flex-start', 'flow-start'].includes(chip.justifyContent), `${tag}: chip justifyContent must be flex-start, got ${chip.justifyContent}`);
      assert.equal(chip.alignItems, 'center');
      assert.ok(chip.left >= expectedLeft - 0.75, `${tag}: chip starts before left inscription line`);
      assert.ok(chip.right <= m.bar.right - 16 + 0.75, `${tag}: chip escapes right inscription line`);
      assert.ok(chip.scrollWidth <= chip.clientWidth + 1, `${tag}: chip clips ${chip.scrollWidth}/${chip.clientWidth}`);
    }
    const gaps = m.chips.slice(1).map((chip, index) => chip.left - m.chips[index].right);
    assert.ok(gaps.every((gap) => gap > 0), `${tag}: chips must not overlap ${gaps}`);
    assert.ok(Math.max(...gaps) - Math.min(...gaps) <= 1.25, `${tag}: space-between distributes chips evenly ${gaps}`);
    for (const name of m.names) {
      assert.ok(name.left >= expectedLeft - 0.75, `${tag}: alias starts before left line`);
      assert.ok(name.right <= m.bar.right - 16 + 0.75, `${tag}: alias escapes right line`);
      assert.ok(name.scrollWidth <= name.clientWidth + 1, `${tag}: alias clips ${name.scrollWidth}/${name.clientWidth}`);
    }
    assert.ok(m.bar.scrollWidth <= m.bar.clientWidth + 0.5, `${tag}: bar horizontal overflow ${m.bar.scrollWidth}/${m.bar.clientWidth}`);
    assert.ok(m.summary.scrollWidth <= m.summary.clientWidth + 0.5, `${tag}: row horizontal overflow ${m.summary.scrollWidth}/${m.summary.clientWidth}`);
    assert.ok(m.row.scrollWidth <= m.row.clientWidth + 0.5, `${tag}: summary-row horizontal overflow ${m.row.scrollWidth}/${m.row.clientWidth}`);
    assert.ok(m.docOverflow <= 0, `${tag}: document overflow ${m.docOverflow}`);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
    await fx(() => window.fixture.r144Unmount());
  }
});

r178Test('R178 r2 real Edge mobile drawer: refresh moves into title bar and style + interval groups share one line at 390/375/320 with zero overflow', async () => {
  pageErrors.length = 0;
  consoleErrors.length = 0;
  await mountMobile(390);
  await page.getByTestId('host-resource-summary').click();
  await page.getByTestId('host-resource-drawer').waitFor({ state: 'visible' });
  await page.getByTestId('host-resource-style-group').waitFor({ state: 'visible' });
  for (const width of [390, 375, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.waitForTimeout(100);
    const m = await fx(new Function('width', `
      const rect = ${rectFn};
      const q = (id) => document.querySelector('[data-testid="' + id + '"]');
      const styleOf = (el, props) => { const c = getComputedStyle(el); const out = {}; for (const prop of props) out[prop] = c[prop]; return out; };
      const drawer = q('host-resource-drawer');
      const title = q('host-resource-drawer-title');
      const header = title.parentElement;
      const headerActions = header.lastElementChild;
      const refresh = q('host-resource-refresh');
      const close = q('host-resource-close');
      const pause = q('host-resource-pause-toggle');
      const footer = q('host-resource-footer');
      const styleGroup = q('host-resource-style-group');
      const intervalGroup = q('host-resource-interval-group');
      const buttonInfo = (el) => ({ rect: rect(el), text: el.textContent.trim(), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, lines: [...el.querySelectorAll('span')].flatMap((span) => [...span.getClientRects()].map((r) => Math.round(r.top))) });
      return {
        width,
        drawer: { ...rect(drawer), scrollWidth: drawer.scrollWidth, clientWidth: drawer.clientWidth },
        header: { ...rect(header), scrollWidth: header.scrollWidth, clientWidth: header.clientWidth, containsRefresh: header.contains(refresh), containsClose: header.contains(close), containsPause: pause ? header.contains(pause) : null, actions: { ...rect(headerActions), scrollWidth: headerActions.scrollWidth, clientWidth: headerActions.clientWidth } },
        refresh: { ...rect(refresh), ariaLabel: refresh.getAttribute('aria-label'), icon: refresh.querySelector('[data-icon]')?.getAttribute('data-icon') ?? null, text: refresh.textContent.trim(), ...styleOf(refresh, ['borderRadius']) },
        close: { ...rect(close), ariaLabel: close.getAttribute('aria-label') },
        pause: pause ? { ...rect(pause), ariaLabel: pause.getAttribute('aria-label') } : null,
        footer: { ...rect(footer), scrollWidth: footer.scrollWidth, clientWidth: footer.clientWidth, containsRefresh: footer.contains(refresh), ...styleOf(footer, ['flexDirection', 'alignItems', 'justifyContent', 'flexWrap', 'gap']) },
        styleGroup: { ...rect(styleGroup), scrollWidth: styleGroup.scrollWidth, clientWidth: styleGroup.clientWidth, role: styleGroup.getAttribute('role'), ariaLabel: styleGroup.getAttribute('aria-label'), ...styleOf(styleGroup, ['flexDirection', 'alignItems', 'flexGrow', 'flexShrink']) },
        intervalGroup: { ...rect(intervalGroup), scrollWidth: intervalGroup.scrollWidth, clientWidth: intervalGroup.clientWidth, ariaLabel: intervalGroup.getAttribute('aria-label'), ...styleOf(intervalGroup, ['flexDirection', 'alignItems', 'flexGrow', 'flexShrink', 'flexWrap']) },
        styleButtons: [q('host-resource-style-bars'), q('host-resource-style-rings')].map(buttonInfo),
        intervalButtons: [...intervalGroup.querySelectorAll('[data-testid^="host-resource-interval-"]')].map(buttonInfo),
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    `), width);
    const tag = `drawer ${width}px`;
    assert.equal(m.drawer.width, width, `${tag}: drawer spans viewport`);
    assert.equal(m.header.containsRefresh, true, `${tag}: manual refresh must live in the title bar`);
    assert.equal(m.header.containsClose, true, `${tag}: close shares the title bar`);
    if (m.pause) assert.equal(m.header.containsPause, true, `${tag}: pause control shares the title bar`);
    assert.equal(m.footer.containsRefresh, false, `${tag}: bottom toolbar must not keep a third refresh button`);
    assert.equal(m.refresh.ariaLabel, '手动刷新');
    assert.ok(m.refresh.width > 0 && m.refresh.height > 0, `${tag}: refresh visible ${JSON.stringify(m.refresh)}`);
    assert.ok(Math.abs((m.refresh.top + m.refresh.bottom) / 2 - (m.close.top + m.close.bottom) / 2) <= 1, `${tag}: refresh and close share one row`);
    if (m.pause) assert.ok(Math.abs((m.refresh.top + m.refresh.bottom) / 2 - (m.pause.top + m.pause.bottom) / 2) <= 1, `${tag}: refresh, pause and close share one row`);
    assert.ok(m.header.scrollWidth <= m.header.clientWidth + 0.5, `${tag}: header horizontal overflow ${m.header.scrollWidth}/${m.header.clientWidth}`);
    assert.ok(m.header.actions.scrollWidth <= m.header.actions.clientWidth + 0.5, `${tag}: header actions overflow ${m.header.actions.scrollWidth}/${m.header.actions.clientWidth}`);
    assert.ok(m.header.containsRefresh && m.refresh.left >= m.header.left - 0.5 && m.refresh.right <= m.header.right + 0.5, `${tag}: refresh inside header bounds`);
    assert.equal(m.footer.flexDirection, 'row');
    assert.equal(m.footer.alignItems, 'center');
    assert.equal(m.footer.justifyContent, 'space-between');
    assert.equal(m.footer.containsRefresh, false);
    assert.equal(m.styleGroup.role, 'radiogroup');
    assert.equal(m.styleGroup.ariaLabel, '顶栏样式');
    assert.equal(m.intervalGroup.ariaLabel, '刷新间隔');
    assert.equal(m.intervalGroup.flexDirection, 'row');
    assert.ok(Math.abs(m.styleGroup.top - m.intervalGroup.top) <= 0.75, `${tag}: style group top ${m.styleGroup.top} and interval group top ${m.intervalGroup.top} must share one line`);
    assert.ok(Math.abs((m.styleGroup.top + m.styleGroup.bottom) / 2 - (m.intervalGroup.top + m.intervalGroup.bottom) / 2) <= 0.75, `${tag}: style/interval groups vertically centered on one line`);
    assert.ok(m.styleGroup.right <= m.intervalGroup.left + 0.75, `${tag}: style group ${m.styleGroup.right} overlaps interval group ${m.intervalGroup.left}`);
    assert.ok(m.styleGroup.left >= m.footer.left - 0.5 && m.intervalGroup.right <= m.footer.right + 0.5, `${tag}: groups stay inside footer`);
    assert.ok(m.footer.height <= 44, `${tag}: single-line footer height ${m.footer.height}`);
    assert.ok(m.styleGroup.scrollWidth <= m.styleGroup.clientWidth + 0.5, `${tag}: style group overflow ${m.styleGroup.scrollWidth}/${m.styleGroup.clientWidth}`);
    assert.ok(m.intervalGroup.scrollWidth <= m.intervalGroup.clientWidth + 0.5, `${tag}: interval group overflow ${m.intervalGroup.scrollWidth}/${m.intervalGroup.clientWidth}`);
    assert.equal(m.styleButtons.length, 2);
    assert.equal(m.intervalButtons.length, 4);
    assert.deepEqual(m.styleButtons.map((b) => b.text), ['双竖立柱', '双同心圆环']);
    assert.deepEqual(m.intervalButtons.map((b) => b.text), ['5s', '10s', '15s', '30s']);
    for (const button of [...m.styleButtons, ...m.intervalButtons]) {
      assert.ok(button.rect.width > 0 && button.rect.height >= 30, `${tag}: button ${button.text} too small ${JSON.stringify(button.rect)}`);
      assert.ok(button.rect.left >= m.footer.left - 0.5 && button.rect.right <= m.footer.right + 0.5, `${tag}: button ${button.text} escapes footer`);
      assert.ok(button.rect.top >= m.footer.top - 0.5 && button.rect.bottom <= m.footer.bottom + 0.5, `${tag}: button ${button.text} vertically escapes footer`);
      assert.ok(button.rect.left >= m.styleGroup.left - 0.5 || button.rect.right <= m.intervalGroup.right + 0.5, `${tag}: button ${button.text} outside groups`);
      assert.ok(button.scrollWidth <= button.clientWidth + 0.5, `${tag}: button ${button.text} clips ${button.scrollWidth}/${button.clientWidth}`);
      if (button.lines.length > 0) assert.ok(Math.max(...button.lines) - Math.min(...button.lines) <= 1, `${tag}: button ${button.text} text wraps`);
    }
    for (let i = 1; i < m.styleButtons.length; i += 1) assert.ok(m.styleButtons[i].rect.left >= m.styleButtons[i - 1].rect.right - 0.5, `${tag}: style buttons overlap`);
    for (let i = 1; i < m.intervalButtons.length; i += 1) assert.ok(m.intervalButtons[i].rect.left >= m.intervalButtons[i - 1].rect.right - 0.5, `${tag}: interval buttons overlap`);
    for (const button of m.intervalButtons) assert.ok(Math.abs(button.rect.top - m.intervalButtons[0].rect.top) <= 0.75, `${tag}: interval buttons not on one row`);
    assert.ok(m.footer.scrollWidth <= m.footer.clientWidth + 0.5, `${tag}: footer horizontal overflow ${m.footer.scrollWidth}/${m.footer.clientWidth}`);
    assert.ok(m.drawer.scrollWidth <= m.drawer.clientWidth + 0.5, `${tag}: drawer horizontal overflow ${m.drawer.scrollWidth}/${m.drawer.clientWidth}`);
    assert.ok(m.docOverflow <= 0, `${tag}: document overflow ${m.docOverflow}`);
  }
  // Real clicks at 390px: refresh in title bar, style radios and interval buttons all remain live.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(100);
  assert.equal(await page.getByTestId('host-resource-interval-10').getAttribute('aria-selected'), 'true');
  await page.getByTestId('host-resource-style-rings').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resource-rings-"]').length === 4);
  assert.equal(await page.getByTestId('host-resource-style-rings').getAttribute('aria-checked'), 'true');
  await page.getByTestId('host-resource-interval-30').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resource-interval-30"]')?.getAttribute('aria-selected') === 'true');
  await page.getByTestId('host-resource-refresh').click();
  await page.getByTestId('host-resource-close').click();
  await page.getByTestId('host-resource-drawer').waitFor({ state: 'detached' });
  assert.equal(await page.getByTestId('host-resource-summary').count(), 1);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

r178Test('R178 r2 real Edge PC popover: 顶栏样式 + 刷新间隔 share one row at 540/500/420 and wrap safely at 320 with zero overflow', async () => {
  pageErrors.length = 0;
  consoleErrors.length = 0;
  for (const scenario of [
    { name: 'panel 540', viewport: 1200, panel: 540 },
    { name: 'panel 500', viewport: 502, panel: 500 },
    { name: 'panel 420', viewport: 422, panel: 420 },
  ]) {
    await mountDesktop(318, { viewportWidth: scenario.viewport, height: 850 });
    await page.getByTestId('host-resources-summary').click();
    await page.getByTestId('host-resources-popover').waitFor({ state: 'visible' });
    await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="host-resources-pc-controls"]')));
    const m = await fx(new Function('name', `
      const rect = ${rectFn};
      const q = (id) => document.querySelector('[data-testid="' + id + '"]');
      const pop = q('host-resources-popover');
      const controls = q('host-resources-pc-controls');
      const styleSwitch = q('host-resources-style-switch');
      const intervalSwitch = q('host-resources-interval-switch');
      const refresh = q('host-resources-refresh');
      const label = [...controls.querySelectorAll('span')].find((el) => el.textContent.trim() === '顶栏样式' || el.textContent.trim() === '样式');
      return {
        name,
        pop: { ...rect(pop), scrollWidth: pop.scrollWidth, clientWidth: pop.clientWidth },
        controls: { ...rect(controls), scrollWidth: controls.scrollWidth, clientWidth: controls.clientWidth, text: controls.textContent, flexDirection: getComputedStyle(controls).flexDirection, flexWrap: getComputedStyle(controls).flexWrap, alignItems: getComputedStyle(controls).alignItems },
        styleSwitch: { ...rect(styleSwitch), ariaLabel: styleSwitch.getAttribute('aria-label'), role: styleSwitch.getAttribute('role') },
        intervalSwitch: { ...rect(intervalSwitch), ariaLabel: intervalSwitch.getAttribute('aria-label') },
        refresh: { ...rect(refresh), ariaLabel: refresh.getAttribute('aria-label') },
        labelText: label?.textContent.trim() ?? null,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    `), scenario.name);
    const tag = scenario.name;
    assert.ok(Math.abs(m.pop.width - scenario.panel) <= 1, `${tag}: expected panel width ${scenario.panel}, got ${m.pop.width}`);
    assert.equal(m.controls.flexDirection, 'row');
    assert.equal(m.controls.alignItems, 'center');
    assert.equal(m.labelText, '顶栏样式', `${tag}: PC footer keeps clean 顶栏样式 label`);
    assert.equal(m.styleSwitch.role, 'radiogroup');
    assert.equal(m.styleSwitch.ariaLabel, '资源条样式（PC 与移动端同步）');
    assert.equal(m.intervalSwitch.ariaLabel, '刷新间隔');
    assert.ok(m.styleSwitch.left >= m.controls.left - 0.5 && m.refresh.right <= m.controls.right + 0.5, `${tag}: controls stay inside footer`);
    assert.ok(Math.abs((m.styleSwitch.top + m.styleSwitch.bottom) / 2 - (m.intervalSwitch.top + m.intervalSwitch.bottom) / 2) <= 1, `${tag}: style switch and interval switch must share one row, tops=${m.styleSwitch.top}/${m.intervalSwitch.top}`);
    assert.ok(Math.abs((m.intervalSwitch.top + m.intervalSwitch.bottom) / 2 - (m.refresh.top + m.refresh.bottom) / 2) <= 1, `${tag}: refresh shares the same footer row`);
    assert.ok(m.styleSwitch.right <= m.intervalSwitch.left + 0.75, `${tag}: style switch overlaps interval switch`);
    assert.ok(m.intervalSwitch.right <= m.refresh.left + 0.75, `${tag}: interval switch overlaps refresh`);
    assert.ok(m.controls.height <= 60, `${tag}: single-line controls height ${m.controls.height}`);
    assert.ok(m.controls.scrollWidth <= m.controls.clientWidth + 0.5, `${tag}: controls horizontal overflow ${m.controls.scrollWidth}/${m.controls.clientWidth}`);
    assert.ok(m.pop.scrollWidth <= m.pop.clientWidth + 0.5, `${tag}: popover horizontal overflow ${m.pop.scrollWidth}/${m.pop.clientWidth}`);
    assert.ok(m.docOverflow <= 0, `${tag}: document overflow ${m.docOverflow}`);
    assert.ok(m.controls.text.includes('竖柱') && m.controls.text.includes('圆环'));
    for (const text of ['5s', '10s', '15s', '30s', '手动刷新']) assert.ok(m.controls.text.includes(text), `${tag}: missing ${text}`);
    await fx(() => window.fixture.r144Unmount());
  }
  // 320px extreme narrow: safe wrap allowed, zero overflow, no overlapping controls, all still clickable.
  await mountDesktop(318, { viewportWidth: 320, height: 850 });
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-popover').waitFor({ state: 'visible' });
  await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="host-resources-pc-controls"]')));
  const narrow = await fx(() => {
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const q = (id) => document.querySelector(`[data-testid="${id}"]`);
    const pop = q('host-resources-popover');
    const controls = q('host-resources-pc-controls');
    const ids = ['host-resources-style-bars', 'host-resources-style-rings', 'host-resources-interval-5', 'host-resources-interval-10', 'host-resources-interval-15', 'host-resources-interval-30', 'host-resources-refresh'];
    const boxes = ids.map((id) => ({ id, ...rect(q(id)), scrollWidth: q(id).scrollWidth, clientWidth: q(id).clientWidth }));
    return {
      pop: { ...rect(pop), scrollWidth: pop.scrollWidth, clientWidth: pop.clientWidth },
      controls: { ...rect(controls), scrollWidth: controls.scrollWidth, clientWidth: controls.clientWidth, flexWrap: getComputedStyle(controls).flexWrap },
      boxes,
      styleSwitch: rect(q('host-resources-style-switch')),
      intervalSwitch: rect(q('host-resources-interval-switch')),
      refresh: rect(q('host-resources-refresh')),
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  assert.equal(narrow.controls.flexWrap, 'wrap');
  assert.ok(narrow.pop.width <= 320 && narrow.pop.width >= 316, `320px: panel width ${narrow.pop.width}`);
  assert.ok(narrow.pop.scrollWidth <= narrow.pop.clientWidth + 0.5, `320px: popover overflow ${narrow.pop.scrollWidth}/${narrow.pop.clientWidth}`);
  assert.ok(narrow.controls.scrollWidth <= narrow.controls.clientWidth + 0.5, `320px: controls overflow ${narrow.controls.scrollWidth}/${narrow.controls.clientWidth}`);
  assert.ok(narrow.docOverflow <= 0, `320px: document overflow ${narrow.docOverflow}`);
  for (const box of narrow.boxes) {
    assert.ok(box.width > 0 && box.height > 0, `320px: ${box.id} has real pixels`);
    assert.ok(box.left >= narrow.controls.left - 0.5 && box.right <= narrow.controls.right + 0.5, `320px: ${box.id} escapes controls`);
    assert.ok(box.top >= narrow.controls.top - 0.5 && box.bottom <= narrow.controls.bottom + 0.5, `320px: ${box.id} vertically escapes controls`);
    assert.ok(box.scrollWidth <= box.clientWidth + 0.5, `320px: ${box.id} clips ${box.scrollWidth}/${box.clientWidth}`);
  }
  const groups = [narrow.styleSwitch, narrow.intervalSwitch, narrow.refresh];
  for (let i = 0; i < groups.length; i += 1) for (let j = i + 1; j < groups.length; j += 1) {
    const a = groups[i]; const b = groups[j];
    const overlap = a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    assert.equal(overlap, false, `320px: control groups ${i}/${j} overlap ${JSON.stringify([a, b])}`);
  }
  // At the standard 420px panel all controls are live with real clicks.
  await fx(() => window.fixture.r144Unmount());
  await mountDesktop(318, { viewportWidth: 422, height: 850 });
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-popover').waitFor({ state: 'visible' });
  await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="host-resources-style-rings"]')));
  await page.getByTestId('host-resources-style-rings').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-style-rings"]')?.getAttribute('aria-checked') === 'true');
  await page.getByTestId('host-resources-interval-5').click();
  await page.waitForFunction(() => /^每 5s 自动刷新/.test(document.querySelector('[data-testid="host-resources-popover-subtitle"]')?.textContent ?? ''));
  await page.getByTestId('host-resources-refresh').click();
  await page.getByTestId('host-resources-close').click();
  await page.getByTestId('host-resources-popover').waitFor({ state: 'detached' });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

export const R178_R2_EDGE_CASES = r178DeferredCases;
export { closeR178R2Browser };
