/**
 * verify:ui — real-browser DOM render + real-click E2E gate (dispatch 82-B1, R26 G4).
 *
 * Runs the REAL cross-host-orchestrator settings screen inside the faithful
 * Paseo 0.22.1 PageLayout shell (tests/ui-browser/browser-host.jsx) in headless
 * Chromium/Edge via playwright-core. The useSettings double models the host
 * settings-document contract (loading→ready, schema validation, monotonic
 * revisions, optimistic-concurrency save, visible saving window). Scenarios
 * assert real layout pixels (getBoundingClientRect / clientHeight) and drive
 * real mouse clicks and keyboard input.
 *
 * Run: npm run verify:ui   (node --test tests/ui-browser/verify-ui.mjs)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { describeError } from '../../server/sanitize.ts';
import { formatHostRoleOptionLabel, HOST_ROLE_PROFILES } from '../../shared/scheduler-policy.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const hostFile = join(repoRoot, 'tests', 'ui-browser', 'browser-host.jsx');

const bundle = await build({
  entryPoints: [join(repoRoot, 'tests', 'ui-browser', 'fixture.jsx')],
  bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'browser-host',
    setup(builder) {
      builder.onResolve({ filter: /^(browser-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'browser-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'browser-test' }, () => ({ contents: readFileSync(hostFile, 'utf8'), loader: 'jsx', resolveDir: repoRoot }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;height:100%}body{font:14px system-ui;color:#1a1a1e;background:#fff}#root{height:100vh}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
const browser = await launchHeadlessChromium();
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
page.setDefaultTimeout(15000);
const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message));
page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
await page.goto(`http://127.0.0.1:${server.address().port}`);

after(async () => {
  // S1（派单 137-B，移植 session-workbench SW-01）：有界、故障隔离收尾。browser/server close 的瞬时
  // 竞态（负载下 close 永不 settle / keep-alive 使 server.close 不回调）绝不把门禁 worker 永久挂起，
  // 也绝不吞掉主流程失败。每步 5s 有限超时 + try/catch，失败仅记脱敏诊断。
  const teardownNotes = [];
  const closeWithTimeout = async (label, fn, { ms = 5000, onTimeout } = {}) => {
    let timer;
    let timedOut = false;
    try {
      await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(new Error(`${label} timed out after ${ms}ms`)); }, ms); }),
      ]);
    } catch (err) {
      if (timedOut && onTimeout) { try { onTimeout(); } catch { /* best-effort */ } }
      const detail = String(err instanceof Error ? err.message : err).split(homedir()).join('~');
      teardownNotes.push(`${label}: ${describeError(detail)}`);
    } finally {
      clearTimeout(timer);
    }
  };
  const killBrowser = () => browser.process()?.kill('SIGKILL');
  await closeWithTimeout('browser.close', async () => {
    try {
      await browser.close();
    } catch (err) {
      try { killBrowser(); } catch { /* 进程可能已退出 */ }
      throw err;
    }
  }, { onTimeout: killBrowser });
  server.closeAllConnections?.();
  await closeWithTimeout('server.close', () => new Promise((resolvePromise, reject) => server.close((err) => (err ? reject(err) : resolvePromise()))));
  if (teardownNotes.length > 0) {
    console.warn(`verify:ui teardown diagnostics (main result unaffected): ${teardownNotes.join(' | ').slice(0, 300)}`);
  }
});

const fx = (fn, arg) => page.evaluate(fn, arg);
const rowByLabel = (label) => page.locator(`[data-row-label="${label}"]`);
const actionButton = (rowLabel, actionLabel) => rowByLabel(rowLabel).getByRole('button', { name: actionLabel, exact: true });
const saveButton = () => rowByLabel('保存设置').getByRole('button');
const hostCards = () => page.locator('[data-settings-card]').filter({ has: page.locator('[data-row-label="删除这台主机"]') });
const resetAndMount = async () => {
  await fx(() => { window.fixture.reset(); window.fixture.mount(); });
  await page.getByRole('switch', { name: '启用注入' }).waitFor({ state: 'visible' });
};
const persisted = () => fx(() => {
  const state = window.fixture.persisted();
  return state ? { values: state.values, revision: state.revision, saving: state.saving } : null;
});
const rectOf = (locator) => locator.evaluate((el) => {
  const r = el.getBoundingClientRect();
  return { top: r.top, bottom: r.bottom, height: r.height, width: r.width, viewport: window.innerHeight };
});

test('settings screen renders in the host PageLayout with real pixels and zero nested ScrollView', async () => {
  await resetAndMount();
  const layout = await fx(() => {
    const section = document.querySelector('[data-settings-section]');
    const scroll = document.querySelector('[data-testid="settings-detail-scroll-body"]');
    const r = section.getBoundingClientRect();
    return {
      sectionHeight: r.height,
      nestedScrollViews: section.querySelectorAll('[data-scrollview]').length,
      hostScrollExists: Boolean(scroll),
      hostOverflowY: getComputedStyle(scroll).overflowY,
    };
  });
  assert.ok(layout.sectionHeight > 0, `settings section must have real pixel height: ${JSON.stringify(layout)}`);
  assert.equal(layout.nestedScrollViews, 0, 'the plugin settings screen must not nest a ScrollView (host owns scrolling)');
  assert.equal(layout.hostScrollExists, true);
  assert.equal(layout.hostOverflowY, 'auto');
  // Persisted defaults hydrate into the uncontrolled inputs after ready.
  assert.equal(await page.locator('input[data-settings-input="强制投递等待秒数"]').inputValue(), '120');
  assert.equal(await page.getByRole('switch', { name: '启用子会话结果及时投递' }).getAttribute('aria-checked'), 'true');
  assert.deepEqual(pageErrors, []);
});

test('R178/R178P3 real Edge settings: host role options render the HOST_ROLE_PROFILES alert/admit/stop CPU marks and base+alert memory copy', async () => {
  await resetAndMount();
  const expected = {
    interactive: formatHostRoleOptionLabel('interactive', HOST_ROLE_PROFILES.interactive),
    worker: formatHostRoleOptionLabel('worker', HOST_ROLE_PROFILES.worker),
  };
  assert.equal(expected.interactive, '日常办公机 interactive（CPU 警戒 55% / 准入 70% / 停派 82%，保留 3072 MB + 警戒缓冲 2048 MB）');
  assert.equal(expected.worker, '后台算力机 worker（CPU 警戒 65% / 准入 80% / 停派 90%，保留 2048 MB + 警戒缓冲 2048 MB）');
  const row = rowByLabel('本机角色画像');
  assert.equal(await row.count(), 1, 'the real settings screen renders exactly one host role row');
  const trigger = row.getByRole('button');
  assert.equal(await trigger.getAttribute('aria-label'), `本机角色画像: ${expected.interactive}`);
  await trigger.click();
  const items = row.getByRole('menuitem');
  await items.first().waitFor({ state: 'visible' });
  assert.equal(await items.count(), 2);
  assert.deepEqual(await items.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label'))), [expected.interactive, expected.worker]);
  assert.deepEqual((await items.allTextContents()).map((text) => text.trim()), [expected.interactive, expected.worker]);
  await row.getByRole('menuitem', { name: expected.worker, exact: true }).click();
  await page.waitForFunction((label) => document.querySelector('[data-row-label="本机角色画像"] [role="button"]')?.getAttribute('aria-label') === label, `本机角色画像: ${expected.worker}`);
  assert.equal(await trigger.getAttribute('aria-label'), `本机角色画像: ${expected.worker}`, 'real click selects the worker profile');
  assert.deepEqual(pageErrors, []);
});

test('out-of-range wait seconds map a visible row-level error back to the original row', async () => {
  await resetAndMount();
  const before = await persisted();
  await page.locator('input[data-settings-input="强制投递等待秒数"]').fill('5');
  await saveButton().click();
  const errorText = rowByLabel('强制投递等待秒数').getByRole('alert');
  await errorText.waitFor({ state: 'visible' });
  assert.equal(await errorText.textContent(), '强制投递等待秒数不能小于 10 秒');
  const errorRect = await rectOf(errorText);
  assert.ok(errorRect.height > 0, `row-level error must have real pixel height: ${JSON.stringify(errorRect)}`);
  // The error lives INSIDE the original input's row (row-index mapping).
  const mapped = await fx(() => {
    const row = document.querySelector('[data-row-label="强制投递等待秒数"]');
    return row.contains(document.querySelector('[role="alert"]')) && Boolean(row.querySelector('input[data-settings-input="强制投递等待秒数"]'));
  });
  assert.equal(mapped, true, 'the error must render inside the original row, not a detached banner');
  const after = await persisted();
  assert.equal(after.values.notificationForceWaitSeconds, before.values.notificationForceWaitSeconds, 'invalid save must not persist');
  assert.equal(after.revision, before.revision);
  assert.deepEqual(await fx(() => window.__toastShows), []);
  // The save row's hint surfaces the general error text (it takes precedence
  // over the generic notice), so the user sees WHY nothing was saved.
  assert.ok(await rowByLabel('保存设置').getByText('强制投递等待秒数不能小于 10 秒').isVisible());
  // Correcting the value clears the error and saves for real.
  await page.locator('input[data-settings-input="强制投递等待秒数"]').fill('60');
  await saveButton().click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '已保存，立即生效。'));
  assert.equal((await persisted()).values.notificationForceWaitSeconds, 60);
  assert.equal(await rowByLabel('强制投递等待秒数').getByRole('alert').count(), 0);
});

test('duplicate serverId errors map to the second host row and block saving', async () => {
  await resetAndMount();
  await actionButton('添加目标主机', '添加').click();
  await actionButton('添加目标主机', '添加').click();
  assert.equal(await hostCards().count(), 2);
  const first = hostCards().nth(0);
  const second = hostCards().nth(1);
  await first.locator('input[data-settings-input="名称"]').fill('node-a');
  await first.locator('input[data-settings-input="serverId"]').fill('srv_dup');
  await second.locator('input[data-settings-input="名称"]').fill('node-b');
  await second.locator('input[data-settings-input="serverId"]').fill('srv_dup');
  await saveButton().click();
  const secondError = second.locator('[data-row-label="serverId"]').getByRole('alert');
  await secondError.waitFor({ state: 'visible' });
  assert.equal(await secondError.textContent(), 'serverId "srv_dup" 重复');
  const errorRect = await rectOf(secondError);
  assert.ok(errorRect.height > 0, `duplicate-serverId error must have real pixel height: ${JSON.stringify(errorRect)}`);
  assert.equal(await first.getByRole('alert').count(), 0, 'the FIRST occurrence keeps no error; the duplicate row carries it');
  const state = await persisted();
  assert.deepEqual(state.values.targetHosts, [], 'invalid save must not persist any host row');
  assert.ok(await rowByLabel('保存设置').getByText('有设置项需要修改，未保存。').isVisible());
});

test('delivery switch off→on real click saves and takes effect immediately', async () => {
  await resetAndMount();
  const delivery = page.getByRole('switch', { name: '启用子会话结果及时投递' });
  const waitInput = page.locator('input[data-settings-input="强制投递等待秒数"]');
  // off → save: persisted immediately, wait input disabled while delivery is off.
  await delivery.click();
  assert.equal(await delivery.getAttribute('aria-checked'), 'false');
  await saveButton().click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '已保存，立即生效。'));
  assert.equal((await persisted()).values.notificationDeliveryEnabled, false);
  assert.equal(await waitInput.isDisabled(), true, 'delivery off disables the wait-seconds input');
  // on → save: delivery restored without any restart.
  await delivery.click();
  assert.equal(await delivery.getAttribute('aria-checked'), 'true');
  await saveButton().click();
  await page.waitForFunction(() => window.__toastShows.filter((t) => t.message === '已保存，立即生效。').length === 2);
  const state = await persisted();
  assert.equal(state.values.notificationDeliveryEnabled, true);
  assert.equal(await waitInput.isDisabled(), false);
  assert.deepEqual(await fx(() => window.__toastErrors), []);
});

test('134-D: retired relay-recovery settings rows are absent while delivery rows remain', async () => {
  await resetAndMount();
  // 补发退役后设置页不再显示三行（开关 + 合并窗口 + 轮询间隔）。
  assert.equal(await page.getByRole('switch', { name: '启用中继恢复补发子会话通知' }).count(), 0, 'recovery switch must be gone');
  assert.equal(await page.locator('input[data-settings-input="重复合并窗口秒数"]').count(), 0, 'merge-window input must be gone');
  assert.equal(await page.locator('input[data-settings-input="主机状态轮询间隔秒数"]').count(), 0, 'poll input must be gone');
  assert.equal(await rowByLabel('重复合并窗口秒数').count(), 0);
  assert.equal(await rowByLabel('主机状态轮询间隔秒数').count(), 0);
  // 保留的及时投递设置仍在。
  assert.equal(await page.getByRole('switch', { name: '启用子会话结果及时投递' }).count(), 1, 'delivery switch remains');
  assert.equal(await page.locator('input[data-settings-input="强制投递等待秒数"]').count(), 1, 'delivery wait input remains');
  assert.deepEqual(pageErrors, []);
});

test('add and remove target host rows with real clicks keeps layout intact', async () => {
  await resetAndMount();
  assert.equal(await hostCards().count(), 0);
  await actionButton('添加目标主机', '添加').click();
  assert.equal(await hostCards().count(), 1);
  const cardRect = await rectOf(hostCards().nth(0));
  assert.ok(cardRect.height > 0, `a fresh host card must have real pixel height: ${JSON.stringify(cardRect)}`);
  // Remove the row again: the card disappears and the layout stays intact.
  await actionButton('删除这台主机', '删除').click();
  assert.equal(await hostCards().count(), 0);
  const sectionHeight = await fx(() => document.querySelector('[data-settings-section]').getBoundingClientRect().height);
  assert.ok(sectionHeight > 0);
  // A fully blank row is ignored by validation: saving stays possible.
  await actionButton('添加目标主机', '添加').click();
  assert.equal(await hostCards().count(), 1);
  await saveButton().click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '已保存，立即生效。'));
  assert.deepEqual((await persisted()).values.targetHosts, []);
  // The successful save bumps the revision; hydration re-keys the draft to the
  // persisted values, so the never-persisted blank row leaves the draft.
  await page.waitForFunction(() => document.querySelectorAll('[data-row-label="删除这台主机"]').length === 0);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});


