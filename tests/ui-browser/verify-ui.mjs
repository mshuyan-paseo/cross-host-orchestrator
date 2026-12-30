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
/** Snapshot used percentages for the legacy R164 fixture (8 / 38 / 62 / 74 / 92). */
const R164_VALUES = {
  'srv-ben': { cpu: 8, mem: 38 },
  'srv-gong': { cpu: 62, mem: 74 },
  'srv-jia': { cpu: 92, mem: 62 },
  'srv-long': { cpu: 74, mem: 38 },
};
/** R196 collapsed meters display floored physical remaining percentages (cpu: floor((1-avg)*100), mem: floor(avail/total*100)). */
const R164_REMAINING_VALUES = Object.fromEntries(Object.entries(R164_VALUES).map(([id, value]) => {
  const availMemMB = Math.round(32768 * (1 - value.mem / 100));
  return [id, { cpu: Math.floor((1 - value.cpu / 100) * 100 + 1e-9), mem: Math.floor((availMemMB / 32768) * 100 + 1e-9) }];
}));
function r164Snapshot(serverId, cpu, mem, overrides = {}) {
  return r148Snapshot(serverId, {
    cpuCores: 8, cpuUsageRatio: cpu / 100, cpuUsedCores: Number(((cpu / 100) * 8).toFixed(2)), cpuPercent: cpu, cpuReady: true,
    cpuAvg60s: cpu / 100, cpuAvg60sSpanMs: 60_000,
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
  )), R164_REMAINING_VALUES);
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


// R188 real Edge suite: frozen unified-list design supersedes the old R164/R168/R178 host-resource UI blocks.
// Settings, DND, top-slot registration and all non-resource tests above remain unchanged.
process.env.CHO_R188_VERIFY_HOST = '1';
const { R188_EDGE_CASES, closeR188Browser } = await import('./r188-capacity-ui.mjs');
if (R188_EDGE_CASES.length !== 8) throw new Error('R188 real Edge callback count mismatch');
test('R188 real Edge desktop light: quiet all-normal and mixed conclusions in one aligned list, screenshots', R188_EDGE_CASES[0][1]);
test('R188 real Edge desktop dark: quiet all-normal and mixed conclusions in one aligned list, screenshots', R188_EDGE_CASES[1][1]);
test('R188 real Edge mobile 390×844 light: quiet all-normal and mixed conclusions, 3-line tap supplement, screenshots', R188_EDGE_CASES[2][1]);
test('R188 real Edge mobile 390×844 dark: quiet all-normal and mixed conclusions, 3-line tap supplement, screenshots', R188_EDGE_CASES[3][1]);
test('R188 real Edge stress: 7 hosts with long names, 128 sessions, 100% CPU and 128.5GB usable never wrap, overflow or misalign (desktop + 390, light + dark)', R188_EDGE_CASES[4][1]);
test('R188 real Edge burst and worker scale: short-window burst shows coloured ↓ with remaining-drop explanation; worker CPU remaining battery uses 80%; tap expands at most one supplemental row', R188_EDGE_CASES[5][1]);
test('R188 real Edge reservations and header actions: gray segments follow the real ledger; refresh/pause/settings work, pause icon turns accent', R188_EDGE_CASES[6][1]);
test('R188 r2 real Edge muted rows and borderless title actions: controller/offline use one contrast-safe gray without opacity; refresh/pause/settings are quiet icons with soft hover feedback', R188_EDGE_CASES[7][1]);
after(closeR188Browser);

