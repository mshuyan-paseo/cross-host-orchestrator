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
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { describeError } from '../../server/sanitize.ts';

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