test('save button disabled state is assertable via aria-disabled while saving', async () => {
  await resetAndMount();
  const button = saveButton();
  assert.equal(await button.getAttribute('aria-disabled'), null);
  await button.click();
  // The host Pressable maps accessibilityState.disabled to aria-disabled while
  // the settings document save is in flight (saving window of the double).
  await page.waitForFunction(() => document.querySelector('[data-row-label="保存设置"] [role="button"]')?.getAttribute('aria-disabled') === 'true');
  assert.equal(await button.textContent(), '正在保存…');
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '已保存，立即生效。'));
  await page.waitForFunction(() => document.querySelector('[data-row-label="保存设置"] [role="button"]')?.getAttribute('aria-disabled') !== 'true');
  assert.equal(await button.textContent(), '保存');
});

test('G1-CHO-05: deleting an invalid target host row clears its error and leaves the remaining valid row with zero alerts', async () => {
  await resetAndMount();
  await actionButton('添加目标主机', '添加').click();
  await actionButton('添加目标主机', '添加').click();
  const first = hostCards().nth(0);
  const second = hostCards().nth(1);
  // Row 0 is invalid (label filled, serverId empty); row 1 is completely valid.
  await first.locator('input[data-settings-input="名称"]').fill('bad-host');
  await second.locator('input[data-settings-input="名称"]').fill('good-host');
  await second.locator('input[data-settings-input="serverId"]').fill('srv_good');
  await saveButton().click();
  await first.locator('[data-row-label="serverId"]').getByRole('alert').waitFor({ state: 'visible' });
  assert.equal(await second.getByRole('alert').count(), 0);
  // Delete the invalid row 0: the surviving valid row MUST carry zero alerts.
  await first.locator('[data-row-label="删除这台主机"]').getByRole('button', { name: '删除', exact: true }).click();
  assert.equal(await hostCards().count(), 1);
  assert.equal(await hostCards().nth(0).locator('input[data-settings-input="serverId"]').inputValue(), 'srv_good');
  assert.equal(await hostCards().nth(0).getByRole('alert').count(), 0, 'valid row must not inherit the deleted row error');
});

test('G1-CHO-05: deleting an invalid path mapping row clears its error and leaves the remaining valid row with zero alerts', async () => {
  await resetAndMount();
  const mappingCards = () => page.locator('[data-settings-card]').filter({ has: page.locator('[data-row-label="删除这条映射"]') });
  await actionButton('添加路径映射', '添加').click();
  await actionButton('添加路径映射', '添加').click();
  const first = mappingCards().nth(0);
  const second = mappingCards().nth(1);
  // Row 0 is invalid (half-filled mapping); row 1 is completely valid.
  await first.locator('input[data-settings-input="本机前缀"]').fill('E:\\bad\\');
  await second.locator('input[data-settings-input="本机前缀"]').fill('E:\\good\\');
  await second.locator('input[data-settings-input="目标主机标签"]').fill('win-worker');
  await second.locator('input[data-settings-input="远端前缀"]').fill('/mnt/good/');
  await saveButton().click();
  await first.getByRole('alert').first().waitFor({ state: 'visible' });
  assert.equal(await second.getByRole('alert').count(), 0);
  await first.locator('[data-row-label="删除这条映射"]').getByRole('button', { name: '删除', exact: true }).click();
  assert.equal(await mappingCards().count(), 1);
  assert.equal(await mappingCards().nth(0).locator('input[data-settings-input="本机前缀"]').inputValue(), 'E:\\good\\');
  assert.equal(await mappingCards().nth(0).getByRole('alert').count(), 0, 'valid mapping row must not inherit the deleted row error');
});

test('G1-CHO-05: reset() returning false shows conflict error toast and true shows success toast', async () => {
  await resetAndMount();
  await fx(() => window.fixture.setResetResult(false));
  await actionButton('恢复默认设置', '恢复默认').click();
  await page.waitForFunction(() => window.__toastErrors.length === 1);
  assert.match((await fx(() => window.__toastErrors))[0], /未恢复默认|别处修改/);
  assert.deepEqual(await fx(() => window.__toastShows), []);
  await fx(() => window.fixture.setResetResult(true));
  await actionButton('恢复默认设置', '恢复默认').click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message.includes('已恢复默认')));
});

/* ------------------------------------------------------------------------------------------------
 * R124: one-click 「勿扰 / 暂不接单」 switch wired to the existing settings.paused field.
 * Real headless browser, real clicks, zero mocked component internals, four layout/theme matrices.
 * ---------------------------------------------------------------------------------------------- */
const R124_SCENARIOS = [
  { name: 'desktop light', width: 1200, height: 900, compact: false, themeName: 'light', expectedCardBackground: 'rgb(250, 250, 250)' },
  { name: 'desktop dark', width: 1200, height: 900, compact: false, themeName: 'dark', expectedCardBackground: 'rgb(19, 19, 24)' },
  { name: 'mobile light', width: 390, height: 844, compact: true, themeName: 'light', expectedCardBackground: 'rgb(250, 250, 250)' },
  { name: 'mobile dark', width: 390, height: 844, compact: true, themeName: 'dark', expectedCardBackground: 'rgb(19, 19, 24)' },
];

async function mountR124Scenario(scenario) {
  await page.setViewportSize({ width: scenario.width, height: scenario.height });
  await fx((options) => {
    window.fixture.reset();
    window.fixture.mount({ compact: options.compact, theme: options.themeName === 'dark' ? window.fixture.darkTheme : window.fixture.lightTheme });
  }, { compact: scenario.compact, themeName: scenario.themeName });
  await page.getByRole('switch', { name: '勿扰 / 暂不接单' }).waitFor({ state: 'visible' });
  await page.getByRole('switch', { name: '启用注入' }).waitFor({ state: 'visible' });
}

for (const scenario of R124_SCENARIOS) {
  test(`R124 DND switch real browser (${scenario.name}): shows current status, toggles with one real click, saves immediately effective, and restores`, async () => {
    await mountR124Scenario(scenario);
    const evidenceDir = process.env.R124_UI_EVIDENCE_DIR?.trim();
    const slug = scenario.name.replace(/\s+/g, '-');
    const dndSwitch = page.getByRole('switch', { name: '勿扰 / 暂不接单' });
    const statusRow = rowByLabel('当前勿扰状态');
    const persistedBefore = await persisted();
    assert.equal(persistedBefore.values.paused, false, 'paused defaults off');
    assert.equal(await dndSwitch.getAttribute('aria-checked'), 'false');
    const normalText = await statusRow.textContent();
    assert.match(normalText, /正常接单|可接单/, `status row must visibly show accepting state: ${normalText}`);
    assert.equal(normalText.includes('勿扰中'), false);
    // Real layout pixels and host theme application.
    const layout = await fx((options) => {
      const section = document.querySelector('[data-settings-section]');
      const card = document.querySelector('[data-settings-card]');
      const switchRow = document.querySelector('[data-row-label="勿扰 / 暂不接单"]');
      const status = document.querySelector('[data-row-label="当前勿扰状态"]');
      const switchEl = switchRow?.querySelector('[role="switch"]');
      const rect = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height, viewportW: window.innerWidth, viewportH: window.innerHeight }; };
      return {
        section: rect(section), card: rect(card), switchRow: rect(switchRow), status: rect(status), switchEl: rect(switchEl),
        cardBackground: getComputedStyle(card).backgroundColor,
        switchBackground: getComputedStyle(switchEl).backgroundColor,
        statusColor: getComputedStyle(status.querySelector('span')).color,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        dashboardCompact: window.fixture.persisted()?.values ? options.compact : options.compact,
      };
    }, { compact: scenario.compact });
    assert.ok(layout.section.height > 0 && layout.section.width > 0, `section must have real pixels: ${JSON.stringify(layout.section)}`);
    assert.ok(layout.card.height > 0 && layout.card.width > 0, `DND card must have real pixels: ${JSON.stringify(layout.card)}`);
    assert.ok(layout.switchRow.height >= 52, `switch row must be tappable: ${JSON.stringify(layout.switchRow)}`);
    assert.ok(layout.status.height >= 52, `status row must be visible: ${JSON.stringify(layout.status)}`);
    assert.ok(layout.switchEl.width > 0 && layout.switchEl.height > 0, 'the real switch control has a clickable box');
    assert.equal(layout.cardBackground, scenario.expectedCardBackground, `theme ${scenario.themeName} surface must be applied`);
    assert.ok(layout.switchRow.right <= scenario.width + 1 && layout.status.right <= scenario.width + 1, 'DND rows must stay inside the mobile/desktop viewport');
    assert.ok(layout.overflowX <= 1, `no horizontal overflow in ${scenario.name}: ${layout.overflowX}`);
    if (scenario.compact) assert.ok(layout.card.width <= scenario.width, 'compact layout card fits mobile width');
    if (evidenceDir) await page.screenshot({ path: join(evidenceDir, `dnd-${slug}-before.png`), fullPage: false });

    // ONE real click enables the switch draft; the status text immediately reflects "勿扰中（暂不接单）".
    await dndSwitch.click();
    assert.equal(await dndSwitch.getAttribute('aria-checked'), 'true');
    const dndText = await statusRow.textContent();
    assert.match(dndText, /勿扰中/);
    assert.match(dndText, /暂不接单/);
    assert.equal((await persisted()).values.paused, false, 'draft toggle alone does not persist before save');
    assert.equal(await dndSwitch.evaluate((el) => getComputedStyle(el).backgroundColor), await fx((themeName) => {
      const colors = themeName === 'dark' ? window.fixture.darkTheme.colors : window.fixture.lightTheme.colors;
      const probe = document.createElement('div');
      probe.style.color = colors.accent;
      document.body.append(probe);
      const value = getComputedStyle(probe).color;
      probe.remove();
      return value;
    }, scenario.themeName), 'active switch uses the theme accent color');
    if (evidenceDir) await page.screenshot({ path: join(evidenceDir, `dnd-${slug}-draft-on.png`), fullPage: false });

    // Save -> persisted paused=true immediately; hydration keeps the switch on and status visible.
    const successToastsBefore = await fx(() => window.__toastShows.filter((t) => t.message === '已保存，立即生效。').length);
    await saveButton().click();
    await page.waitForFunction((before) => window.__toastShows.filter((t) => t.message === '已保存，立即生效。').length === before + 1, successToastsBefore);
    await page.waitForFunction(() => window.fixture.persisted()?.values?.paused === true);
    const saved = await persisted();
    assert.equal(saved.values.paused, true);
    assert.equal(saved.saving, false);
    assert.equal(await dndSwitch.getAttribute('aria-checked'), 'true', 'hydrated persisted paused=true keeps the switch on');
    const savedStatus = await statusRow.textContent();
    assert.match(savedStatus, /勿扰中/);
    assert.match(savedStatus, /暂不接单/);
    assert.ok((await rowByLabel('本机角色画像').count()) === 1, 'other settings stay intact');
    assert.ok(layout.status.height > 0);
    if (evidenceDir) await page.screenshot({ path: join(evidenceDir, `dnd-${slug}-saved-on.png`), fullPage: false });

    // One more click + save clears DND and immediately restores accepting state.
    await dndSwitch.click();
    assert.equal(await dndSwitch.getAttribute('aria-checked'), 'false');
    assert.match(await statusRow.textContent(), /正常接单|可接单/);
    await saveButton().click();
    await page.waitForFunction((before) => window.__toastShows.filter((t) => t.message === '已保存，立即生效。').length === before + 1, successToastsBefore + 1);
    await page.waitForFunction(() => window.fixture.persisted()?.values?.paused === false);
    assert.equal((await persisted()).values.paused, false);
    assert.equal(await dndSwitch.getAttribute('aria-checked'), 'false');
    assert.match(await statusRow.textContent(), /正常接单|可接单/);
    if (evidenceDir) await page.screenshot({ path: join(evidenceDir, `dnd-${slug}-saved-off.png`), fullPage: false });
    assert.deepEqual(await fx(() => window.__toastErrors), []);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });
}

/* ------------------------------------------------------------------------------------------------
 * R148: integrated resource bar — same-background frameless Style A in the PC sidebar footer.
 * Real index.client contribute() per host, real client/host-resources.tsx + hook + RPC pool,
 * real headless Edge layout/metrics/clicks at desktop 1280×800 and mobile 390×844.
 * Mobile no longer registers addSidebarHeaderItem (R149 renders the integrated bar in the host
 * sidebar view); the read-only executor pool + getHostResources RPC stay alive on every platform.
 * ---------------------------------------------------------------------------------------------- */
const R148_DESKTOP_HOSTS = [
  { serverId: 'srv-laptop', label: '公司-笔记本', status: 'online' },
  { serverId: 'srv-pc', label: '公司-pc', status: 'online' },
  { serverId: 'srv-home', label: '家里-pc', status: 'online' },
  { serverId: 'srv-cage', label: '公司-pc-cage', status: 'offline' },
];
const R148_MOBILE_HOSTS = [
  { serverId: 'srv-laptop', label: '公司-笔记本', status: 'online' },
  { serverId: 'srv-pc', label: '公司-pc', status: 'online' },
  { serverId: 'srv-home', label: '家里-pc', status: 'online' },
  { serverId: 'srv-cage', label: '公司-pc-cage', status: 'online' },
];
const R148_WIDE_USED_MIN_WIDTH = 302;