// R190 real Edge suite: remaining-battery numbers and graphics, ↓ burst arrow, remaining wording, screenshots.
process.env.CHO_R190_VERIFY_HOST = '1';
const { R190_EDGE_CASES, closeR190Browser } = await import('./r190-capacity-ui.mjs');
if (R190_EDGE_CASES.length !== 8) throw new Error('R190 real Edge callback count mismatch');
test('R190 real Edge desktop light and dark normal+mixed: remaining integers, battery bars, 剩余 CPU/剩余内存 headers and net GB values', R190_EDGE_CASES[0][1]);
test('R190 real Edge mobile 390 light and dark normal+mixed: single-line remaining integers and battery bars, aligned headers and GB values', R190_EDGE_CASES[1][1]);
test('R190 real Edge burst and star: ↓ arrow on burst-limited rows, remaining-drop/remaining-low explanations, partial star wording collapsed and expanded', R190_EDGE_CASES[2][1]);
test('R190 real Edge muted and offline: controller shows remaining numbers in muted token, offline shows dashes and no bars, collapsed contrast >=4.5 and borderless icons', R190_EDGE_CASES[3][1]);
test('R190 real Edge rings: concentric ring arcs strictly follow remainingCpuPercent and remainingMemPercent in both themes and form factors', R190_EDGE_CASES[4][1]);
test('R190 real Edge reservations: gray segment immediately follows net-remaining solid fill; solid+gray equals physical remaining', R190_EDGE_CASES[5][1]);
test('R190 real Edge mobile 390 stress: four hosts with 3-digit remaining 100*/100 stay single-line with zero overflow', R190_EDGE_CASES[6][1]);
test('R190 real Edge screenshots: desktop and mobile-390 × light and dark × normal/mixed/burst/muted collapsed and expanded', R190_EDGE_CASES[7][1]);
after(closeR190Browser);

// R196 real Edge suite: H1~H12 scenarios, >=40% normal guarantee, true-remaining bar + gray inside total, non-bleeding independent colours, paused/backing_off real colours.
process.env.CHO_R196_VERIFY_HOST = '1';
const { R196_EDGE_CASES, closeR196Browser } = await import('./r196-capacity-ui.mjs');
if (R196_EDGE_CASES.length !== 2) throw new Error('R196 real Edge callback count mismatch');
test('R196 real Edge desktop+mobile light+dark: H1~H12 scenarios, >=40% never coloured, physical GB floor, true-remaining bars with reserved inside total, independent CPU/memory colours', R196_EDGE_CASES[0][1]);
test('R196 real Edge 20s countdown & special states: H3 20s wait with neutral numbers, H9 paused & H11 backing_off with real-remaining colours, zero old copy', R196_EDGE_CASES[1][1]);
after(closeR196Browser);

// R200 stage 2 real Edge suite: DSH supplier policy section (available/cooldown/retired, restore,
// native tokens, mobile 390 no overflow, facts-health neutral vs warning, real index.client RPCs).
process.env.CHO_R200_VERIFY_HOST = '1';
const { R200_EDGE_CASES, closeR200Browser } = await import('./r200-dsh-policy-ui.mjs');
if (R200_EDGE_CASES.length !== 13) throw new Error('R200 real Edge callback count mismatch');
test('R200 UI desktop 1280×900 light: available / cooldown / retired render with native status tones, 「恢复可用」 only on restricted rows, screenshots', R200_EDGE_CASES[0][1]);
test('R200 UI desktop dark: same three states remain legible with dark host tokens, screenshot', R200_EDGE_CASES[1][1]);
test('R200 UI restore click: real button invokes dsh-policy-action restore, flips row to available, removes its button and updates revision; failure keeps state', R200_EDGE_CASES[2][1]);
test('R200 UI mobile 390×844 light: three states and 「恢复可用」 fit without horizontal overflow, screenshot', R200_EDGE_CASES[3][1]);
test('R200 UI mobile 390×844 dark: same states legible, screenshot', R200_EDGE_CASES[4][1]);
test('R200 UI contributes through real index.client.tsx: each host installation binds client.rpc, view call reaches get-dsh-policy-view and restore reaches dsh-policy-action', R200_EDGE_CASES[5][1]);
test('R200 UI read-only worker mirror shows state but removes restore controls', R200_EDGE_CASES[6][1]);
test('R200 UI facts health: cage without dsh-orchestrator + three healthy Windows hosts shows neutral text, no warning; one previously reporting host failing turns yellow', R200_EDGE_CASES[7][1]);
test('R200 UI legacy host without the new RPC shows a graceful inline error instead of crashing', R200_EDGE_CASES[8][1]);
test('R200 UI S1 plain Chinese reasons and errors keep raw codes only in tooltips', R200_EDGE_CASES[9][1]);
test('R200 UI S2 light warning/secondary small text reaches 4.5 contrast with host tokens', R200_EDGE_CASES[10][1]);
test('R200 UI S3 while one supplier restores every other restore button is visibly disabled with a reason', R200_EDGE_CASES[11][1]);
test('R200 UI A4 corrections and A3 legacy manual-clear cards expose count, latest correction time, halt warning', R200_EDGE_CASES[12][1]);
after(closeR200Browser);