function r148Snapshot(serverId, overrides = {}) {
  return {
    serverId,
    hostname: `${serverId}-host`,
    platform: 'win32',
    cpuCores: 8,
    cpuUsageRatio: 0.32,
    cpuUsedCores: 2.6,
    cpuPercent: 32,
    cpuReady: true,
    totalMemMB: 32768,
    availMemMB: 15401,
    usedMemMB: 17367,
    memUsageRatio: 17367 / 32768,
    memPercent: 53,
    containerCapped: false,
    capacityState: 'open',
    sampledAt: 1_800_000_000_000,
    ...overrides,
  };
}

const R148_SNAPSHOTS = {
  'srv-laptop': r148Snapshot('srv-laptop'),
  'srv-pc': r148Snapshot('srv-pc', {
    cpuCores: 16, cpuUsageRatio: 0.72, cpuUsedCores: 11.5, cpuPercent: 72,
    totalMemMB: 65536, availMemMB: 23593, usedMemMB: 41943, memUsageRatio: 41943 / 65536, memPercent: 64,
    capacityState: 'cruise',
  }),
  'srv-home': r148Snapshot('srv-home', {
    cpuUsageRatio: 0.41, cpuUsedCores: 3.3, cpuPercent: 41,
    totalMemMB: 16384, availMemMB: 1966, usedMemMB: 14418, memUsageRatio: 14418 / 16384, memPercent: 88,
    capacityState: 'full',
  }),
  'srv-cage': r148Snapshot('srv-cage', {
    cpuUsageRatio: 0.25, cpuUsedCores: 2.0, cpuPercent: 25,
    totalMemMB: 32768, availMemMB: 19661, usedMemMB: 13107, memUsageRatio: 0.4, memPercent: 40,
    capacityState: 'open',
  }),
};

const r148CollectTextGeometry = (selector, scope) => fx(({ selector, scope }) => {
  const container = document.querySelector(selector);
  if (!container) return { missing: true, scope, selector, nodes: [] };
  const cr = container.getBoundingClientRect();
  const nodes = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let raw;
  while ((raw = walker.nextNode())) {
    const text = String(raw.nodeValue ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const el = raw.parentElement;
    if (!el) continue;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
    const fontSize = Number.parseFloat(cs.fontSize) || 12;
    const parsedLineHeight = Number.parseFloat(cs.lineHeight);
    const lineHeight = Number.isFinite(parsedLineHeight) ? parsedLineHeight : fontSize * 1.3;
    nodes.push({
      text,
      testid: el.getAttribute('data-testid'),
      scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
      scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
      rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
      fontSize, lineHeight,
      display: cs.display, webkitLineClamp: cs.webkitLineClamp,
    });
  }
  return {
    scope, selector,
    container: {
      left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom, width: cr.width, height: cr.height,
      scrollWidth: container.scrollWidth, clientWidth: container.clientWidth,
      scrollOverflow: container.scrollWidth - container.clientWidth,
    },
    nodes,
  };
}, { selector, scope });

function r148TextViolations(geometry, allowHorizontalOverflow = null) {
  const violations = [];
  if (geometry.missing) return [`${geometry.scope}: missing container ${geometry.selector}`];
  if (!(geometry.container.scrollOverflow <= 0)) {
    violations.push(`${geometry.scope}: container horizontal overflow ${geometry.container.scrollOverflow}px (${geometry.container.scrollWidth} > ${geometry.container.clientWidth})`);
  }
  if (geometry.nodes.length === 0) violations.push(`${geometry.scope}: no visible text nodes collected`);
  for (const node of geometry.nodes) {
    if (node.scrollWidth > node.clientWidth) {
      if (!(allowHorizontalOverflow && allowHorizontalOverflow(node))) {
        violations.push(`${geometry.scope}: text "${node.text}" clipped horizontally (scrollWidth ${node.scrollWidth} > clientWidth ${node.clientWidth})`);
      }
    }
    if (node.scrollHeight > node.lineHeight * 1.4 + 0.5) {
      if (!(allowHorizontalOverflow && allowHorizontalOverflow(node))) {
        violations.push(`${geometry.scope}: text "${node.text}" wrapped/clamped vertically (scrollHeight ${node.scrollHeight} > lineHeight*1.4 ${(node.lineHeight * 1.4).toFixed(1)}, lineHeight ${node.lineHeight.toFixed(1)}, clamp ${node.webkitLineClamp || 'none'})`);
      }
    }
    if (node.rect.left < geometry.container.left - 1 || node.rect.right > geometry.container.right + 1) {
      violations.push(`${geometry.scope}: text "${node.text}" escapes container horizontally (${node.rect.left.toFixed(1)}..${node.rect.right.toFixed(1)} outside ${geometry.container.left.toFixed(1)}..${geometry.container.right.toFixed(1)})`);
    }
    if (node.rect.top < geometry.container.top - 1 || node.rect.bottom > geometry.container.bottom + 1) {
      violations.push(`${geometry.scope}: text "${node.text}" escapes container vertically (${node.rect.top.toFixed(1)}..${node.rect.bottom.toFixed(1)} outside ${geometry.container.top.toFixed(1)}..${geometry.container.bottom.toFixed(1)})`);
    }
  }
  return violations;
}



test('R148 mobile 390×844: addSidebarHeaderItem/addSidebarFooterItem are never registered on iOS/Android, no 插件 header row, while getHostResources executor stays registered and invocable', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fx(async (options) => { await window.fixture.mountHostResources(options); }, {
    mobile: true, compact: true, themeName: 'light', hosts: R148_MOBILE_HOSTS, snapshots: R148_SNAPSHOTS,
  });
  await page.waitForTimeout(40);
  const registrations = await fx(() => window.fixture.r144.registrations.map((entry) => ({ ...entry })));
  const sidebarRegs = registrations.filter((entry) => entry.kind === 'header' || entry.kind === 'footer');
  assert.equal(sidebarRegs.length, 0, `mobile must not register addSidebarHeaderItem or addSidebarFooterItem: ${JSON.stringify(sidebarRegs)}`);
  assert.equal(registrations.some((entry) => entry.kind === 'header'), false, 'no header contribution on mobile');
  assert.equal(registrations.some((entry) => entry.kind === 'footer'), false, 'no footer contribution on mobile');
  assert.equal(registrations.filter((entry) => entry.kind === 'settings').length, R148_MOBILE_HOSTS.length, 'settings screen registration remains on mobile');
  const dom = await fx(() => ({
    hostNodes: document.querySelectorAll('[data-testid^="host-resources"]').length,
    headerText: (document.querySelector('[data-r144-section="header"]')?.textContent ?? '').trim(),
    headerChildren: document.querySelector('[data-r144-section="header"]')?.childElementCount ?? 0,
    bodyText: document.body.textContent ?? '',
    quotaText: (document.querySelector('[data-r144-quota]')?.textContent ?? '').trim(),
    searchText: (document.querySelector('[data-r144-search]')?.textContent ?? '').trim(),
  }));
  assert.equal(dom.hostNodes, 0, 'mobile renders zero host-resources plugin nodes');
  assert.equal(dom.headerText, '', 'mobile header slot below the quota bar stays empty (no 插件 ▾ row)');
  assert.equal(dom.headerChildren, 0);
  assert.equal(dom.bodyText.includes('插件'), false, 'no plugin grouping header row is rendered on mobile');
  assert.equal(dom.bodyText.includes('多机资源'), false);
  assert.equal(dom.bodyText.includes('主机资源'), false);
  assert.equal(dom.quotaText, 'Antigravity 额度', 'official quota bar remains untouched at the top');
  assert.equal(dom.searchText, '搜索工作区…', 'official search box follows immediately below the quota bar');
  // Backend read-only capability remains registered and invocable on mobile (R149 will render it).
  const entries = await fx(() => window.fixture.r144PoolEntries());
  assert.equal(entries.length, R148_MOBILE_HOSTS.length, 'every mobile host installation still registers its getHostResources executor');
  assert.ok(entries.every((entry) => entry.hasInvoke && R148_MOBILE_HOSTS.some((host) => host.serverId === entry.serverId)), `executors bind their serverId: ${JSON.stringify(entries)}`);
  const snapshot = await fx(async () => await window.fixture.r144Invoke('srv-laptop'));
  assert.equal(snapshot.serverId, 'srv-laptop');
  assert.equal(snapshot.cpuPercent, 32, 'read-only getHostResources RPC remains functional on mobile');
  assert.equal(snapshot.memPercent, 53);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});


/* ------------------------------------------------------------------------------------------------
 * R148 continuous real-Edge sweep 240..360px (every integer width, 121 widths) under 100%/100%
 * worst-case load with the longest host name and largest legitimate used totals (16.0/16核,
 * 64.0/64G). Collapsed summary: strict single line <=36px. Expanded rows: strict single line <=30px,
 * full host names + CPU/memory percentages always visible, exact used/total values on wide widths,
 * zero clipping and zero horizontal overflow at EVERY width.
 * ---------------------------------------------------------------------------------------------- */
const R148_EXTREME_HOSTS = [
  { serverId: 'srv-laptop', label: '公司-笔记本', status: 'online' },
  { serverId: 'srv-pc', label: '公司-pc', status: 'online' },
  { serverId: 'srv-home', label: '家里-pc', status: 'online' },
  { serverId: 'srv-cage', label: '公司-pc-cage', status: 'online' },
];
const R148_EXTREME_SNAPSHOTS = {
  'srv-laptop': r148Snapshot('srv-laptop', {
    cpuUsageRatio: 1, cpuPercent: 100, cpuReady: true, cpuCores: 8, cpuUsedCores: 8.0,
    memUsageRatio: 1, memPercent: 100, availMemMB: 0, totalMemMB: 32768, usedMemMB: 32768,
  }),
  'srv-pc': r148Snapshot('srv-pc', {
    cpuUsageRatio: 1, cpuPercent: 100, cpuReady: true, cpuCores: 16, cpuUsedCores: 16.0,
    memUsageRatio: 1, memPercent: 100, availMemMB: 0, totalMemMB: 65536, usedMemMB: 65536, capacityState: 'full',
  }),
  'srv-home': r148Snapshot('srv-home', {
    cpuUsageRatio: 1, cpuPercent: 100, cpuReady: true, cpuCores: 8, cpuUsedCores: 8.0,
    memUsageRatio: 1, memPercent: 100, availMemMB: 0, totalMemMB: 32768, usedMemMB: 32768,
  }),
  'srv-cage': r148Snapshot('srv-cage', {
    cpuUsageRatio: 1, cpuPercent: 100, cpuReady: true, cpuCores: 16, cpuUsedCores: 16.0,
    memUsageRatio: 1, memPercent: 100, availMemMB: 0, totalMemMB: 65536, usedMemMB: 65536, capacityState: 'full',
  }),
};
const R148_EXTREME_EXPECTED = {
  'srv-laptop': { label: '公司-笔记本', short: '本', exactCpu: '8.0/8核', exactMem: '32.0/32G' },
  'srv-pc': { label: '公司-pc', short: '公', exactCpu: '16.0/16核', exactMem: '64.0/64G' },
  'srv-home': { label: '家里-pc', short: '家', exactCpu: '8.0/8核', exactMem: '32.0/32G' },
  'srv-cage': { label: '公司-pc-cage', short: '笼', exactCpu: '16.0/16核', exactMem: '64.0/64G' },
};


/* ------------------------------------------------------------------------------------------------
 * R148 r2 independent-review closure (X-01 / X-02 / X-03 / W-01 / S-03):
 * four real-Edge matrices at EVERY integer sidebar width 240..360px (121 widths each). The summary
 * budget must keep four common hosts fully visible, truncate 5/6/10 hosts to prefix + compact +K
 * without overflow, measure two-char CJK short names with their true visual width, and long host
 * names in expanded rows must ellipsize inside the row (never widen it) while the full original name
 * stays readable in accessibilityLabel. W-01: cpuReady:true + cpuUsedCores:null must never render a
 * fabricated 0.0/16核 exact column.
 * ---------------------------------------------------------------------------------------------- */
const R2_SWEEP_WIDTHS = Array.from({ length: 121 }, (_, index) => 240 + index);

function r2ExtremeSnapshot(serverId, overrides = {}) {
  return r148Snapshot(serverId, {
    cpuCores: 8,
    cpuUsageRatio: 1,
    cpuUsedCores: 8.0,
    cpuPercent: 100,
    cpuReady: true,
    totalMemMB: 32768,
    availMemMB: 0,
    usedMemMB: 32768,
    memUsageRatio: 1,
    memPercent: 100,
    capacityState: 'full',
    ...overrides,
  });
}

async function r2MountAndWait(sidebarWidth, hosts, snapshots, readyNeedle) {
  await fx(async (options) => { await window.fixture.mountHostResources(options); }, {
    mobile: false, compact: false, themeName: 'light', sidebarWidth, hosts, snapshots,
  });
  await page.getByTestId('host-resources-summary').waitFor({ state: 'visible' });
  await page.waitForFunction((needle) => document.querySelector('[data-testid="host-resources-bar"]')?.textContent.includes(needle), readyNeedle);
  await fx(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
}

const r2ReadCollapsed = () => fx(() => {
  const q = (selector) => document.querySelector(selector);
  const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
  const bar = q('[data-testid="host-resources-bar"]');
  const summary = q('[data-testid="host-resources-summary"]');
  const sidebar = q('[data-r144-sidebar]');
  const chips = [...summary.querySelectorAll('[data-testid^="host-resources-summary-host-"]')].map((el) => ({
    testid: el.getAttribute('data-testid'),
    text: (el.textContent ?? '').replace(/\s+/g, ' ').trim(),
    rect: rect(el),
    overflow: el.scrollWidth - el.clientWidth,
  }));
  const more = summary.querySelector('[data-testid="host-resources-summary-overflow"]');
  return {
    sidebar: rect(sidebar), bar: rect(bar), summary: rect(summary),
    barOverflow: bar.scrollWidth - bar.clientWidth,
    summaryOverflow: summary.scrollWidth - summary.clientWidth,
    docOverflow: document.documentElement.scrollWidth - window.innerWidth,
    aria: summary.getAttribute('aria-label'), expanded: summary.getAttribute('aria-expanded'),
    text: (bar.textContent ?? '').replace(/\s+/g, ' ').trim(),
    chips,
    more: more ? { text: (more.textContent ?? '').trim(), rect: rect(more), overflow: more.scrollWidth - more.clientWidth } : null,
  };
});

const r2ReadExpanded = (hostIds) => fx(({ hostIds: ids }) => {
  const q = (selector) => document.querySelector(selector);
  const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
  const bar = q('[data-testid="host-resources-bar"]');
  const area = q('[data-testid="host-resources-detail-area"]');
  const sidebar = q('[data-r144-sidebar]');
  const summary = q('[data-testid="host-resources-summary"]');
  const rows = ids.map((id) => {
    const row = q(`[data-testid="host-resources-row-${id}"]`);
    if (!row) return { id, missing: true };
    const name = q(`[data-testid="host-resources-row-name-${id}"]`);
    const cs = getComputedStyle(name);
    const measure = document.createElement('canvas').getContext('2d');
    measure.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const cpu = q(`[data-testid="host-resources-row-cpu-${id}"]`);
    const mem = q(`[data-testid="host-resources-row-mem-${id}"]`);
    const cpuExact = q(`[data-testid="host-resources-row-cpu-exact-${id}"]`);
    const memExact = q(`[data-testid="host-resources-row-mem-exact-${id}"]`);
    return {
      id, missing: false, rect: rect(row), overflow: row.scrollWidth - row.clientWidth,
      text: (row.textContent ?? '').replace(/\s+/g, ' ').trim(), aria: row.getAttribute('aria-label'),
      name: {
        text: name.textContent ?? '', rect: rect(name),
        scrollWidth: name.scrollWidth, clientWidth: name.clientWidth,
        scrollHeight: name.scrollHeight, clientHeight: name.clientHeight,
        lineHeight: Number.parseFloat(cs.lineHeight) || Number.parseFloat(cs.fontSize) * 1.3,
        clamp: cs.webkitLineClamp, overflow: cs.overflow, display: cs.display,
        naturalWidth: measure.measureText(name.textContent ?? '').width,
      },
      cpuText: cpu ? (cpu.textContent ?? '').trim() : null,
      memText: mem ? (mem.textContent ?? '').trim() : null,
      cpuExact: cpuExact ? (cpuExact.textContent ?? '').trim() : null,
      memExact: memExact ? (memExact.textContent ?? '').trim() : null,
    };
  });
  return {
    sidebar: rect(sidebar), bar: rect(bar), area: area ? rect(area) : null,
    barOverflow: bar.scrollWidth - bar.clientWidth,
    areaOverflow: area ? area.scrollWidth - area.clientWidth : null,
    docOverflow: document.documentElement.scrollWidth - window.innerWidth,
    summaryExpanded: summary.getAttribute('aria-expanded'), rows,
  };
}, { hostIds });

const R2_X01_FIVE_HOSTS = [
  { serverId: 'srv-a', label: '公司-笔记本', status: 'online' },
  { serverId: 'srv-b', label: '公司-pc', status: 'online' },
  { serverId: 'srv-c', label: '家里-pc', status: 'online' },
  { serverId: 'srv-d', label: '公司-pc-cage', status: 'online' },
  { serverId: 'srv-e', label: '备用机', status: 'online' },
];
const R2_X01_FIVE_SNAPSHOTS = Object.fromEntries(R2_X01_FIVE_HOSTS.map((host) => [
  host.serverId,
  host.serverId === 'srv-b' || host.serverId === 'srv-d'
    ? r2ExtremeSnapshot(host.serverId, { cpuCores: 16, cpuUsedCores: 16.0, totalMemMB: 65536, usedMemMB: 65536 })
    : r2ExtremeSnapshot(host.serverId),
]));

const R2_X01_SIX_HOSTS = [
  ...R2_X01_FIVE_HOSTS,
  { serverId: 'srv-f', label: '测试机', status: 'online' },
];
const r2NormalSnapshot = (serverId) => r148Snapshot(serverId, {
  cpuCores: 8,
  cpuUsageRatio: 0.44,
  cpuUsedCores: 3.5,
  cpuPercent: 44,
  cpuReady: true,
  totalMemMB: 32768,
  availMemMB: 10486,
  usedMemMB: 22282,
  memUsageRatio: 22282 / 32768,
  memPercent: 68,
  capacityState: 'open',
});
const R2_X01_SIX_SNAPSHOTS = Object.fromEntries(R2_X01_SIX_HOSTS.map((host) => [host.serverId, r2NormalSnapshot(host.serverId)]));

const R2_X01_TEN_HOSTS = [
  ...R2_X01_SIX_HOSTS,
  { serverId: 'srv-g', label: '研发机', status: 'online' },
  { serverId: 'srv-h', label: '运维机', status: 'online' },
  { serverId: 'srv-i', label: '预发机', status: 'online' },
  { serverId: 'srv-j', label: '构建机', status: 'online' },
];
const R2_X01_TEN_SNAPSHOTS = Object.fromEntries(R2_X01_TEN_HOSTS.map((host) => [host.serverId, r2ExtremeSnapshot(host.serverId)]));


const R2_X02_LONG_HOSTS = [
  { serverId: 'srv-long-cn1', label: '北京研发测试集群训练节点一号机', status: 'online' },
  { serverId: 'srv-long-cn2', label: '上海的超级无敌长名称台式机电脑主机', status: 'online' },
  { serverId: 'srv-long-en1', label: 'research-workstation-alpha-lab-001', status: 'online' },
  { serverId: 'srv-long-en2', label: 'simulation-cluster-beta-node-002', status: 'online' },
];
const R2_X02_LONG_SNAPSHOTS = Object.fromEntries(R2_X02_LONG_HOSTS.map((host) => [
  host.serverId,
  r2ExtremeSnapshot(host.serverId, { cpuCores: 16, cpuUsedCores: 16.0, totalMemMB: 65536, usedMemMB: 65536 }),
]));


const R2_X03_LABELS = [
  '研发-测试集群-训练节点-零〔一〕号',
  '研发-测试集群-训练节点-零〔二〕号',
  '研发-测试集群-训练节点-零〔三〕号',
  '研发-测试集群-训练节点-零〔四〕号',
];
const R2_X03_HOSTS = R2_X03_LABELS.map((label, index) => ({ serverId: `srv-x03-${index + 1}`, label, status: 'online' }));
const R2_X03_SNAPSHOTS = Object.fromEntries(R2_X03_HOSTS.map((host) => [host.serverId, r2ExtremeSnapshot(host.serverId)]));


const R2_W01_HOSTS = [{ serverId: 'srv-w01', label: '公司-pc', status: 'online' }];
const R2_W01_SNAPSHOTS = {
  'srv-w01': r148Snapshot('srv-w01', {
    cpuCores: 16,
    cpuUsageRatio: 0.72,
    cpuUsedCores: null,
    cpuPercent: 72,
    cpuReady: true,
    totalMemMB: 65536,
    availMemMB: 23593,
    usedMemMB: 41943,
    memUsageRatio: 41943 / 65536,
    memPercent: 64,
    capacityState: 'cruise',
  }),
};


/* ------------------------------------------------------------------------------------------------
 * R148 r3 final-seal closures:
 *  - S-02: the real-Edge host double no longer synthesizes aria-expanded / aria-selected from
 *    accessibilityState (matching real react-native-web@0.21.2 Pressable). These DOM attributes
 *    must come from explicit standard aria props passed by the production component.
 *  - W-01: known cpuReady:true + cpuPercent:50 with cpuUsedCores:null renders a unified 50% in both
 *    the expanded row and the detail popover, with a real 50% severity-colored fill bar and only
 *    the missing used-core slot shown as an honest dash. cpuReady:false stays 采样中 / 0% muted.
 * ---------------------------------------------------------------------------------------------- */


// ---------------------------------------------------------------------------
// R151 — real Edge PC detail popover on top of get-orchestrator-view +
// set-scheduler-control: summary/pause toggle, per-host server status badge,
// conditional compact waiting block with cancel, 5/10/15/30s + manual refresh,
// graceful get-host-resources fallback for old endpoints.
// ---------------------------------------------------------------------------
function r151ViewHost(serverId, overrides = {}) {
  return {
    serverId,
    label: serverId === 'srv-pc' ? '公司-pc' : '家-pc',
    isLocal: serverId === 'srv-pc',
    isController: serverId === 'srv-pc',
    online: true,
    cpuReady: true,
    cpuPercent: 32,
    cpuAvg60s: 0.28,
    cpuCores: 16,
    cpuUsedCores: 5.1,
    memPercent: 53,
    memUsedGB: 17.0,
    memTotalGB: 32.0,
    availMemMB: 15401,
    runningCount: 1,
    dshRunningCount: 1,
    stale: false,
    error: null,
    statusText: '主控机',
    statusTone: 'controller',
    ...overrides,
  };
}

function r151ControllerView() {
  return {
    version: 1,
    role: 'controller',
    generatedAt: '2026-12-26T12:00:00.000Z',
    doorbellPaused: false,
    summaryLine: '1 项任务正等主机空位 · 1 个会话在跑',
    hosts: [
      r151ViewHost('srv-pc'),
      r151ViewHost('srv-home', {
        isLocal: false, isController: false, cpuPercent: 41, cpuAvg60s: 0.39, cpuCores: 8, cpuUsedCores: 3.3,
        memPercent: 88, memUsedGB: 14.1, memTotalGB: 16.0, availMemMB: 1966,
        runningCount: 0, dshRunningCount: 0, statusText: '可承接 · 空闲', statusTone: 'ok',
      }),
    ],
    doorbells: [
      {
        waitKey: 'R141', controllerAgentId: 'ctrl-a', controllerTitle: '主控A',
        label: 'R141 共享母版 r4', filterSummary: '仅公司-pc', armedAt: 1_800_000_000_000,
      },
    ],
  };
}

function r151WorkerView() {
  return {
    version: 1,
    role: 'worker',
    generatedAt: '2026-12-26T12:00:00.000Z',
    doorbellPaused: false,
    summaryLine: '当前无任务被主机资源卡住 · 暂无运行中会话',
    hosts: [],
    doorbells: [],
  };
}

const R151_HOSTS = [
  { serverId: 'srv-pc', label: '公司-pc', status: 'online' },
  { serverId: 'srv-home', label: '家-pc', status: 'online' },
];

const R151_SNAPSHOTS = {
  'srv-pc': r148Snapshot('srv-pc', { cpuCores: 16, cpuUsageRatio: 0.32, cpuUsedCores: 5.1, cpuPercent: 32, cpuAvg60s: 0.28, runningCount: 1, dshRunningCount: 1 }),
  'srv-home': r148Snapshot('srv-home', { cpuUsageRatio: 0.41, cpuUsedCores: 3.3, cpuPercent: 41, cpuAvg60s: 0.39, totalMemMB: 16384, availMemMB: 1966, usedMemMB: 14418, memPercent: 88, runningCount: 0, dshRunningCount: 0 }),
};




// ---------------------------------------------------------------------------
// R164 — CHO-owned mobile top resource slot + "主机资源与调度" drawer + mixed
// usage-intensity gradient. Real Edge 390×844 (light/dark, bars/rings), wide
// desktop boundary, live settings↔drawer sync, optional screenshots via
// CHO_R164_SCREENSHOT_DIR (written outside the repo, never committed).
// ---------------------------------------------------------------------------
const R164_SCREENSHOT_DIR = process.env.CHO_R164_SCREENSHOT_DIR?.trim();
async function r164Screenshot(name) {
  if (!R164_SCREENSHOT_DIR) return;
  mkdirSync(R164_SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(R164_SCREENSHOT_DIR, name), fullPage: false });
}

const R164_HOSTS = [
  { serverId: 'srv-ben', label: '公司-笔记本', status: 'online' },
  { serverId: 'srv-gong', label: '公司-pc', status: 'online' },
  { serverId: 'srv-jia', label: '家里-pc', status: 'online' },
  { serverId: 'srv-long', label: '公司-pc-cage', status: 'online' },
];
const R164_ALIASES = { 'srv-ben': '本', 'srv-gong': '公', 'srv-jia': '家', 'srv-long': '笼' };
/** 8 / 38 / 62 / 74 / 92% all appear across CPU + memory and normal/warning/danger peaks. */
const R164_VALUES = {
  'srv-ben': { cpu: 8, mem: 38 },
  'srv-gong': { cpu: 62, mem: 74 },
  'srv-jia': { cpu: 92, mem: 62 },
  'srv-long': { cpu: 74, mem: 38 },
};
function r164Snapshot(serverId, cpu, mem, overrides = {}) {
  return r148Snapshot(serverId, {
    cpuCores: 8, cpuUsageRatio: cpu / 100, cpuUsedCores: Number(((cpu / 100) * 8).toFixed(2)), cpuPercent: cpu, cpuReady: true,
    totalMemMB: 32768, availMemMB: Math.round(32768 * (1 - mem / 100)), usedMemMB: Math.round(32768 * (mem / 100)),
    memUsageRatio: mem / 100, memPercent: mem, capacityState: mem >= 85 ? 'full' : mem >= 65 ? 'cruise' : 'open',
    ...overrides,
  });
}
const R164_SNAPSHOTS = Object.fromEntries(R164_HOSTS.map((entry) => [
  entry.serverId,
  r164Snapshot(entry.serverId, R164_VALUES[entry.serverId].cpu, R164_VALUES[entry.serverId].mem),
]));