// R250 real Edge suite: resource-bar resilience — unknown scheduler capacity never masks live direct
// snapshots; non-ready unknown rows expose concrete Chinese reasons in mobile expansion and desktop tooltip.
process.env.CHO_R250_VERIFY_HOST = '1';
const { R250_EDGE_CASES, closeR250Browser } = await import('./r250-resource-bar-resilience-ui.mjs');
if (R250_EDGE_CASES.length !== 2) throw new Error('R250 real Edge callback count mismatch');
test('R250 real Edge desktop+mobile: an empty unknown scheduler capacity never masks the live direct snapshot; real CPU/memory, bars and honest fallback note render', R250_EDGE_CASES[0][1]);
test('R250 real Edge mobile drawer + desktop tooltip: pending/unavailable/timeout/error rows keep dashes but expand and expose their concrete reason', R250_EDGE_CASES[1][1]);
after(closeR250Browser);

// R253 / REQ-39 real-click persistence: switch the mobile top resource bar to concentric rings and
// the refresh interval to 15s in the real drawer, confirm the host's device settings document holds
// both values, then clear localStorage + in-memory sync/runtime state and remount from device
// storage only. The rendered UI must stay rings + 15s instead of falling back to vertical bars/10s.
test('R253 real Edge mobile drawer: rings and 15s interval persist through device settings after clearing runtime memory and localStorage', async () => {
  const pageErrorStart = pageErrors.length;
  const consoleErrorStart = consoleErrors.length;
  try {
    await r164MountMobile();
    await page.getByTestId('host-resource-summary').click();
    await page.getByTestId('host-capacity-panel').waitFor({ state: 'visible' });
    await page.getByTestId('host-resource-settings-toggle').click();
    await page.getByTestId('host-resource-settings-row').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('host-resource-interval-3').count(), 0, 'removed non-UI 3s option must not render');
    for (const seconds of [5, 10, 15, 30]) {
      assert.equal(await page.getByTestId(`host-resource-interval-${seconds}`).count(), 1, `canonical ${seconds}s option renders`);
    }
    await page.getByTestId('host-resource-style-rings').click();
    await page.getByTestId('host-resource-interval-15').click();
    await page.waitForFunction(() => {
      const snapshot = window.fixture.stores.get('host-resources-device')?.current?.();
      return Boolean(snapshot && snapshot.status === 'ready' && snapshot.saving === false
        && snapshot.values?.style === 'rings' && snapshot.values?.intervalSec === 15);
    }, null, { timeout: 6000 });
    await page.waitForFunction(() => Boolean(
      document.querySelector('[data-testid="host-resource-rings-srv-ben"]')
      && !document.querySelector('[data-testid="host-resource-bars-srv-ben"]')
    ));
    assert.equal(await page.getByTestId('host-resource-style-rings').getAttribute('aria-selected'), 'true');
    assert.equal(await page.getByTestId('host-resource-interval-15').getAttribute('aria-selected'), 'true');
    const saved = await page.evaluate(() => {
      const snapshot = window.fixture.stores.get('host-resources-device')?.current?.();
      return snapshot ? { status: snapshot.status, values: snapshot.values, revision: snapshot.revision, saving: snapshot.saving } : null;
    });
    assert.deepEqual(saved.values, { style: 'rings', intervalSec: 15 }, 'host device document persists both rings and canonical 15s');
    assert.equal(saved.saving, false);
    const persistedRevision = saved.revision;
    // Simulate killing the JS process / clearing all web storage while the native device document survives.
    const cleared = await page.evaluate(() => {
      window.localStorage.clear();
      const syncSymbol = Symbol.for('paseo.plugin.cross-host-orchestrator.device-preferences-sync.v1');
      const holder = globalThis[syncSymbol];
      let disposed = false;
      try {
        if (holder?.api?.dispose) { holder.api.dispose(); disposed = true; }
      } catch { /* best effort */ }
      delete globalThis[syncSymbol];
      const snapshot = window.fixture.stores.get('host-resources-device')?.current?.();
      return {
        localStorageLength: window.localStorage.length,
        disposed,
        deviceSnapshot: snapshot ? { status: snapshot.status, values: snapshot.values, revision: snapshot.revision, saving: snapshot.saving } : null,
      };
    });
    assert.equal(cleared.localStorageLength, 0, 'localStorage is empty before remount');
    assert.equal(cleared.disposed, true, 'shared in-memory sync bridge was disposed');
    assert.deepEqual(cleared.deviceSnapshot.values, { style: 'rings', intervalSec: 15 });
    assert.equal(cleared.deviceSnapshot.revision, persistedRevision);
    // preserveStorage keeps only the host device document; mountHostResources still deletes the
    // shared resource/style runtime singletons, so every UI value below is rehydrated from device data.
    await r164MountMobile({ preserveStorage: true });
    await page.getByTestId('host-resource-rings-srv-ben').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('host-resource-bars-srv-ben').count(), 0, 'no fallback back to vertical bars after remount');
    const hydrated = await page.evaluate(() => {
      const runtime = globalThis[Symbol.for('paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1')];
      const styleRuntime = globalThis[Symbol.for('paseo.plugin.cross-host-orchestrator.mobile-resource-bar-style.runtime.v1')];
      const snapshot = window.fixture.stores.get('host-resources-device')?.current?.();
      return {
        intervalSec: runtime?.getState?.().intervalSec,
        style: styleRuntime?.style,
        deviceSnapshot: snapshot ? { status: snapshot.status, values: snapshot.values, revision: snapshot.revision, saving: snapshot.saving } : null,
      };
    });
    assert.equal(hydrated.style, 'rings', 'shared style runtime rehydrated rings from device settings');
    assert.equal(hydrated.intervalSec, 15, 'shared host-resources runtime rehydrated 15s from device settings');
    assert.equal(hydrated.deviceSnapshot.revision, persistedRevision, 'device hydration is read-only and does not rewrite the document');
    assert.deepEqual(hydrated.deviceSnapshot.values, { style: 'rings', intervalSec: 15 });
    await page.getByTestId('host-resource-summary').click();
    await page.getByTestId('host-capacity-panel').waitFor({ state: 'visible' });
    await page.getByTestId('host-resource-settings-toggle').click();
    await page.getByTestId('host-resource-settings-row').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('host-resource-style-rings').getAttribute('aria-selected'), 'true', 'drawer still selects rings after remount');
    assert.equal(await page.getByTestId('host-resource-style-bars').getAttribute('aria-selected'), 'false');
    assert.equal(await page.getByTestId('host-resource-interval-15').getAttribute('aria-selected'), 'true', 'drawer still selects 15s after remount');
    assert.equal(await page.getByTestId('host-resource-interval-10').getAttribute('aria-selected'), 'false');
    await fx(() => window.fixture.r144Unmount());
    assert.equal(pageErrors.length, pageErrorStart, 'R253 real UI emitted no page errors');
    assert.equal(consoleErrors.length, consoleErrorStart, 'R253 real UI emitted no console errors');
  } finally {
    await fx(() => window.fixture.r144Unmount());
  }
});