function r164Mix(from, to, t) {
  const parse = (hex) => [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
  const a = parse(from);
  const b = parse(to);
  return `#${a.map((value, index) => Math.round(value + (b[index] - value) * t).toString(16).padStart(2, '0')).join('')}`;
}
function r164Gradient(percent, isDark, role) {
  if (percent === null || typeof percent !== 'number' || !Number.isFinite(percent)) return isDark ? '#a1a1aa' : '#71717a';
  const p = Math.min(100, Math.max(0, percent));
  if (role === 'alias') {
    if (p < 65) return isDark ? '#f4f4f5' : '#1a1a1e';
  }
  if (p < 65) {
    if (isDark) return role === 'number' ? r164Mix('#9ca3af', '#f4f4f5', p / 64) : r164Mix('#6b7280', '#f4f4f5', p / 64);
    return role === 'number' ? r164Mix('#71717a', '#18181b', p / 64) : r164Mix('#9ca3af', '#18181b', p / 64);
  }
  if (p < 85) {
    const t = Math.min(1, (p - 65) / 19);
    return isDark ? r164Mix('#f59e0b', '#fb923c', t) : r164Mix('#d97706', '#9a3412', t);
  }
  const t = Math.min(1, (p - 85) / 15);
  return isDark ? r164Mix('#ef4444', '#ff6b6b', t) : r164Mix('#dc2626', '#991b1b', t);
}
const r164Rgb = (hex) => `rgb(${[1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16)).join(', ')})`;

function r164ControllerView(paused, withDoorbell) {
  return {
    version: 1, role: 'controller', generatedAt: '2026-12-26T12:00:00.000Z', doorbellPaused: paused,
    summaryLine: paused ? '自动唤醒已暂停 · 共 2 个会话在跑' : '1 项任务正等主机空位 · 2 个会话在跑',
    hosts: [
      r151ViewHost('srv-ben', {
        label: '公司-笔记本', isLocal: true, isController: true, cpuCores: 8, cpuUsedCores: 0.6, cpuPercent: 8, cpuAvg60s: 0.08,
        memPercent: 38, memUsedGB: 12.2, memTotalGB: 32.0, availMemMB: 20316, runningCount: 1, dshRunningCount: 1, statusText: '主控机', statusTone: 'controller',
      }),
      r151ViewHost('srv-gong', {
        label: '公司-pc', isLocal: false, isController: false, cpuCores: 8, cpuUsedCores: 4.9, cpuPercent: 62, cpuAvg60s: 0.6,
        memPercent: 74, memUsedGB: 23.7, memTotalGB: 32.0, availMemMB: 8323, runningCount: 1, dshRunningCount: 1, statusText: 'CPU 偏高 · 1 在跑', statusTone: 'busy',
      }),
      r151ViewHost('srv-jia', {
        label: '家里-pc', isLocal: false, isController: false, cpuCores: 16, cpuUsedCores: 14.7, cpuPercent: 92, cpuAvg60s: 0.9,
        memPercent: 62, memUsedGB: 19.8, memTotalGB: 32.0, availMemMB: 12165, runningCount: 0, dshRunningCount: 0, statusText: '达内存安全线（留 6G 保底）· 0 在跑', statusTone: 'warn',
      }),
      r151ViewHost('srv-long', {
        label: '公司-pc-cage', isLocal: false, isController: false, cpuCores: 8, cpuUsedCores: 5.9, cpuPercent: 74, cpuAvg60s: 0.7,
        memPercent: 38, memUsedGB: 6.0, memTotalGB: 16.0, availMemMB: 10158, runningCount: 0, dshRunningCount: 0, statusText: '可承接 · 空闲', statusTone: 'ok',
      }),
    ],
    doorbells: withDoorbell ? [{
      waitKey: 'R164', controllerAgentId: 'ctrl-r164', controllerTitle: '主控A', label: 'R164 手机资源条', filterSummary: '仅公司-pc', armedAt: 1_800_000_000_000,
    }] : [],
  };
}

async function r164MountMobile(options = {}) {
  await fx(async (opts) => { await window.fixture.mountHostResources(opts); }, {
    mobile: true, compact: true, themeName: 'light', hosts: R164_HOSTS, snapshots: R164_SNAPSHOTS,
    views: { 'srv-ben': r164ControllerView(false, true) }, showTopSlot: true, ...options,
  });
  await page.getByTestId('host-resource-summary').waitFor({ state: 'visible' });
  await page.waitForFunction((values) => Object.entries(values).every(([id, expected]) => (
    document.querySelector(`[data-testid="host-resource-value-cpu-${id}"]`)?.textContent === String(expected.cpu)
    && document.querySelector(`[data-testid="host-resource-value-mem-${id}"]`)?.textContent === String(expected.mem)
  )), R164_VALUES);
}

async function r164ReadTopBar() {
  return await fx(() => {
    const q = (id) => document.querySelector(`[data-testid="${id}"]`);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const css = (el, props) => { const c = getComputedStyle(el); const out = {}; for (const prop of props) out[prop] = c[prop]; return out; };
    const bar = q('host-resource-bar');
    const summary = q('host-resource-summary');
    const row = q('host-resource-summary-row');
    const ids = ['srv-ben', 'srv-gong', 'srv-jia', 'srv-long'];
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      bar: bar ? { rect: rect(bar), css: css(bar, ['backgroundColor', 'borderBottomWidth', 'borderBottomColor', 'borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'borderTopLeftRadius', 'paddingLeft', 'paddingRight', 'borderTopLeftRadius']) } : null,
      summary: summary ? {
        rect: rect(summary), css: css(summary, ['paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom', 'flexDirection', 'alignItems', 'justifyContent', 'backgroundColor']),
        hitSlop: summary.getAttribute('data-hitslop'), ariaExpanded: summary.getAttribute('aria-expanded'), label: summary.getAttribute('aria-label'), text: summary.textContent,
      } : null,
      row: row ? { rect: rect(row), css: css(row, ['gap', 'flexDirection', 'alignItems', 'justifyContent', 'width', 'paddingLeft', 'paddingRight']), scrollWidth: row.scrollWidth, clientWidth: row.clientWidth } : null,
      chips: ids.map((id) => {
        const chip = q(`host-resource-chip-${id}`);
        if (!chip) return null;
        const name = q(`host-resource-chip-name-${id}`);
        const out = {
          id, rect: rect(chip), css: css(chip, ['flexGrow', 'flexShrink', 'flexBasis', 'minWidth', 'gap', 'flexDirection', 'alignItems', 'justifyContent']),
          name: { text: name.textContent, css: css(name, ['fontSize', 'fontWeight', 'lineHeight', 'color']) },
        };
        for (const kind of ['cpu', 'mem']) {
          const track = q(`host-resource-meter-${kind}-track-${id}`);
          const fill = q(`host-resource-meter-${kind}-fill-${id}`);
          const value = q(`host-resource-value-${kind}-${id}`);
          out[kind] = {
            track: track ? { rect: rect(track), css: css(track, ['width', 'height', 'borderRadius', 'backgroundColor', 'overflow']) } : null,
            fill: fill ? { rect: rect(fill), css: css(fill, ['height', 'backgroundColor', 'borderRadius', 'position', 'bottom']) } : null,
            value: value ? { text: value.textContent, css: css(value, ['fontSize', 'lineHeight', 'fontWeight', 'minWidth', 'color', 'fontVariantNumeric']) } : null,
          };
        }
        return out;
      }),
      dots: document.querySelectorAll('[data-testid^="host-resource-dot-"]').length,
      bars: document.querySelectorAll('[data-testid^="host-resource-bars-"]').length,
      rings: document.querySelectorAll('[data-testid^="host-resource-rings-"]').length,
    };
  });
}

function r164AssertBars(data, isDark) {
  const surface2 = isDark ? '#1b1b22' : '#f4f4f5';
  const border = isDark ? '#27272a' : '#e4e4e7';
  const track = isDark ? '#27272a80' : '#dedee3';
  assert.ok(data.bar, 'mobile top resource bar exists');
  assert.equal(data.bar.css.backgroundColor, r164Rgb(surface2), 'top bar uses surface2 same-gray background');
  assert.equal(data.bar.css.borderBottomWidth, '1px', 'top bar has only a 1px bottom divider');
  assert.equal(data.bar.css.borderBottomColor, r164Rgb(border));
  assert.equal(data.bar.css.borderTopWidth, '0px');
  assert.equal(data.bar.css.borderLeftWidth, '0px');
  assert.equal(data.bar.css.borderRightWidth, '0px');
  assert.equal(data.bar.rect.width, 390, 'top bar spans the full 390px shell width');
  assert.equal(data.bar.css.paddingLeft, '8px', 'R178: outer mobile strip starts at 8px horizontal padding');
  assert.equal(data.bar.css.paddingRight, '8px');
  assert.ok(Math.abs(data.summary.rect.height - 44) <= 0.6, `R178: top row visual height matches the official 44px touch trigger, got ${data.summary.rect.height}`);
  assert.ok(Math.abs(data.bar.rect.height - (data.summary.rect.height + 1)) <= 0.6, 'bar adds only the 1px bottom hairline below the 44px row');
  assert.equal(data.summary.css.paddingLeft, '8px', 'R178: trigger keeps its own 8px horizontal padding (16px inscription line incl. outer strip)');
  assert.equal(data.summary.css.paddingRight, '8px');
  assert.equal(data.summary.css.paddingTop, '4px');
  assert.equal(data.summary.css.paddingBottom, '4px');
  assert.equal(data.summary.css.justifyContent, 'space-between');
  assert.equal(data.summary.css.alignItems, 'center');
  assert.deepEqual(JSON.parse(data.summary.hitSlop), { top: 4, bottom: 4, left: 0, right: 0 }, 'vertical hitSlop keeps comfortable touch around the 44px visual row');
  assert.equal(data.row.css.justifyContent, 'space-between');
  assert.equal(data.summary.ariaExpanded, null, 'no intermediate collapsed/expanded layer on mobile');
  assert.equal(data.dots, 0, 'top bar never paints status dots');
  assert.equal(data.bars, 4, 'four equal host meter groups render');
  assert.equal(data.rings, 0);
  const expectedLeft = data.bar.rect.left + 16;
  assert.ok(Math.abs(data.chips[0].rect.left - expectedLeft) <= 0.75, `R178: first chip starts on the 16px inscription line ${expectedLeft}, got ${data.chips[0].rect.left}`);
  const gaps = data.chips.slice(1).map((chip, index) => chip.rect.left - data.chips[index].rect.right);
  assert.ok(gaps.every((gap) => gap > 0), `R178: chips never overlap: ${gaps.join(',')}`);
  assert.ok(Math.max(...gaps) - Math.min(...gaps) <= 1.25, `R178: space-between distributes chips evenly: ${gaps.join(',')}`);
  const lastChip = data.chips[data.chips.length - 1];
  assert.ok(lastChip.rect.right <= data.bar.rect.right - 16 + 0.75, `R178: last chip respects right inscription line`);
  for (let index = 0; index < data.chips.length; index += 1) {
    const chip = data.chips[index];
    assert.ok(chip, `chip ${index} exists`);
    assert.equal(chip.css.flexGrow, '0', 'R178: chips keep intrinsic flex-start width');
    assert.equal(chip.css.flexShrink, '1');
    assert.notEqual(chip.css.flexBasis, '0px');
    assert.equal(chip.css.minWidth, '0px');
    assert.equal(chip.css.gap, '5px');
    assert.ok(['flex-start', 'flow-start'].includes(chip.css.justifyContent), `R178: chip justifies flex-start, got ${chip.css.justifyContent}`);
    assert.ok(chip.rect.left >= expectedLeft - 0.75, `R178: chip ${index} starts before inscription line`);
    assert.ok(chip.rect.right <= data.bar.rect.right - 16 + 0.75, `R178: chip ${index} escapes right inscription line`);
    const values = R164_VALUES[chip.id];
    const peak = Math.max(values.cpu, values.mem);
    assert.equal(chip.name.text, R164_ALIASES[chip.id], '14px short alias follows the R148 alias rules');
    assert.equal(chip.name.css.fontSize, '14px');
    assert.equal(chip.name.css.fontWeight, '400');
    assert.equal(chip.name.css.color, r164Rgb(r164Gradient(peak, isDark, 'alias')), `${chip.id} alias peak ${peak}% color`);
    for (const kind of ['cpu', 'mem']) {
      const percent = values[kind];
      const metric = chip[kind];
      assert.ok(metric.track && metric.fill && metric.value, `${chip.id} ${kind} complete`);
      assert.ok(Math.abs(metric.track.rect.width - 5) <= 0.2, `${chip.id} ${kind} column width 5px`);
      assert.ok(Math.abs(metric.track.rect.height - 18) <= 0.2, `${chip.id} ${kind} track height 18px`);
      assert.equal(metric.track.css.borderRadius, '2.5px');
      if (isDark) {
        assert.ok(/^rgba\(39, 39, 42, 0\.50?2?\)$/.test(metric.track.css.backgroundColor) || metric.track.css.backgroundColor === r164Rgb(track), `dark track uses translucent border token, got ${metric.track.css.backgroundColor}`);
      } else {
        assert.equal(metric.track.css.backgroundColor, r164Rgb(track), 'light track is the approved #dedee3');
      }
      assert.equal(metric.track.css.overflow, 'hidden');
      assert.equal(metric.fill.css.backgroundColor, r164Rgb(r164Gradient(percent, isDark, 'graphic')), `${chip.id} ${kind} ${percent}% bar graphic gradient`);
      assert.ok(Math.abs(metric.fill.rect.height - (18 * percent) / 100) <= 0.7, `${chip.id} ${kind} fill rises bottom-up to ${percent}% (${metric.fill.rect.height}px)`);
      assert.equal(metric.value.text, String(percent));
      assert.equal(metric.value.css.fontSize, '11px');
      assert.equal(metric.value.css.lineHeight, '12px');
      assert.equal(metric.value.css.fontWeight, '500');
      assert.equal(metric.value.css.minWidth, '22px');
      assert.equal(metric.value.css.fontVariantNumeric, 'tabular-nums');
      assert.equal(metric.value.css.color, r164Rgb(r164Gradient(percent, isDark, 'number')), `${chip.id} ${kind} ${percent}% number gradient`);
    }
  }
}

test('R164 real Edge top slot registration: mobile registers one generic slot and cleanup removes it; wide desktop slot renders null while PC footer remains', async () => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await fx(async (options) => { await window.fixture.mountHostResources(options); }, {
    mobile: false, compact: false, themeName: 'light', hosts: R164_HOSTS, snapshots: R164_SNAPSHOTS, showTopSlot: true,
  });
  await page.getByTestId('host-resources-summary').waitFor({ state: 'visible' });
  const slotsDesktop = await fx(() => window.fixture.r164TopSlots());
  assert.deepEqual(slotsDesktop, [{ id: 'cross-host-orchestrator:mobile-resource-bar', order: 10, hasComponent: true }], 'one generic sidebar top slot contribution');
  const desktop = await fx(() => ({
    pcFooter: document.querySelectorAll('[data-testid="host-resources-bar"]').length,
    mobileTop: document.querySelectorAll('[data-testid="host-resource-bar"]').length,
    slotChildren: document.querySelector('[data-r164-slot="desktop-top"]')?.childElementCount ?? -1,
    registrations: window.fixture.r144.registrations.map((entry) => ({ kind: entry.kind, id: entry.id })),
  }));
  assert.ok(desktop.pcFooter >= 1, 'PC addSidebarFooterItem contribution is unchanged');
  assert.equal(desktop.mobileTop, 0, 'wide desktop (>640, non-compact, web) renders zero mobile top bars');
  assert.equal(desktop.slotChildren, 0, 'slot component returns null in wide PC');
  assert.equal(desktop.registrations.some((entry) => entry.kind === 'header'), false, 'no addSidebarHeaderItem is used');
  assert.ok(desktop.registrations.filter((entry) => entry.kind === 'footer').length === R164_HOSTS.length);
  await fx(() => window.fixture.r144Unmount());
  assert.deepEqual(await fx(() => window.fixture.r164TopSlots()), [], 'plugin cleanup unregisters the slot exactly');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  // Mobile registration lives on the same generic registry and renders below the official quota row.
  await page.setViewportSize({ width: 390, height: 844 });
  await r164MountMobile();
  assert.deepEqual(await fx(() => window.fixture.r164TopSlots()), [{ id: 'cross-host-orchestrator:mobile-resource-bar', order: 10, hasComponent: true }]);
  const placement = await fx(() => {
    const quota = document.querySelector('[data-r144-quota]').getBoundingClientRect();
    const bar = document.querySelector('[data-testid="host-resource-bar"]').getBoundingClientRect();
    const search = document.querySelector('[data-r144-search]').getBoundingClientRect();
    return { quotaBottom: quota.bottom, barTop: bar.top, barBottom: bar.bottom, searchTop: search.top, hostNodes: document.querySelectorAll('[data-testid^="host-resources"]').length };
  });
  assert.ok(Math.abs(placement.barTop - placement.quotaBottom) <= 1, 'top bar sits flush below the official quota row');
  assert.ok(placement.barBottom <= placement.searchTop + 0.5, 'top bar stays above the search row');
  assert.equal(placement.hostNodes, 0, 'mobile never renders the PC plural host-resources footer bar');
  await fx(() => window.fixture.r144Unmount());
  assert.deepEqual(await fx(() => window.fixture.r164TopSlots()), []);
});

test('R164 real Edge 390×844 light bars: surface2 frameless equal four columns, dual vertical columns and readable gradient numbers', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await r164MountMobile();
  const data = await r164ReadTopBar();
  r164AssertBars(data, false);
  // Spot-check the explicit 8/38/62/74/92% gradient samples that drive the screenshot.
  const byId = Object.fromEntries(data.chips.map((chip) => [chip.id, chip]));
  assert.equal(byId['srv-ben'].cpu.fill.css.backgroundColor, 'rgb(140, 146, 157)', '8% light graphic #8c929d');
  assert.equal(byId['srv-gong'].mem.fill.css.backgroundColor, 'rgb(187, 87, 12)', '74% light warning amber #bb570c');
  assert.equal(byId['srv-jia'].cpu.fill.css.backgroundColor, 'rgb(189, 33, 33)', '92% light danger red #bd2121');
  assert.equal(byId['srv-long'].cpu.fill.css.backgroundColor, 'rgb(187, 87, 12)', '74% warning amber');
  assert.equal(byId['srv-ben'].cpu.value.css.color, 'rgb(102, 102, 110)', '8% light number #66666e');
  assert.equal(byId['srv-gong'].cpu.value.css.color, 'rgb(27, 27, 30)', '62% light number near #18181b');
  assert.equal(byId['srv-gong'].name.css.color, 'rgb(187, 87, 12)', 'warning peak alias is amber');
  assert.equal(byId['srv-jia'].name.css.color, 'rgb(189, 33, 33)', 'danger peak alias is red');
  assert.equal(byId['srv-ben'].name.css.color, 'rgb(26, 26, 30)', 'normal peak alias stays theme foreground');
  await r164Screenshot('cho-r164-bars-light-390.png');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

async function r164ReadRings() {
  return await fx(() => {
    const q = (id) => document.querySelector(`[data-testid="${id}"]`);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; };
    const css = (el, props) => { const c = getComputedStyle(el); const out = {}; for (const prop of props) out[prop] = c[prop]; return out; };
    const ids = ['srv-ben', 'srv-gong', 'srv-jia', 'srv-long'];
    return {
      bars: document.querySelectorAll('[data-testid^="host-resource-bars-"]').length,
      rings: document.querySelectorAll('[data-testid^="host-resource-rings-"]').length,
      chips: ids.map((id) => {
        const out = { id, rings: null, outer: null, inner: null, cpu: null, mem: null, arcs: {} };
        const rings = q(`host-resource-rings-${id}`);
        if (!rings) return out;
        out.rings = { rect: rect(rings), css: css(rings, ['width', 'height', 'position', 'flexShrink']) };
        out.outer = { rect: rect(q(`host-resource-ring-cpu-${id}`)), css: css(q(`host-resource-ring-cpu-${id}`), ['width', 'height', 'position', 'borderRadius']) };
        out.inner = { rect: rect(q(`host-resource-ring-mem-${id}`)), css: css(q(`host-resource-ring-mem-${id}`), ['width', 'height', 'position', 'borderRadius']) };
        for (const kind of ['cpu', 'mem']) {
          const track = q(`host-resource-ring-${kind}-track-${id}`);
          out[kind] = {
            track: { rect: rect(track), css: css(track, ['width', 'height', 'borderWidth', 'borderStyle', 'borderTopColor', 'borderRadius']) },
            value: { text: q(`host-resource-value-${kind}-${id}`).textContent, css: css(q(`host-resource-value-${kind}-${id}`), ['fontSize', 'lineHeight', 'fontWeight', 'minWidth', 'color']) },
          };
        }
        out.arcs.cpu = [...document.querySelectorAll(`[data-testid^="host-resource-ring-cpu-"][data-testid$="-${id}"]`)]
          .filter((el) => /-(?:right-arc|left-arc|full)-/.test(el.getAttribute('data-testid')))
          .map((el) => ({ id: el.getAttribute('data-testid'), borderColor: getComputedStyle(el).borderTopColor, rotate: getComputedStyle(el).transform }));
        out.arcs.mem = [...document.querySelectorAll(`[data-testid^="host-resource-ring-mem-"][data-testid$="-${id}"]`)]
          .filter((el) => /-(?:right-arc|left-arc|full)-/.test(el.getAttribute('data-testid')))
          .map((el) => ({ id: el.getAttribute('data-testid'), borderColor: getComputedStyle(el).borderTopColor, rotate: getComputedStyle(el).transform }));
        out.arcs.cpuRotate = ['right-rot', 'left-rot'].map((part) => {
          const el = q(`host-resource-ring-cpu-${part}-${id}`);
          return el ? getComputedStyle(el).transform : null;
        });
        return out;
      }),
    };
  });
}

function r164AssertRings(data, isDark) {
  const trackColor = isDark ? 'rgba(39, 39, 42, 0.5)' : 'rgb(222, 222, 227)';
  assert.equal(data.bars, 0, 'bars are gone after switching to rings');
  assert.equal(data.rings, 4);
  for (const chip of data.chips) {
    assert.ok(chip.rings, `${chip.id} rings exist`);
    assert.equal(Math.round(chip.rings.rect.width), 24);
    assert.equal(Math.round(chip.rings.rect.height), 24);
    assert.equal(chip.outer.css.width, '24px');
    assert.equal(chip.outer.css.height, '24px');
    assert.equal(chip.inner.css.width, '16px', 'memory ring is 16px inside 24px CPU ring');
    assert.equal(chip.inner.css.height, '16px');
    // Concentric: both ring centres coincide, inner inset 4px.
    assert.ok(Math.abs(chip.outer.rect.cx - chip.inner.rect.cx) <= 0.6, 'outer/inner rings share the same centre x');
    assert.ok(Math.abs(chip.outer.rect.cy - chip.inner.rect.cy) <= 0.6, 'outer/inner rings share the same centre y');
    assert.ok(Math.abs(chip.inner.rect.left - chip.outer.rect.left - 4) <= 0.6, 'inner ring inset 4px');
    const values = R164_VALUES[chip.id];
    for (const kind of ['cpu', 'mem']) {
      const percent = values[kind];
      const metric = chip[kind];
      assert.equal(metric.track.css.borderWidth, '3px', `${kind} ring stroke 3px`);
      assert.equal(metric.track.css.borderStyle, 'solid');
      assert.equal(metric.track.css.borderRadius, kind === 'cpu' ? '12px' : '8px');
      if (isDark) {
        assert.ok(/^rgba\(39, 39, 42, 0\.50?2?\)$/.test(metric.track.css.borderTopColor) || metric.track.css.borderTopColor === trackColor, `dark ring track token, got ${metric.track.css.borderTopColor}`);
      } else {
        assert.equal(metric.track.css.borderTopColor, trackColor, 'light ring track #dedee3');
      }
      const expected = r164Rgb(r164Gradient(percent, isDark, 'graphic'));
      assert.ok(chip.arcs[kind].length >= 1, `${chip.id} ${kind} ${percent}% paints arc segments`);
      for (const arc of chip.arcs[kind]) {
        assert.equal(arc.borderColor, expected, `${arc.id} uses ${kind} ${percent}% intensity gradient`);
      }
      assert.equal(metric.value.text, String(percent));
      assert.equal(metric.value.css.color, r164Rgb(r164Gradient(percent, isDark, 'number')));
      assert.equal(metric.value.css.fontSize, '11px');
      assert.equal(metric.value.css.minWidth, '22px');
    }
    // 12 o'clock clockwise: the right half arc is rotated clockwise from 12 o'clock by real CSS
    // matrix transforms (not a static half-ring); an 8% arc rotates its right semicircle left by
    // -151.2°, while a 62% arc (>180°) also rotates the left semicircle.
    if (chip.id === 'srv-ben') {
      assert.notEqual(chip.arcs.cpuRotate[0], null, '8% CPU renders the right-half rotated arc');
      assert.notEqual(chip.arcs.cpuRotate[0], 'none', '8% CPU right-half arc carries a real rotation matrix');
      assert.equal(chip.arcs.cpuRotate[1], null, '8% stays within the right semicircle');
    }
    if (chip.id === 'srv-gong') {
      assert.notEqual(chip.arcs.cpuRotate[1], null, '62% CPU adds the rotated left semicircle');
      assert.notEqual(chip.arcs.cpuRotate[1], 'none', '62% CPU left-half arc carries a real rotation matrix');
    }
  }
}

test('R164 real Edge 390×844 light rings: drawer quick switch updates the top bar to 24px/16px concentric rings with gradient arcs', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await r164MountMobile();
  assert.equal((await r164ReadTopBar()).bars, 4);
  // Open the real drawer and use its quick style radio.
  await page.getByTestId('host-resource-summary').click();
  await page.getByTestId('host-resource-drawer').waitFor({ state: 'visible' });
  await page.getByTestId('host-resource-style-rings').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resource-rings-"]').length === 4);
  assert.equal(await page.getByTestId('host-resource-style-rings').getAttribute('aria-checked'), 'true');
  assert.deepEqual(await fx(() => window.fixture.r164ReadStyleStorage()), { mobileResourceBarStyle: 'rings' }, 'drawer choice persists immediately to CHO device storage');
  await page.getByTestId('host-resource-close').click();
  await page.getByTestId('host-resource-drawer').waitFor({ state: 'detached' });
  const rings = await r164ReadRings();
  // Node-side async assertion compatibility: arcs are already plain data.
  r164AssertRings(rings, false);
  await r164Screenshot('cho-r164-rings-light-390.png');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

test('R164 real Edge 390×844 dark bars+rings: dark surfaces brighten normal numbers and use dark amber/red ramps', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await r164MountMobile({ themeName: 'dark' });
  const bars = await r164ReadTopBar();
  r164AssertBars(bars, true);
  const byId = Object.fromEntries(bars.chips.map((chip) => [chip.id, chip]));
  assert.equal(byId['srv-ben'].cpu.fill.css.backgroundColor, 'rgb(124, 130, 143)', '8% dark graphic #7c828f');
  assert.equal(byId['srv-gong'].mem.fill.css.backgroundColor, 'rgb(248, 152, 34)', '74% dark warning amber #f89822');
  assert.equal(byId['srv-jia'].cpu.fill.css.backgroundColor, 'rgb(246, 86, 86)', '92% dark danger red #f65656');
  assert.equal(byId['srv-ben'].cpu.value.css.color, 'rgb(167, 173, 184)', '8% dark number #a7adb8');
  assert.equal(byId['srv-jia'].name.css.color, 'rgb(246, 86, 86)', 'dark danger peak alias follows red ramp');
  assert.equal(byId['srv-ben'].name.css.color, 'rgb(244, 244, 245)', 'dark normal alias uses theme foreground #f4f4f5');
  await r164Screenshot('cho-r164-bars-dark-390.png');
  await page.getByTestId('host-resource-summary').click();
  await page.getByTestId('host-resource-drawer').waitFor({ state: 'visible' });
  await page.getByTestId('host-resource-style-rings').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resource-rings-"]').length === 4);
  await page.getByTestId('host-resource-close').click();
  await page.getByTestId('host-resource-drawer').waitFor({ state: 'detached' });
  const rings = await r164ReadRings();
  r164AssertRings(rings, true);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

test('R164/R178 real Edge 390×844 drawer: one tap opens directly, vector Pause/Play, statusText badges, gradient bars, title-bar refresh and single-row style+interval toolbar', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await r164MountMobile();
  // Tap anywhere on the top bar: drawer opens directly with zero intermediate expanded layer.
  const barBox = await page.getByTestId('host-resource-summary').boundingBox();
  await page.mouse.click(barBox.x + barBox.width * 0.62, barBox.y + barBox.height / 2);
  await page.getByTestId('host-resource-drawer').waitFor({ state: 'visible' });
  const initial = await fx(() => {
    const q = (id) => document.querySelector(`[data-testid="${id}"]`);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const css = (el, props) => { const c = getComputedStyle(el); const out = {}; for (const prop of props) out[prop] = c[prop]; return out; };
    const drawer = q('host-resource-drawer');
    return {
      title: q('host-resource-drawer-title').textContent,
      drawer: { rect: rect(drawer), css: css(drawer, ['backgroundColor', 'borderTopLeftRadius', 'borderTopRightRadius', 'overflowY', 'width']) },
      grabber: Boolean(q('host-resource-grabber')),
      modal: Boolean(document.querySelector('[data-modal="true"]')),
      expandedRows: document.querySelectorAll('[data-testid^="host-resources-row-"]').length,
      summaryExpanded: q('host-resource-summary').getAttribute('aria-expanded'),
      overlay: css(q('host-resource-backdrop').parentElement, ['backgroundColor', 'justifyContent']),
      summaryText: q('host-resource-scheduler-summary').textContent,
      pause: { icon: q('host-resource-pause-toggle').querySelector('[data-icon]')?.getAttribute('data-icon'), text: q('host-resource-pause-toggle').textContent, label: q('host-resource-pause-toggle').getAttribute('aria-label'), css: css(q('host-resource-pause-toggle'), ['height', 'borderRadius', 'flexDirection', 'alignItems']) },
      bellText: q('host-resource-doorbell-R164')?.textContent,
      badges: Object.fromEntries(['srv-ben', 'srv-gong', 'srv-jia', 'srv-long'].map((id) => [id, { text: q(`host-resource-status-badge-${id}`).textContent, css: css(q(`host-resource-status-badge-${id}`), ['fontSize', 'fontWeight']) }])),
      cards: document.querySelectorAll('[data-testid^="host-resource-detail-"]').length,
    };
  });
  assert.equal(initial.title, '主机资源与调度');
  assert.ok(initial.modal, 'drawer renders through native RN Modal');
  assert.ok(initial.grabber);
  assert.equal(initial.expandedRows, 0, 'no intermediate expanded host list exists');
  assert.equal(initial.summaryExpanded, null);
  assert.equal(initial.drawer.rect.width, 390);
  assert.ok(Math.abs(initial.drawer.rect.bottom - 844) <= 1, 'drawer is anchored to the bottom edge');
  assert.ok(initial.drawer.rect.height <= 844 * 0.88 + 1, 'drawer bounded to <=88% viewport height');
  assert.equal(initial.drawer.css.borderTopLeftRadius, '20px');
  assert.equal(initial.drawer.css.borderTopRightRadius, '20px');
  assert.equal(initial.drawer.css.backgroundColor, 'rgb(250, 250, 250)', 'drawer uses surface1');
  assert.equal(initial.overlay.backgroundColor, 'rgba(15, 23, 42, 0.42)');
  assert.ok(initial.overlay.justifyContent === 'flex-end' || initial.overlay.justifyContent === 'flow-end', `drawer is bottom-anchored, got justify-content ${initial.overlay.justifyContent}`);
  assert.equal(initial.summaryText, '1 项任务正等主机空位 · 2 个会话在跑');
  assert.ok(initial.bellText.includes('R164 手机资源条') && initial.bellText.includes('仅公司-pc'), `doorbell card retained: ${initial.bellText}`);
  // Pause/Play uses the native monochrome vector Icon, never emoji glyphs.
  assert.equal(initial.pause.icon, 'Pause');
  assert.ok(initial.pause.text.includes('暂停唤醒'));
  assert.ok(!/[\u23F8\u23EF\u23F9\u23FA\u25B6\u25B8\u25BA\u23F5\uFE0F]/u.test(initial.pause.text));
  const pauseColors = () => fx(() => {
    const button = document.querySelector('[data-testid="host-resource-pause-toggle"]');
    return { icon: button.querySelector('[data-icon]')?.getAttribute('data-icon'), iconColor: getComputedStyle(button.querySelector('[data-icon]')).borderTopColor, text: button.textContent, calls: window.fixture.r144.controlCalls.map((entry) => entry.input) };
  });
  await page.getByTestId('host-resource-pause-toggle').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resource-pause-toggle"] [data-icon]')?.getAttribute('data-icon') === 'Play');
  const pausedState = await pauseColors();
  assert.equal(pausedState.icon, 'Play');
  assert.ok(pausedState.text.includes('恢复唤醒'));
  assert.ok(pausedState.text.includes('恢复唤醒') && !pausedState.text.includes('⏸') && !pausedState.text.includes('▶'));
  assert.deepEqual(pausedState.calls.at(-1), { action: 'set_paused', paused: true });
  assert.ok((await page.getByTestId('host-resource-scheduler-summary').textContent()).includes('自动唤醒已暂停'));
  // All buttons in the drawer are emoji-free for pause/play glyphs.
  const buttonTexts = await page.locator('[data-testid="host-resource-drawer"] [role="button"]').allTextContents();
  for (const text of buttonTexts) assert.equal(/[\u23F8\u23EF\u23F9\u23FA\u25B6\u25B8\u25BA\u23F5\uFE0F]/u.test(text), false, `button text must be emoji-free: ${text}`);
  await page.getByTestId('host-resource-pause-toggle').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resource-pause-toggle"] [data-icon]')?.getAttribute('data-icon') === 'Pause');
  // Doorbell cancel flows through set-scheduler-control and removes the card.
  await page.getByTestId('host-resource-doorbell-cancel-R164').click();
  await page.getByTestId('host-resource-doorbell-R164').waitFor({ state: 'detached' });
  const controlInputs = await fx(() => window.fixture.r144.controlCalls.map((entry) => entry.input));
  assert.ok(controlInputs.some((input) => input.action === 'cancel_doorbell' && input.controllerAgentId === 'ctrl-r164' && input.waitKey === 'R164'));
  // Cards, statusText scheduler-reason badges, and gradient progress bars/percentages.
  const expectedBadges = {
    'srv-ben': '主控机', 'srv-gong': 'CPU 偏高 · 1 在跑', 'srv-jia': '达内存安全线（留 6G 保底）· 0 在跑', 'srv-long': '可承接 · 空闲',
  };
  assert.ok(initial.cards >= 4);
  const cards = await fx(() => {
    const q = (id) => document.querySelector(`[data-testid="${id}"]`);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { width: r.width, height: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
    const css = (el, props) => { const c = getComputedStyle(el); const out = {}; for (const prop of props) out[prop] = c[prop]; return out; };
    return Object.fromEntries(['srv-ben', 'srv-gong', 'srv-jia', 'srv-long'].map((id) => {
      const out = { badge: q(`host-resource-status-badge-${id}`).textContent, badgeCss: css(q(`host-resource-status-badge-${id}`).querySelector('span'), ['fontSize', 'fontWeight']), metrics: {} };
      for (const kind of ['cpu', 'mem']) {
        const track = q(`host-resource-${kind}-bar-${id}`);
        const fill = q(`host-resource-${kind}-fill-${id}`);
        const pct = q(`host-resource-${kind}-percent-${id}`);
        out.metrics[kind] = {
          track: { rect: rect(track), css: css(track, ['height', 'borderRadius', 'backgroundColor', 'overflow']) },
          fill: { rect: rect(fill), css: css(fill, ['height', 'borderRadius', 'backgroundColor']) },
          pct: { text: pct.textContent, css: css(pct, ['color', 'fontSize', 'fontWeight', 'fontVariantNumeric']) },
          sub: q(`host-resource-${kind}-sub-${id}`).textContent,
        };
      }
      return [id, out];
    }));
  });
  for (const id of ['srv-ben', 'srv-gong', 'srv-jia', 'srv-long']) {
    assert.equal(cards[id].badge, expectedBadges[id], `${id} keeps its server statusText reason badge`);
    assert.equal(cards[id].badgeCss.fontWeight, '500', 'statusText badge keeps the compact RWS 11px/500 pill typography');
    const values = R164_VALUES[id];
    for (const kind of ['cpu', 'mem']) {
      const percent = values[kind];
      const metric = cards[id].metrics[kind];
      assert.equal(Math.round(metric.track.rect.height), 4, 'drawer progress track 4px');
      assert.equal(metric.track.css.borderRadius, '999px');
      assert.equal(metric.fill.css.backgroundColor, r164Rgb(r164Gradient(percent, false, 'graphic')), `drawer ${id} ${kind} fill ${percent}% gradient`);
      assert.ok(metric.fill.rect.width > 0, 'drawer fill has real pixels');
      assert.ok(Math.abs(metric.fill.rect.width / metric.track.rect.width - percent / 100) <= 0.04, `drawer ${id} ${kind} fill ratio ~${percent}%`);
      assert.equal(metric.pct.text, `${percent}%`);
      assert.equal(metric.pct.css.color, r164Rgb(r164Gradient(percent, false, 'number')), `drawer ${id} ${kind} percent ${percent}% gradient`);
      assert.equal(metric.pct.css.fontSize, '12.5px');
      assert.equal(metric.pct.css.fontWeight, '600');
      assert.match(metric.sub, kind === 'cpu' ? /\d+\.\d \/ 8 核/ : /\d+\.\d \/ 32\.0 GB/);
    }
  }
  // R178: refresh moved into the title bar; the bottom toolbar is one compact row with style + interval.
  const footer390 = await fx(() => {
    const q = (id) => document.querySelector(`[data-testid="${id}"]`);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const css = (el, props) => { const c = getComputedStyle(el); const out = {}; for (const prop of props) out[prop] = c[prop]; return out; };
    const group = q('host-resource-style-group');
    const bars = q('host-resource-style-bars');
    const rings = q('host-resource-style-rings');
    const interval = q('host-resource-interval-group');
    const refresh = q('host-resource-refresh');
    const footer = q('host-resource-footer');
    const close = q('host-resource-close');
    const title = q('host-resource-drawer-title');
    const header = title.parentElement;
    const drawer = q('host-resource-drawer');
    const buttons = [bars, rings].map((el) => ({ rect: rect(el), css: css(el, ['minHeight', 'height', 'paddingLeft', 'paddingRight', 'flexDirection', 'alignItems', 'justifyContent']), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, text: el.textContent, spanRects: el.querySelectorAll('span').length ? [...el.querySelectorAll('span')].map((span) => ({ rect: rect(span), lineRects: span.getClientRects().length })) : [] }));
    return {
      group: { rect: rect(group), css: css(group, ['flexDirection', 'alignItems', 'gap']), role: group.getAttribute('role'), label: group.getAttribute('aria-label') },
      buttons,
      interval: { rect: rect(interval), css: css(interval, ['flexDirection', 'height', 'padding']), ariaLabel: interval.getAttribute('aria-label') },
      footer: { rect: rect(footer), css: css(footer, ['flexDirection', 'alignItems', 'justifyContent']), containsRefresh: footer.contains(refresh), scrollWidth: footer.scrollWidth, clientWidth: footer.clientWidth },
      header: { rect: rect(header), containsRefresh: header.contains(refresh), containsClose: header.contains(close), scrollWidth: header.scrollWidth, clientWidth: header.clientWidth },
      close: { rect: rect(close) },
      refresh: { rect: rect(refresh), text: refresh.textContent.trim(), ariaLabel: refresh.getAttribute('aria-label'), icon: refresh.querySelector('[data-icon]')?.getAttribute('data-icon') ?? null },
      drawerScrollWidth: drawer.scrollWidth,
      drawerClientWidth: drawer.clientWidth,
      drawerRect: rect(drawer),
      viewportHeight: window.innerHeight,
    };
  });
  assert.equal(footer390.group.role, 'radiogroup');
  assert.equal(footer390.buttons[0].text.trim(), '双竖立柱');
  assert.equal(footer390.buttons[1].text.trim(), '双同心圆环');
  for (const button of footer390.buttons) {
    assert.ok(button.rect.height >= 36 && button.rect.height <= 44, `style radio touch height in 36–44px, got ${button.rect.height}`);
    assert.ok(button.scrollWidth <= button.clientWidth + 0.5, `style radio text fits without horizontal overflow: ${button.scrollWidth}/${button.clientWidth}`);
    for (const span of button.spanRects) assert.equal(span.lineRects, 1, 'style radio text stays single-line');
  }
  assert.ok(Math.abs(footer390.buttons[0].rect.top - footer390.buttons[1].rect.top) <= 0.5, 'both radios on one single line');
  assert.equal(footer390.footer.css.flexDirection, 'row');
  assert.equal(footer390.footer.css.alignItems, 'center');
  assert.equal(footer390.footer.css.justifyContent, 'space-between');
  assert.equal(footer390.interval.ariaLabel, '刷新间隔');
  assert.ok(Math.abs(footer390.group.rect.top - footer390.interval.rect.top) <= 0.75, `R178: style and interval groups share one row, tops ${footer390.group.rect.top}/${footer390.interval.rect.top}`);
  assert.ok(footer390.group.rect.right <= footer390.interval.rect.left + 0.75, 'R178: style group sits left of interval group without overlap');
  assert.ok(footer390.footer.rect.height <= 44, `R178: single-line footer height ${footer390.footer.rect.height}`);
  assert.ok(footer390.footer.scrollWidth <= footer390.footer.clientWidth + 0.5, 'R178: footer zero horizontal overflow');
  assert.ok(footer390.footer.rect.left <= footer390.group.rect.left + 0.5 && footer390.interval.rect.right <= footer390.footer.rect.right + 0.5, 'R178: both groups stay inside footer');
  assert.equal(footer390.header.containsRefresh, true, 'R178: manual refresh moved to title bar');
  assert.equal(footer390.header.containsClose, true);
  assert.equal(footer390.footer.containsRefresh, false, 'R178: bottom toolbar no longer contains refresh');
  assert.equal(footer390.refresh.ariaLabel, '手动刷新');
  assert.equal(footer390.refresh.icon, 'RefreshCw', 'R178: manual refresh is a vector icon button');
  assert.equal(footer390.refresh.text, '', 'R178: title-bar refresh is icon-only');
  assert.ok(Math.abs((footer390.refresh.rect.top + footer390.refresh.rect.bottom) / 2 - (footer390.close.rect.top + footer390.close.rect.bottom) / 2) <= 1, 'R178: refresh and close share the title row');
  assert.ok(footer390.header.scrollWidth <= footer390.header.clientWidth + 0.5, 'R178: title bar zero horizontal overflow');
  assert.ok(footer390.drawerScrollWidth <= footer390.drawerClientWidth + 0.5, 'drawer has zero horizontal overflow at 390px');
  assert.equal(await page.getByTestId('host-resource-style-bars').getAttribute('aria-checked'), 'true');
  assert.equal(await page.getByTestId('host-resource-style-rings').getAttribute('aria-checked'), 'false');
  assert.equal(await page.getByTestId('host-resource-interval-10').getAttribute('aria-selected'), 'true');
  await r164Screenshot('cho-r164-drawer-toggle-390.png');
  // 320px: the compact style radios and interval row still fit strictly on one line with zero overflow.
  await page.setViewportSize({ width: 320, height: 700 });
  await page.waitForTimeout(120);
  const footer320 = await fx(() => {
    const q = (id) => document.querySelector(`[data-testid="${id}"]`);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const drawer = q('host-resource-drawer');
    const group = q('host-resource-style-group');
    const interval = q('host-resource-interval-group');
    const footer = q('host-resource-footer');
    const refresh = q('host-resource-refresh');
    const close = q('host-resource-close');
    const title = q('host-resource-drawer-title');
    const header = title.parentElement;
    return {
      drawer: rect(drawer), group: rect(group), interval: rect(interval), footer: rect(footer),
      footerContainsRefresh: footer.contains(refresh),
      scrollWidth: drawer.scrollWidth, clientWidth: drawer.clientWidth,
      header: { rect: rect(header), containsRefresh: header.contains(refresh), containsClose: header.contains(close), scrollWidth: header.scrollWidth, clientWidth: header.clientWidth },
      close: rect(close),
      buttons: [q('host-resource-style-bars'), q('host-resource-style-rings')].map((el) => ({ rect: rect(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, height: rect(el).height, top: rect(el).top, spanLineRects: [...el.querySelectorAll('span')].flatMap((span) => [...span.getClientRects()].map((r) => ({ top: Math.round(r.top), height: r.height }))) })),
      intervalButtons: [...interval.querySelectorAll('[data-testid^="host-resource-interval-"]')].map((el) => ({ text: el.textContent, rect: rect(el), top: rect(el).top, height: rect(el).height })),
      refresh: rect(refresh),
    };
  });
  assert.equal(footer320.drawer.width, 320);
  assert.ok(footer320.scrollWidth <= footer320.clientWidth + 0.5, `320px drawer has zero horizontal overflow: ${footer320.scrollWidth}/${footer320.clientWidth}`);
  assert.ok(Math.abs(footer320.buttons[0].top - footer320.buttons[1].top) <= 0.5, '320px: both style radios share one row');
  for (const button of footer320.buttons) {
    assert.ok(button.height >= 36 && button.height <= 44, `320px style radio height ${button.height}`);
    assert.ok(button.scrollWidth <= button.clientWidth + 0.5, '320px style radio label fits');
    assert.ok(button.spanLineRects.length >= 1 && Math.max(...button.spanLineRects.map((r) => r.top)) - Math.min(...button.spanLineRects.map((r) => r.top)) <= 1, '320px style radio text is strictly one line');
  }
  assert.ok(Math.abs(footer320.group.top - footer320.interval.top) <= 0.75, `320px: style and interval groups stay on one row ${footer320.group.top}/${footer320.interval.top}`);
  assert.ok(footer320.group.right <= footer320.interval.left + 0.75, '320px: style and interval groups never overlap');
  assert.ok(footer320.footer.height <= 44, `320px: footer remains a compact single row ${footer320.footer.height}`);
  assert.ok(footer320.refresh.width > 0 && footer320.refresh.height > 0, '320px: title-bar refresh remains visible');
  assert.equal(footer320.header.containsRefresh, true, '320px: refresh remains in title bar');
  assert.equal(footer320.footerContainsRefresh, false);
  assert.ok(Math.abs((footer320.refresh.top + footer320.refresh.bottom) / 2 - (footer320.close.top + footer320.close.bottom) / 2) <= 1, '320px: refresh and close share one row');
  assert.ok(footer320.header.scrollWidth <= footer320.header.clientWidth + 0.5, '320px: title bar zero horizontal overflow');
  const intervalTops = footer320.intervalButtons.map((item) => item.top);
  assert.ok(Math.max(...intervalTops) - Math.min(...intervalTops) <= 0.5, '320px: 5/10/15/30s buttons remain on one row');
  for (const item of footer320.intervalButtons) {
    assert.ok(item.rect.left >= footer320.footer.left - 0.5 && item.rect.right <= footer320.footer.right + 0.5, `320px: ${item.text} stays inside footer`);
    assert.ok(item.rect.left >= footer320.interval.left - 0.5 && item.rect.right <= footer320.interval.right + 0.5, `320px: ${item.text} stays inside interval group`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(80);
  // Drawer quick switch is live and persists to CHO's own device key.
  await page.getByTestId('host-resource-style-rings').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resource-rings-"]').length === 4);
  assert.equal(await page.getByTestId('host-resource-style-rings').getAttribute('aria-checked'), 'true');
  assert.equal(await page.getByTestId('host-resource-style-bars').getAttribute('aria-checked'), 'false');
  assert.deepEqual(await fx(() => window.fixture.r164ReadStyleStorage()), { mobileResourceBarStyle: 'rings' });
  await page.getByTestId('host-resource-interval-30').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resource-interval-30"]')?.getAttribute('aria-selected') === 'true');
  assert.equal(await page.getByTestId('host-resource-interval-10').getAttribute('aria-selected'), 'false');
  await page.getByTestId('host-resource-refresh').click();
  await page.getByTestId('host-resource-close').click();
  await page.getByTestId('host-resource-drawer').waitFor({ state: 'detached' });
  assert.equal(await page.getByTestId('host-resource-summary').count(), 1, 'closing leaves the top bar mounted');
  assert.equal(await page.getByTestId('host-resource-rings-srv-ben').count(), 1);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

test('R164 real Edge settings↔drawer live sync: settings radio switches the mounted top bar, drawer switch syncs settings back without remount', async () => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await fx(async (options) => { await window.fixture.mountHostResources(options); }, {
    mobile: true, compact: true, themeName: 'light', hosts: R164_HOSTS, snapshots: R164_SNAPSHOTS,
    views: { 'srv-ben': r164ControllerView(false, true) }, showTopSlot: true, syncSettings: true,
  });
  await page.getByTestId('host-resource-summary').waitFor({ state: 'visible' });
  await page.getByTestId('mobile-resource-bar-style-control').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resource-values-"]').length === 4);
  const settingsBars = page.getByTestId('mobile-resource-bar-style-bars');
  const settingsRings = page.getByTestId('mobile-resource-bar-style-rings');
  assert.equal(await settingsBars.evaluate((el) => el.getAttribute('role')), 'radio');
  assert.equal(await settingsRings.evaluate((el) => el.getAttribute('role')), 'radio');
  assert.equal(await page.getByTestId('mobile-resource-bar-style-control').getAttribute('role'), 'radiogroup');
  assert.equal((await settingsBars.textContent()).trim(), '双竖立柱（均衡器 + 百分比）');
  assert.equal((await settingsRings.textContent()).trim(), '双同心圆环（外环 CPU、内环内存 + 百分比）');
  assert.equal(await settingsBars.getAttribute('aria-checked'), 'true');
  assert.equal(await settingsRings.getAttribute('aria-checked'), 'false');
  // Direction 1: settings -> mounted top bar.
  await settingsRings.click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resource-rings-"]').length === 4);
  assert.equal(await settingsRings.getAttribute('aria-checked'), 'true');
  assert.equal(await page.getByTestId('host-resource-style-bars').count(), 0, 'settings click updates the top bar live');
  assert.deepEqual(await fx(() => window.fixture.r164ReadStyleStorage()), { mobileResourceBarStyle: 'rings' });
  // Open the same mounted drawer: it already reflects rings.
  await page.getByTestId('host-resource-summary').click();
  await page.getByTestId('host-resource-drawer').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resource-style-rings"]')?.getAttribute('aria-checked') === 'true');
  // Direction 2: drawer -> mounted settings page (no remount, real-time).
  await page.getByTestId('host-resource-style-bars').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="mobile-resource-bar-style-bars"]')?.getAttribute('aria-checked') === 'true');
  assert.equal(await settingsRings.getAttribute('aria-checked'), 'false', 'settings radio syncs back live from the drawer');
  assert.equal(await page.getByTestId('host-resource-style-bars').getAttribute('aria-checked'), 'true');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resource-bars-"]').length === 4);
  assert.equal(await page.getByTestId('host-resource-rings-srv-ben').count(), 0, 'top bar returns to bars immediately');
  assert.deepEqual(await fx(() => window.fixture.r164ReadStyleStorage()), { mobileResourceBarStyle: 'bars' });
  await page.getByTestId('host-resource-close').click();
  await page.getByTestId('host-resource-drawer').waitFor({ state: 'detached' });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

// R168 real Edge suite: import the actual callbacks from its canonical module, then register
// every one on a real literal node:test definition in this process. No title placeholder array.
process.env.CHO_R168_VERIFY_HOST = '1';
const { R168_EDGE_CASES } = await import('./r168-pc-resource-bar.mjs');
if (R168_EDGE_CASES.length !== 8) throw new Error('R168 real Edge callback count mismatch');
process.env.CHO_R178_R2_VERIFY_HOST = '1';
const { R178_R2_EDGE_CASES, closeR178R2Browser } = await import('./r178-r2-ui-alignment.mjs');
if (R178_R2_EDGE_CASES.length !== 4) throw new Error('R178 r2 real Edge callback count mismatch');
test('R178 r2 real Edge PC footer: exact 28px trigger aligns first chip with official UsageSidebarItem content at 260/318/320/360', R178_R2_EDGE_CASES[0][1]);
test('R178 r2 real Edge mobile bar: 44px trigger left-aligns first chip with official touch UsageSidebarItem at 320/375/390', R178_R2_EDGE_CASES[1][1]);
test('R178 r2 real Edge mobile drawer: refresh moves into title bar and style + interval groups share one line at 390/375/320 with zero overflow', R178_R2_EDGE_CASES[2][1]);
test('R178 r2 real Edge PC popover: 顶栏样式 + 刷新间隔 share one row at 540/500/420 and wrap safely at 320 with zero overflow', R178_R2_EDGE_CASES[3][1]);
after(closeR178R2Browser);
test('R168/R178 real Edge footer bars dark: 260px and 318px sidebars keep exact28px official three-row rhythm, zero wrap/clip/overflow, bars default + real click opens desktop panel', R168_EDGE_CASES[0][1]);
test('R168/R178 real Edge footer rings dark: 20px outer / 13px inner pure-RN rings with 2.5px strokes; real click switch from popover updates mounted 28px footer and persists; screenshot', R168_EDGE_CASES[1][1]);
test('R168 r2 real Edge migrated scheduler controls: controller summary, per-host status badges, vector Pause/Play, doorbell cancel, interval and manual refresh remain active on the new 2×2 panel', R168_EDGE_CASES[2][1]);
test('R168 r2 real Edge degraded/fallback: unavailable orchestrator view and cpuReady:false stay honest on new footer and 2×2 cards with no crash', R168_EDGE_CASES[3][1]);
test('R168 r3 REV168-01 real Edge: viewport 420/421/460/500/540px is a genuine equal two-column grid and 419px is single column with zero horizontal overflow', R168_EDGE_CASES[4][1]);
test('R168 r3 REV168-01 real Edge: 320px narrow desktop wraps footer controls safely with zero clipped buttons and all remain clickable', R168_EDGE_CASES[5][1]);
test('R168 r3 REV168-02 real Edge: fixed header and footer with dedicated scrollable body keep every control visible and clickable for tall 12-host/6-host+4-doorbell/8-host panels and short 650–700px windows', R168_EDGE_CASES[6][1]);
test('R168 real Edge hot-reload self-heal + 540px 2×2 dark popover: stale global singleton lacking refreshOrchestratorView is replaced in place with zero page errors; controls and screenshot verified', R168_EDGE_CASES[7][1]);
