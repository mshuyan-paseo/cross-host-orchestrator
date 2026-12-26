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

/* ------------------------------------------------------------------------------------------------
 * R144: scheme A — multi-host CPU / memory real-time monitor.
 * Real index.client contribute() per host, real client/host-resources.tsx + hook + RPC pool,
 * real headless Chromium layout/metrics/clicks at desktop 1280×800 and mobile 390×844.
 * ---------------------------------------------------------------------------------------------- */
const R144_HOSTS_DESKTOP = [
  { serverId: 'srv-laptop', label: '公司-笔记本', status: 'online' },
  { serverId: 'srv-pc', label: '公司-pc', status: 'online' },
  { serverId: 'srv-home', label: '家里-pc', status: 'online' },
  { serverId: 'srv-cage', label: '公司-pc-cage', status: 'offline' },
];
const R144_HOSTS_MOBILE = [
  { serverId: 'srv-laptop', label: '公司-笔记本', status: 'online' },
  { serverId: 'srv-pc', label: '公司-pc', status: 'online' },
  { serverId: 'srv-home', label: '家里-pc', status: 'online' },
  { serverId: 'srv-cage', label: '公司-pc-cage', status: 'online' },
];

function r144Snapshot(serverId, overrides = {}) {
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

const R144_SNAPSHOTS = {
  'srv-laptop': r144Snapshot('srv-laptop'),
  'srv-pc': r144Snapshot('srv-pc', {
    cpuCores: 16, cpuUsageRatio: 0.72, cpuUsedCores: 11.5, cpuPercent: 72,
    totalMemMB: 65536, availMemMB: 23593, usedMemMB: 41943, memUsageRatio: 41943 / 65536, memPercent: 64,
    capacityState: 'cruise',
  }),
  'srv-home': r144Snapshot('srv-home', {
    cpuUsageRatio: 0.41, cpuUsedCores: 3.3, cpuPercent: 41,
    totalMemMB: 16384, availMemMB: 1966, usedMemMB: 14418, memUsageRatio: 14418 / 16384, memPercent: 88,
    capacityState: 'full',
  }),
  'srv-cage': r144Snapshot('srv-cage', {
    cpuUsageRatio: 0.25, cpuUsedCores: 2.0, cpuPercent: 25,
    totalMemMB: 32768, availMemMB: 19661, usedMemMB: 13107, memUsageRatio: 0.4, memPercent: 40,
    capacityState: 'open',
  }),
};

test('R144 desktop 1280×800: footer placement, 4-host overview, collapse/expand, popover detail, interval switch, manual refresh and threshold colors', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await fx(async (options) => {
    await window.fixture.mountHostResources(options);
  }, { mobile: false, compact: false, themeName: 'light', hosts: R144_HOSTS_DESKTOP, snapshots: R144_SNAPSHOTS });

  const registrations = await fx(() => window.fixture.r144.registrations.map((entry) => ({ ...entry })));
  const sidebarRegs = registrations.filter((entry) => entry.kind === 'header' || entry.kind === 'footer');
  assert.equal(sidebarRegs.length, R144_HOSTS_DESKTOP.length, 'every host installation contributes exactly one sidebar item');
  assert.ok(sidebarRegs.every((entry) => entry.kind === 'footer'), 'desktop/web must mount via addSidebarFooterItem only');
  assert.ok(sidebarRegs.every((entry) => entry.id === 'host-resources' && entry.title === '多机资源'));
  assert.ok(registrations.some((entry) => entry.kind === 'settings'), 'existing settings screen stays registered');

  const card = page.getByTestId('host-resources-card');
  await card.waitFor({ state: 'visible' });
  const shell = await fx(() => {
    const q = (selector) => document.querySelector(selector);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const rowIds = ['srv-laptop', 'srv-pc', 'srv-home', 'srv-cage'];
    return {
      headerSection: Boolean(q('[data-r144-section="header"]')),
      footerSection: Boolean(q('[data-r144-section="footer"]')),
      sidebar: rect(q('[data-r144-sidebar]')),
      quota: rect(q('[data-r144-quota]')),
      footer: rect(q('[data-r144-section="footer"]')),
      card: rect(q('[data-testid="host-resources-card"]')),
      rows: Object.fromEntries(rowIds.map((id) => {
        const row = q(`[data-testid="host-resources-row-${id}"]`);
        const cpuFill = row?.querySelector('[data-testid="host-resources-row-cpu-fill"]');
        const memFill = row?.querySelector('[data-testid="host-resources-row-mem-fill"]');
        const numericSpans = row ? [...row.querySelectorAll('span')].filter((span) => /\d/.test(span.textContent ?? '')) : [];
        return [id, {
          rect: row ? rect(row) : null,
          cpuColor: cpuFill ? getComputedStyle(cpuFill).backgroundColor : null,
          memColor: memFill ? getComputedStyle(memFill).backgroundColor : null,
          numericTabular: numericSpans.length > 0 && numericSpans.every((span) => getComputedStyle(span).fontVariantNumeric === 'tabular-nums'),
        }];
      })),
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  assert.equal(shell.headerSection, false, 'desktop shell has no header item slot for this plugin');
  assert.equal(shell.footerSection, true);
  assert.ok(shell.sidebar.width > 0 && shell.sidebar.height === 800);
  assert.ok(shell.card.left >= shell.sidebar.left && shell.card.right <= shell.sidebar.right + 1, 'card fits inside desktop sidebar');
  assert.ok(shell.footer.top >= shell.quota.bottom - 1, 'footer item sits below/next to the Antigravity quota bar at the sidebar bottom');
  assert.ok(shell.footer.bottom <= 800 && shell.footer.bottom >= 780, 'footer item is anchored at the bottom of the sidebar');
  assert.ok(shell.overflowX <= 1, `desktop has no horizontal overflow: ${shell.overflowX}`);

  const expandedText = await card.textContent();
  // r4 X-04: default 320px card (measured 304px < 316px) shows compact percentages only; exact
  // used/total values stay in each row's accessibilityLabel and the detail popover (asserted below).
  for (const needle of ['主机资源', '3 在线', '每10s', '详情', '▴', '公司-笔记本', '公司-pc', '家里-pc', '公司-pc-cage', 'C32%', 'M53%', '离线']) {
    assert.ok(expandedText.includes(needle), `desktop expanded overview must show ${needle}`);
  }
  const expandedRowsA11y = await fx(() => Object.fromEntries(
    [...document.querySelectorAll('[data-testid^="host-resources-row-srv-"]')].map((row) => [row.getAttribute('data-testid'), row.getAttribute('aria-label')]),
  ));
  assert.ok(String(expandedRowsA11y['host-resources-row-srv-laptop']).includes('CPU 32%，2.6/8核，内存 53%，17.0/32G'), `desktop row a11y keeps exact used/total values: ${expandedRowsA11y['host-resources-row-srv-laptop']}`);
  assert.ok(String(expandedRowsA11y['host-resources-row-srv-pc']).includes('CPU 72%，11.5/16核，内存 64%，41.0/64G'));
  // r3 X-01: the compact visible header keeps the full Chinese wording in accessibility labels.
  const headerA11y = await fx(() => ({
    title: document.querySelector('[data-testid="host-resources-title"]')?.getAttribute('aria-label'),
    refresh: document.querySelector('[data-testid="host-resources-header-refresh"]')?.getAttribute('aria-label'),
  }));
  assert.ok(headerA11y.title.includes('多机资源，3 台在线，每10秒自动刷新'), `desktop title tooltip/a11y keeps full semantics: ${headerA11y.title}`);
  assert.equal(headerA11y.refresh, '每10秒自动刷新');
  const rowIds = ['srv-laptop', 'srv-pc', 'srv-home', 'srv-cage'];
  const allRows = await fx((ids) => ids.map((id) => {
    const row = document.querySelector(`[data-testid="host-resources-row-${id}"]`);
    if (!row) return null;
    const r = row.getBoundingClientRect();
    const c = row.closest('[data-testid="host-resources-card"]').getBoundingClientRect();
    return { id, left: r.left, right: r.right, height: r.height, cardLeft: c.left, cardRight: c.right, text: row.textContent };
  }), rowIds);
  assert.equal(allRows.filter(Boolean).length, 4, 'all four hosts render one compact row each');
  for (const row of allRows) {
    assert.ok(row.left >= row.cardLeft - 1 && row.right <= row.cardRight + 1, `row ${row.id} stays inside card width`);
    // r3 Y-01: strict single-line restored — the default 320px PC row must stay <= 30px.
    assert.ok(row.height > 0 && row.height <= 30, `row ${row.id} must stay strict single-line <= 30px (${row.height}px)`);
  }
  assert.equal(await fx(() => document.querySelector('[data-testid="host-resources-row-srv-cage"]')?.textContent.includes('离线')), true);
  // r2 M-04 threshold colors: semantic green <65%, yellow/amber 65–84%, red >=85% (from theme.colors).
  assert.equal(shell.rows['srv-laptop'].cpuColor, 'rgb(32, 116, 74)', 'normal CPU bar uses semantic green theme color');
  assert.equal(shell.rows['srv-pc'].cpuColor, 'rgb(212, 164, 74)', '72% CPU bar uses yellow/amber warning color');
  assert.equal(shell.rows['srv-laptop'].memColor, 'rgb(32, 116, 74)');
  assert.equal(shell.rows['srv-pc'].memColor, 'rgb(32, 116, 74)');
  assert.equal(shell.rows['srv-home'].memColor, 'rgb(176, 65, 56)', '88% memory bar uses high-load red');
  assert.equal(shell.rows['srv-laptop'].numericTabular, true, 'numeric text uses tabular-nums');

  // Click collapse: compact minimized state with peak CPU/memory across online hosts (two-line at PC 320px).
  const expandedHeight = shell.card.height;
  await fx(() => document.querySelector('[data-testid="host-resources-collapse"]').click());
  const collapsed = page.getByTestId('host-resources-collapsed');
  await collapsed.waitFor({ state: 'visible' });
  assert.equal(await page.getByTestId('host-resources-card').count(), 0);
  const collapsedText = await collapsed.textContent();
  for (const needle of ['主机资源', '3 在线', '峰值 72%/88%', '10s', '▾']) {
    assert.ok(collapsedText.includes(needle), `collapsed line must show ${needle}`);
  }
  const collapsedMetrics = await fx(() => {
    const el = document.querySelector('[data-testid="host-resources-collapsed"]');
    const r = el.getBoundingClientRect();
    const peak = el.querySelector('[data-testid="host-resources-collapsed-peak"]');
    const title = el.querySelector('[data-testid="host-resources-collapsed-title"]') || [...el.querySelectorAll('span')].find((span) => /多机资源|主机资源/.test(span.textContent || ''));
    const tr = title.getBoundingClientRect();
    const pr = peak.getBoundingClientRect();
    return {
      height: r.height, width: r.width, right: r.right, overflowX: document.documentElement.scrollWidth - window.innerWidth,
      titleText: title.textContent, peakText: peak.textContent, ariaLabel: el.getAttribute('aria-label'),
      titleRect: { top: tr.top, bottom: tr.bottom }, peakRect: { top: pr.top, bottom: pr.bottom },
      sameVisualRow: tr.top < pr.bottom && pr.top < tr.bottom && Math.abs((tr.top + tr.bottom) / 2 - (pr.top + pr.bottom) / 2) <= 2.5,
    };
  });
  assert.ok(collapsedMetrics.height > 0 && collapsedMetrics.height <= 44, `collapsed state must stay strict single-line <= 44px: ${collapsedMetrics.height}`);
  assert.equal(collapsedMetrics.sameVisualRow, true, `collapsed title (${JSON.stringify(collapsedMetrics.titleRect)}) and summary (${JSON.stringify(collapsedMetrics.peakRect)}) must share one visual row`);
  assert.ok(String(collapsedMetrics.ariaLabel).includes('多机资源，3 在线，峰值 CPU 72% · 内存 88%，每10秒刷新，点击展开'), `collapsed tooltip/a11y keeps full Chinese wording: ${collapsedMetrics.ariaLabel}`);
  assert.ok(collapsedMetrics.height < expandedHeight);
  assert.ok(collapsedMetrics.overflowX <= 1);
  // Click one-line bar expands again.
  await collapsed.click();
  await page.getByTestId('host-resources-card').waitFor({ state: 'visible' });
  assert.ok((await page.getByTestId('host-resources-card').textContent()).includes('每10s'));

  // Click "详情" opens the desktop popover detail overlay.
  await page.getByTestId('host-resources-detail').click();
  const popover = page.getByTestId('host-resources-popover');
  await popover.waitFor({ state: 'visible' });
  const detailText = await popover.textContent();
  for (const needle of ['跨主机实时资源', '每 10s 自动刷新 · 刚刚更新 · 纯内存只读采集', '5s', '10s', '15s', '30s', '立即刷新', '可承接', '巡航中', '饱和', '离线']) {
    assert.ok(detailText.includes(needle), `detail popover must show ${needle}`);
  }
  assert.equal(await popover.locator('[data-testid^="host-resources-detail-host-"]').count(), 4);
  assert.ok(detailText.includes('32% · 已用 2.6 核 / 共 8 核'));
  assert.ok(detailText.includes('53% · 已用 17.0 GB / 共 32.0 GB'));
  assert.ok(detailText.includes('72% · 已用 11.5 核 / 共 16 核'));
  assert.ok(detailText.includes('88% · 已用 14.1 GB / 共 16.0 GB'));
  const popMetrics = await fx(() => {
    const pop = document.querySelector('[data-testid="r144-popover"]');
    const root = document.querySelector('[data-testid="host-resources-popover"]');
    const r = pop.getBoundingClientRect();
    const cards = [...root.querySelectorAll('[data-testid^="host-resources-detail-host-"]')];
    return {
      left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height,
      overflowXInside: root.scrollWidth - root.clientWidth,
      cardsInside: cards.every((card) => { const cr = card.getBoundingClientRect(); return cr.left >= r.left - 1 && cr.right <= r.right + 1; }),
      detailCpuColors: Object.fromEntries(cards.map((card) => [card.getAttribute('data-testid'), getComputedStyle(card.querySelector('[data-testid="host-resources-detail-bar-cpu"]') ?? card).backgroundColor])),
      detailMemColors: Object.fromEntries(cards.map((card) => [card.getAttribute('data-testid'), getComputedStyle(card.querySelector('[data-testid="host-resources-detail-bar-mem"]') ?? card).backgroundColor])),
    };
  });
  assert.ok(popMetrics.width >= 360 && popMetrics.width <= 460, `desktop popover width is bounded: ${popMetrics.width}`);
  assert.ok(popMetrics.height > 0 && popMetrics.height < 800);
  assert.ok(popMetrics.left >= shell.sidebar.right, 'desktop popover is anchored beside the sidebar');
  assert.ok(popMetrics.overflowXInside <= 1, 'detail popover content has no horizontal overflow');
  assert.equal(popMetrics.cardsInside, true);
  assert.equal(popMetrics.detailCpuColors['host-resources-detail-host-srv-pc'], 'rgb(212, 164, 74)');
  assert.equal(popMetrics.detailMemColors['host-resources-detail-host-srv-home'], 'rgb(176, 65, 56)');

  // Switch refresh interval to 5s: shared state updates subtitle and the sidebar summary behind it.
  await page.getByTestId('host-resources-interval-5').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-popover"]')?.textContent.includes('每 5s 自动刷新'));
  // PC 320px compact header shows 每5s (normal 300+ width) while mobile keeps the full 每5s刷新 wording.
  assert.ok((await page.getByTestId('host-resources-card').textContent()).includes('每5s'));
  const stored = await fx(() => { try { return window.localStorage.getItem('paseo.cross-host-orchestrator.host-resources.v1'); } catch { return null; } });
  assert.ok(stored && stored.includes('"intervalSec":5'), `refresh interval preference is stored locally: ${stored}`);

  // Manual refresh performs a real fresh RPC and renders updated values.
  const beforeManual = await fx(() => window.fixture.r144.invocations.length);
  const updatedLaptop = r144Snapshot('srv-laptop', { cpuUsageRatio: 0.35, cpuUsedCores: 2.8, cpuPercent: 35 });
  await fx(({ serverId, snapshot }) => window.fixture.r144SetSnapshot(serverId, snapshot), { serverId: 'srv-laptop', snapshot: updatedLaptop });
  await page.getByTestId('host-resources-refresh').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-detail-host-srv-laptop"]')?.textContent.includes('35% · 已用 2.8 核 / 共 8 核'));
  const afterManual = await fx(() => window.fixture.r144.invocations.length);
  assert.ok(afterManual > beforeManual, 'manual refresh invokes the host RPC executors again');
  assert.ok((await page.getByTestId('host-resources-card').textContent()).includes('35%'));
  assert.equal(await page.getByTestId('host-resources-interval-5').getAttribute('aria-pressed'), 'true');

  // Clicking the backdrop closes the popover.
  await page.getByTestId('r144-popover-backdrop').click({ position: { x: 10, y: 10 } });
  await popover.waitFor({ state: 'hidden' });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

test('R144 mobile 390×844: header placement, four hosts fully legible without overflow, collapse, 80% bottom sheet scroll and interaction', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fx(async (options) => {
    await window.fixture.mountHostResources(options);
  }, { mobile: true, compact: true, themeName: 'light', hosts: R144_HOSTS_MOBILE, snapshots: R144_SNAPSHOTS });

  const registrations = await fx(() => window.fixture.r144.registrations.map((entry) => ({ ...entry })));
  const sidebarRegs = registrations.filter((entry) => entry.kind === 'header' || entry.kind === 'footer');
  assert.equal(sidebarRegs.length, R144_HOSTS_MOBILE.length, 'every host installation contributes on mobile too');
  assert.ok(sidebarRegs.every((entry) => entry.kind === 'header'), 'iOS/Android must mount via addSidebarHeaderItem only');
  assert.ok(sidebarRegs.every((entry) => entry.id === 'host-resources' && entry.title === '多机资源'));

  const card = page.getByTestId('host-resources-card');
  await card.waitFor({ state: 'visible' });
  const mobileLayout = await fx(() => {
    const q = (selector) => document.querySelector(selector);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const cardEl = q('[data-testid="host-resources-card"]');
    const rowIds = ['srv-laptop', 'srv-pc', 'srv-home', 'srv-cage'];
    const rows = Object.fromEntries(rowIds.map((id) => {
      const row = q(`[data-testid="host-resources-row-${id}"]`);
      const spans = row ? [...row.querySelectorAll('span')] : [];
      const r = row.getBoundingClientRect();
      return [id, {
        rect: rect(row),
        text: row.textContent,
        scrollOverflow: row.scrollWidth - row.clientWidth,
        spansInside: spans.every((span) => { const sr = span.getBoundingClientRect(); return sr.left >= r.left - 1 && sr.right <= r.right + 1 && sr.width > 0 && sr.height > 0; }),
      }];
    }));
    return {
      headerSection: Boolean(q('[data-r144-section="header"]')),
      footerSection: Boolean(q('[data-r144-section="footer"]')),
      quota: rect(q('[data-r144-quota]')),
      header: rect(q('[data-r144-section="header"]')),
      search: rect(q('[data-r144-search]')),
      card: rect(cardEl),
      cardScrollOverflow: cardEl.scrollWidth - cardEl.clientWidth,
      rows,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  assert.equal(mobileLayout.headerSection, true);
  assert.equal(mobileLayout.footerSection, false, 'mobile shell has no footer item slot for this plugin');
  assert.ok(mobileLayout.header.top >= mobileLayout.quota.bottom - 1, 'mobile header item sits below the Antigravity quota bar');
  assert.ok(mobileLayout.header.bottom <= mobileLayout.search.top + 1, 'mobile header item sits above the search box');
  assert.ok(mobileLayout.card.left >= 0 && mobileLayout.card.right <= 391);
  assert.ok(mobileLayout.card.width <= 390 && mobileLayout.cardScrollOverflow <= 1, `mobile card has no horizontal overflow: ${mobileLayout.cardScrollOverflow}`);
  assert.ok(mobileLayout.overflowX <= 1, `mobile page has no horizontal overflow: ${mobileLayout.overflowX}`);
  const mobileText = await card.textContent();
  const expectedRows = {
    'srv-laptop': ['公司-笔记本', '32%', '2.6/8核', '53%', '17.0/32G'],
    'srv-pc': ['公司-pc', '72%', '11.5/16核', '64%', '41.0/64G'],
    'srv-home': ['家里-pc', '41%', '3.3/8核', '88%', '14.1/16G'],
    'srv-cage': ['公司-pc-cage', '25%', '2.0/8核', '40%', '12.8/32G'],
  };
  for (const [id, needles] of Object.entries(expectedRows)) {
    const row = mobileLayout.rows[id];
    assert.ok(row, `mobile row ${id} exists`);
    assert.ok(row.rect.height > 0 && row.rect.height <= 30, `mobile row ${id} stays single-line compact: ${row.rect.height}`);
    assert.ok(row.scrollOverflow <= 1, `mobile row ${id} has zero horizontal overflow`);
    assert.ok(row.spansInside, `row ${id} text spans stay inside the row bounds`);
    for (const needle of needles) assert.ok(row.text.includes(needle), `mobile row ${id} must clearly show ${needle}: ${row.text}`);
  }
  for (const needle of ['多机资源', '4 在线', '每10s刷新', '详情', '▴']) assert.ok(mobileText.includes(needle), `mobile header overview must show ${needle}`);

  // Collapse to a single compact line at 390px.
  await fx(() => document.querySelector('[data-testid="host-resources-collapse"]').click());
  const collapsed = page.getByTestId('host-resources-collapsed');
  await collapsed.waitFor({ state: 'visible' });
  assert.equal(await page.getByTestId('host-resources-card').count(), 0);
  const collapsedText = await collapsed.textContent();
  for (const needle of ['多机资源', '4 在线', '峰值 CPU 72% · 内存 88%', '10s', '▾']) assert.ok(collapsedText.includes(needle), `mobile collapsed line must show ${needle}`);
  const collapsedMetrics = await fx(() => {
    const el = document.querySelector('[data-testid="host-resources-collapsed"]');
    const r = el.getBoundingClientRect();
    return { height: r.height, left: r.left, right: r.right, scrollOverflow: el.scrollWidth - el.clientWidth, overflowX: document.documentElement.scrollWidth - window.innerWidth };
  });
  assert.ok(collapsedMetrics.height > 0 && collapsedMetrics.height <= 44);
  assert.ok(collapsedMetrics.left >= 0 && collapsedMetrics.right <= 390);
  assert.ok(collapsedMetrics.scrollOverflow <= 1 && collapsedMetrics.overflowX <= 1);

  // Tap the collapsed line to expand again, then open detail as an 80%-height bottom sheet.
  await collapsed.click();
  await page.getByTestId('host-resources-card').waitFor({ state: 'visible' });
  await page.getByTestId('host-resources-detail').click();
  const sheet = page.getByTestId('r144-sheet');
  await sheet.waitFor({ state: 'visible' });
  const popover = page.getByTestId('host-resources-popover');
  await popover.waitFor({ state: 'visible' });
  const sheetMetrics = await fx(() => {
    const sheetEl = document.querySelector('[data-testid="r144-sheet"]');
    const root = document.querySelector('[data-testid="host-resources-popover"]');
    const sr = sheetEl.getBoundingClientRect();
    const rr = root.getBoundingClientRect();
    const scrollViews = root.querySelectorAll('[data-scrollview="true"]');
    const sv = scrollViews[0];
    return {
      sheet: { left: sr.left, right: sr.right, top: sr.top, bottom: sr.bottom, width: sr.width, height: sr.height },
      root: { left: rr.left, right: rr.right, top: rr.top, bottom: rr.bottom, width: rr.width, height: rr.height },
      scrollCount: scrollViews.length,
      nestedScrollCount: sv ? sv.querySelectorAll('[data-scrollview="true"]').length : -1,
      scrollHeight: sv?.scrollHeight ?? 0,
      clientHeight: sv?.clientHeight ?? 0,
      scrollOverflowX: sv ? sv.scrollWidth - sv.clientWidth : 999,
      rootOverflowX: root.scrollWidth - root.clientWidth,
      cards: [...root.querySelectorAll('[data-testid^="host-resources-detail-host-"]')].map((card) => {
        const r = card.getBoundingClientRect();
        return { id: card.getAttribute('data-testid'), left: r.left, right: r.right, height: r.height, text: card.textContent };
      }),
    };
  });
  const expectedSheetHeight = 844 * 0.8;
  assert.ok(Math.abs(sheetMetrics.sheet.height - expectedSheetHeight) <= 2, `bottom sheet is 80% viewport height (${sheetMetrics.sheet.height}px)`);
  assert.ok(Math.abs(sheetMetrics.sheet.bottom - 844) <= 1, 'bottom sheet is anchored to viewport bottom');
  assert.ok(sheetMetrics.sheet.left === 0 && Math.abs(sheetMetrics.sheet.width - 390) <= 1, 'bottom sheet spans the 390px viewport');
  assert.ok(sheetMetrics.root.left >= sheetMetrics.sheet.left - 1 && sheetMetrics.root.right <= sheetMetrics.sheet.right + 1, 'popover root stays inside the sheet');
  assert.ok(sheetMetrics.rootOverflowX <= 1 && sheetMetrics.scrollOverflowX <= 1, 'sheet content has no horizontal overflow');
  assert.equal(sheetMetrics.scrollCount, 1, 'detail sheet has exactly one host ScrollView');
  assert.equal(sheetMetrics.nestedScrollCount, 0, 'detail sheet has zero nested ScrollView');
  assert.ok(sheetMetrics.scrollHeight > sheetMetrics.clientHeight, `detail content must really overflow and be scrollable: ${sheetMetrics.scrollHeight} > ${sheetMetrics.clientHeight}`);
  assert.equal(sheetMetrics.cards.length, 4);
  for (const cardInfo of sheetMetrics.cards) {
    assert.ok(cardInfo.left >= sheetMetrics.sheet.left - 1 && cardInfo.right <= sheetMetrics.sheet.right + 1, `detail card ${cardInfo.id} fits mobile width`);
  }
  const sheetText = await popover.textContent();
  for (const needle of ['跨主机实时资源', '每 10s 自动刷新 · 刚刚更新 · 纯内存只读采集', '可承接', '巡航中', '饱和']) assert.ok(sheetText.includes(needle), `mobile detail must show ${needle}`);
  assert.ok(sheetText.includes('32% · 已用 2.6 核 / 共 8 核'));
  assert.ok(sheetText.includes('53% · 已用 17.0 GB / 共 32.0 GB'));
  assert.ok(sheetText.includes('25% · 已用 2.0 核 / 共 8 核'));
  assert.ok(sheetText.includes('40% · 已用 12.8 GB / 共 32.0 GB'));

  // Real wheel scroll inside the sheet body; the header remains fixed and visible.
  const svLocator = page.locator('[data-testid="r144-sheet"] [data-scrollview="true"]');
  await svLocator.hover();
  await page.mouse.wheel(0, 420);
  await page.waitForFunction(() => (document.querySelector('[data-testid="r144-sheet"] [data-scrollview="true"]')?.scrollTop ?? 0) > 0);
  const scrollTop = await svLocator.evaluate((el) => el.scrollTop);
  assert.ok(scrollTop > 0, 'real wheel scrolling moves the detail list');
  assert.ok(await popover.getByText('跨主机实时资源').isVisible(), 'header stays visible while the list scrolls');

  // Interval switch and manual refresh from the fixed mobile header.
  await page.getByTestId('host-resources-interval-15').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-popover"]')?.textContent.includes('每 15s 自动刷新'));
  const beforeManual = await fx(() => window.fixture.r144.invocations.length);
  await fx(({ serverId, snapshot }) => window.fixture.r144SetSnapshot(serverId, snapshot), {
    serverId: 'srv-cage',
    snapshot: r144Snapshot('srv-cage', { cpuUsageRatio: 0.27, cpuUsedCores: 2.2, cpuPercent: 27, totalMemMB: 32768, availMemMB: 19661, usedMemMB: 13107, memUsageRatio: 0.4, memPercent: 40 }),
  });
  await page.getByTestId('host-resources-refresh').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-detail-host-srv-cage"]')?.textContent.includes('27% · 已用 2.2 核 / 共 8 核'));
  const afterManual = await fx(() => window.fixture.r144.invocations.length);
  assert.ok(afterManual > beforeManual, 'manual refresh from mobile drawer invokes host RPC again');
  assert.ok((await card.textContent()).includes('每15s刷新'), 'shared interval preference updates mobile overview behind drawer');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

/* ------------------------------------------------------------------------------------------------
 * R144 r2 review fixes: real layout geometry at PC sidebar 240/260/280/320px (M-01), green/yellow/red
 * threshold color (M-04), and honest CPU sampling placeholders + memory-only peak (M-03).
 * ---------------------------------------------------------------------------------------------- */
const R144_R2_STRESS_HOSTS = [
  { serverId: 'srv-laptop', label: '公司-笔记本', status: 'online' },
  { serverId: 'srv-pc', label: '公司-pc', status: 'online' },
  { serverId: 'srv-home', label: '家里-pc', status: 'online' },
  { serverId: 'srv-cage', label: '公司-pc-cage', status: 'online' },
];
const R144_R2_STRESS_SNAPSHOTS = {
  'srv-laptop': r144Snapshot('srv-laptop', {
    cpuUsageRatio: 0.88, cpuUsedCores: 7.0, cpuPercent: 88,
    memPercent: 53, memUsageRatio: 17367 / 32768,
  }),
  'srv-pc': r144Snapshot('srv-pc', {
    cpuCores: 16, cpuUsageRatio: 0.72, cpuUsedCores: 11.5, cpuPercent: 72,
    totalMemMB: 65536, availMemMB: 23593, usedMemMB: 41943, memUsageRatio: 41943 / 65536, memPercent: 64,
    capacityState: 'cruise',
  }),
  'srv-home': r144Snapshot('srv-home', {
    cpuUsageRatio: 0.41, cpuUsedCores: 3.3, cpuPercent: 41,
    totalMemMB: 16384, availMemMB: 1966, usedMemMB: 14418, memUsageRatio: 14418 / 16384, memPercent: 88,
    capacityState: 'full',
  }),
  'srv-cage': r144Snapshot('srv-cage', {
    cpuUsageRatio: 1, cpuUsedCores: 8.0, cpuPercent: 100,
    totalMemMB: 16384, availMemMB: 0, usedMemMB: 16384, memUsageRatio: 1, memPercent: 100,
  }),
};

test('R144-r2 M-01/M-04: real Edge geometry at PC sidebar 240/260/280/320px — card/rows/key children zero horizontal overflow, collapsed peak never clipped, green/yellow/red colors', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const sidebarWidth of [240, 260, 280, 320]) {
    await fx(async (options) => {
      await window.fixture.mountHostResources(options);
    }, { mobile: false, compact: false, themeName: 'light', hosts: R144_R2_STRESS_HOSTS, snapshots: R144_R2_STRESS_SNAPSHOTS, sidebarWidth });
    const card = page.getByTestId('host-resources-card');
    await card.waitFor({ state: 'visible' });
    const geometry = await fx(({ width, hostIds }) => {
      const cardEl = document.querySelector('[data-testid="host-resources-card"]');
      const sidebar = document.querySelector('[data-r144-sidebar]');
      const cardRect = cardEl.getBoundingClientRect();
      const sidebarRect = sidebar.getBoundingClientRect();
      const rows = hostIds.map((id) => {
        const row = document.querySelector(`[data-testid="host-resources-row-${id}"]`);
        const name = document.querySelector(`[data-testid="host-resources-row-name-${id}"]`);
        const rowRect = row.getBoundingClientRect();
        const nameRect = name.getBoundingClientRect();
        return {
          id,
          rowScrollOverflow: row.scrollWidth - row.clientWidth,
          rowRight: rowRect.right,
          rowHeight: rowRect.height,
          nameText: name.textContent,
          nameScrollOverflow: name.scrollWidth - name.clientWidth,
          nameLeft: nameRect.left,
          nameRight: nameRect.right,
          childSpans: [...row.querySelectorAll('span')].map((span) => {
            const rect = span.getBoundingClientRect();
            return {
              text: span.textContent,
              left: rect.left, right: rect.right, width: rect.width, height: rect.height,
              scrollOverflow: span.scrollWidth - span.clientWidth,
            };
          }),
          childViews: [...row.querySelectorAll('div')].map((view) => {
            const rect = view.getBoundingClientRect();
            return {
              testid: view.getAttribute('data-testid'),
              left: rect.left, right: rect.right, width: rect.width, height: rect.height,
              scrollOverflow: view.scrollWidth - view.clientWidth,
            };
          }),
        };
      });
      const colors = Object.fromEntries(hostIds.map((id) => {
        const row = document.querySelector(`[data-testid="host-resources-row-${id}"]`);
        return [id, {
          cpu: getComputedStyle(row.querySelector('[data-testid="host-resources-row-cpu-fill"]')).backgroundColor,
          mem: getComputedStyle(row.querySelector('[data-testid="host-resources-row-mem-fill"]')).backgroundColor,
        }];
      }));
      return {
        sidebarWidth: sidebarRect.width,
        cardLeft: cardRect.left, cardRight: cardRect.right, cardWidth: cardRect.width,
        cardClientWidth: cardEl.clientWidth, cardScrollWidth: cardEl.scrollWidth,
        cardScrollOverflow: cardEl.scrollWidth - cardEl.clientWidth,
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        rows, colors,
      };
    }, { width: sidebarWidth, hostIds: R144_R2_STRESS_HOSTS.map((h) => h.serverId) });
    assert.ok(Math.abs(geometry.sidebarWidth - sidebarWidth) <= 1, `sidebar width ${sidebarWidth} applied: ${geometry.sidebarWidth}`);
    assert.ok(geometry.docOverflow <= 0, `width ${sidebarWidth}: page has no horizontal overflow (${geometry.docOverflow})`);
    assert.ok(geometry.cardScrollOverflow <= 0, `width ${sidebarWidth}: card container overflow ${geometry.cardScrollOverflow}px (${geometry.cardScrollWidth} > ${geometry.cardClientWidth})`);
    assert.ok(geometry.cardLeft >= 0 && geometry.cardRight <= sidebarWidth + 1, `width ${sidebarWidth}: card stays inside sidebar`);
    for (const row of geometry.rows) {
      assert.equal(row.nameText, R144_R2_STRESS_HOSTS.find((h) => h.serverId === row.id).label, `width ${sidebarWidth}: host name complete, never truncated`);
      assert.ok(row.rowScrollOverflow <= 0, `width ${sidebarWidth}: row ${row.id} overflow ${row.rowScrollOverflow}px`);
      assert.ok(row.nameScrollOverflow <= 0, `width ${sidebarWidth}: host name ${row.id} clipped by ${row.nameScrollOverflow}px`);
      assert.ok(row.nameLeft >= geometry.cardLeft - 1 && row.nameRight <= geometry.cardRight + 1, `width ${sidebarWidth}: name ${row.id} stays inside card`);
      for (const child of row.childSpans) {
        assert.ok(child.left >= geometry.cardLeft - 1 && child.right <= geometry.cardRight + 1, `width ${sidebarWidth}: inline child "${child.text}" escapes card (${child.left}-${child.right} vs ${geometry.cardLeft}-${geometry.cardRight})`);
        assert.ok(child.width > 0 && child.height > 0, `width ${sidebarWidth}: inline child "${child.text}" has non-zero box`);
        assert.ok(child.scrollOverflow <= 0, `width ${sidebarWidth}: inline child "${child.text}" clipped by ${child.scrollOverflow}px`);
      }
      for (const view of row.childViews) {
        assert.ok(view.left >= geometry.cardLeft - 1 && view.right <= geometry.cardRight + 1, `width ${sidebarWidth}: metric group ${view.testid} escapes card`);
        assert.ok(view.scrollOverflow <= 0, `width ${sidebarWidth}: metric group ${view.testid} clipped by ${view.scrollOverflow}px`);
      }
    }
    // Semantic three-tier colors from theme.colors: green normal (<65), yellow warning (65-84), red danger (>=85).
    assert.equal(geometry.colors['srv-home'].cpu, 'rgb(32, 116, 74)', `width ${sidebarWidth}: 41% CPU must be semantic green`);
    assert.equal(geometry.colors['srv-home'].mem, 'rgb(176, 65, 56)', `width ${sidebarWidth}: 88% memory must be red`);
    assert.equal(geometry.colors['srv-pc'].cpu, 'rgb(212, 164, 74)', `width ${sidebarWidth}: 72% CPU must be yellow/amber`);
    assert.equal(geometry.colors['srv-cage'].cpu, 'rgb(176, 65, 56)', `width ${sidebarWidth}: 100% CPU must be red`);
    assert.equal(geometry.colors['srv-laptop'].mem, 'rgb(32, 116, 74)', `width ${sidebarWidth}: 53% memory must be semantic green`);

    // Collapse: the peak summary must fit completely (no clipping), including the longest 100%/100% values.
    await fx(() => document.querySelector('[data-testid="host-resources-collapse"]').click());
    const collapsed = page.getByTestId('host-resources-collapsed');
    await collapsed.waitFor({ state: 'visible' });
    const collapsedGeometry = await fx(() => {
      const bar = document.querySelector('[data-testid="host-resources-collapsed"]');
      const peak = document.querySelector('[data-testid="host-resources-collapsed-peak"]');
      const barRect = bar.getBoundingClientRect();
      const peakRect = peak.getBoundingClientRect();
      const spans = [...bar.querySelectorAll('span')].map((span) => {
        const rect = span.getBoundingClientRect();
        return { text: span.textContent, left: rect.left, right: rect.right, width: rect.width, height: rect.height, scrollOverflow: span.scrollWidth - span.clientWidth };
      });
      return {
        barLeft: barRect.left, barRight: barRect.right, barWidth: barRect.width, barHeight: barRect.height,
        barScrollOverflow: bar.scrollWidth - bar.clientWidth,
        peakText: peak.textContent,
        peakScrollOverflow: peak.scrollWidth - peak.clientWidth,
        peakWidth: peakRect.width, peakHeight: peakRect.height,
        peakLeft: peakRect.left, peakRight: peakRect.right,
        ariaLabel: bar.getAttribute('aria-label'),
        peakWhiteSpace: getComputedStyle(peak).whiteSpace,
        peakTextOverflow: getComputedStyle(peak).textOverflow,
        spans,
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    assert.ok(collapsedGeometry.docOverflow <= 0, `width ${sidebarWidth}: collapsed page overflow ${collapsedGeometry.docOverflow}`);
    assert.ok(collapsedGeometry.barScrollOverflow <= 0, `width ${sidebarWidth}: collapsed bar overflow ${collapsedGeometry.barScrollOverflow}px`);
    assert.ok(collapsedGeometry.barWidth <= sidebarWidth, `width ${sidebarWidth}: collapsed bar fits sidebar`);
    assert.ok(collapsedGeometry.barHeight > 0 && collapsedGeometry.barHeight <= 44, `width ${sidebarWidth}: collapsed bar must stay strict single-line <=44px (${collapsedGeometry.barHeight}px)`);
    const expectedVisiblePeak = sidebarWidth <= 280 ? 'C 100% M 100%' : '峰值 100%/100%';
    assert.equal(collapsedGeometry.peakText, expectedVisiblePeak, `width ${sidebarWidth}: compact single-line peak summary is intact: ${collapsedGeometry.peakText}`);
    assert.ok(String(collapsedGeometry.ariaLabel).includes('峰值 CPU 100% · 内存 100%') && String(collapsedGeometry.ariaLabel).includes('每10秒刷新'), `width ${sidebarWidth}: full Chinese peak/refresh wording preserved in accessibilityLabel/tooltip: ${collapsedGeometry.ariaLabel}`);
    assert.ok(collapsedGeometry.peakScrollOverflow <= 0, `width ${sidebarWidth}: collapsed peak summary clipped by ${collapsedGeometry.peakScrollOverflow}px (scrollWidth > clientWidth)`);
    assert.ok(collapsedGeometry.peakWidth > 0 && collapsedGeometry.peakHeight > 0, `width ${sidebarWidth}: peak summary visible box`);
    assert.ok(collapsedGeometry.peakLeft >= collapsedGeometry.barLeft - 1 && collapsedGeometry.peakRight <= collapsedGeometry.barRight + 1, `width ${sidebarWidth}: peak summary stays inside collapsed bar`);
    for (const span of collapsedGeometry.spans) {
      assert.ok(span.left >= collapsedGeometry.barLeft - 1 && span.right <= collapsedGeometry.barRight + 1, `width ${sidebarWidth}: collapsed child "${span.text}" escapes bar`);
      assert.ok(span.scrollOverflow <= 0, `width ${sidebarWidth}: collapsed child "${span.text}" clipped by ${span.scrollOverflow}px`);
    }
  }
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

test('R144-r2 M-03 real browser: cpuReady:false shows 采样中… / memory-only peak and never renders a fabricated 0% / 0.0核 in row, a11y label or detail', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const hosts = [{ serverId: 'srv-sampling', label: '采样中主机', status: 'online' }];
  const snapshots = {
    'srv-sampling': r144Snapshot('srv-sampling', {
      cpuReady: false, cpuUsageRatio: null, cpuUsedCores: null, cpuPercent: null,
      totalMemMB: 16384, availMemMB: 1966, usedMemMB: 14418, memUsageRatio: 14418 / 16384, memPercent: 88,
      capacityState: 'unknown',
    }),
  };
  await fx(async (options) => {
    await window.fixture.mountHostResources(options);
  }, { mobile: false, compact: false, themeName: 'light', hosts, snapshots, sidebarWidth: 320 });
  const card = page.getByTestId('host-resources-card');
  await card.waitFor({ state: 'visible' });
  const rowText = await page.getByTestId('host-resources-row-srv-sampling').textContent();
  assert.ok(rowText.includes('采样中…'), `row must show 采样中…: ${rowText}`);
  assert.ok(rowText.includes('M88%') && rowText.includes('采样中…'), `valid compact memory percentage remains visible while CPU is sampling: ${rowText}`);
  assert.equal(/0%|0\.0\//.test(rowText), false, `row must not contain fake 0% / 0.0 used cores: ${rowText}`);
  const ariaLabel = await page.getByTestId('host-resources-row-srv-sampling').getAttribute('aria-label');
  assert.ok(ariaLabel.includes('采样中…'), `aria-label announces sampling: ${ariaLabel}`);
  assert.equal(/CPU\s*0%|0\.0核|0\.0\/\d/.test(ariaLabel), false, `aria-label must not announce fake 0% / 0.0核: ${ariaLabel}`);
  assert.ok(ariaLabel.includes('内存 88%，14.1/16G'), `aria-label keeps full exact memory metrics while compact row shows percentage only: ${ariaLabel}`);

  await fx(() => document.querySelector('[data-testid="host-resources-collapse"]').click());
  const collapsed = page.getByTestId('host-resources-collapsed');
  await collapsed.waitFor({ state: 'visible' });
  const collapsedText = await collapsed.textContent();
  assert.ok(collapsedText.includes('内存峰值 88%'), `collapsed summary falls back to valid memory peak: ${collapsedText}`);
  assert.equal(/CPU/.test(collapsedText), false, `no fake CPU peak: ${collapsedText}`);
  await collapsed.click();
  await card.waitFor({ state: 'visible' });

  await page.getByTestId('host-resources-detail').click();
  const popover = page.getByTestId('host-resources-popover');
  await popover.waitFor({ state: 'visible' });
  const detailText = await popover.textContent();
  assert.ok(detailText.includes('采样中…'), `detail shows 采样中…: ${detailText}`);
  assert.ok(detailText.includes('88% · 已用 14.1 GB / 共 16.0 GB'));
  assert.equal(detailText.includes('0% ·'), false, `detail must not show fake 0%: ${detailText}`);
  assert.equal(detailText.includes('已用 0.0 核'), false, `detail must not show fake 0.0 core usage: ${detailText}`);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

/* ------------------------------------------------------------------------------------------------
 * R144 r3 X-01 + Y-01: scan EVERY visible text node inside the real card / collapsed bar (header,
 * rows, hints) at PC 240/260/280/320px and mobile 390px, and enforce strict single-line geometry.
 * ---------------------------------------------------------------------------------------------- */
const collectR3TextGeometry = (selector, scope) => fx(({ selector, scope }) => {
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

function r3TextViolations(geometry) {
  const violations = [];
  if (geometry.missing) return [`${geometry.scope}: missing container ${geometry.selector}`];
  if (!(geometry.container.scrollOverflow <= 0)) {
    violations.push(`${geometry.scope}: container horizontal overflow ${geometry.container.scrollOverflow}px (${geometry.container.scrollWidth} > ${geometry.container.clientWidth})`);
  }
  if (geometry.nodes.length === 0) violations.push(`${geometry.scope}: no visible text nodes collected`);
  for (const node of geometry.nodes) {
    if (node.scrollWidth > node.clientWidth) {
      violations.push(`${geometry.scope}: text "${node.text}" clipped horizontally (scrollWidth ${node.scrollWidth} > clientWidth ${node.clientWidth})`);
    }
    if (node.scrollHeight > node.lineHeight * 1.4 + 0.5) {
      violations.push(`${geometry.scope}: text "${node.text}" wrapped/clamped vertically (scrollHeight ${node.scrollHeight} > lineHeight*1.4 ${(node.lineHeight * 1.4).toFixed(1)}, lineHeight ${node.lineHeight.toFixed(1)}, clamp ${node.webkitLineClamp || 'none'})`);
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

test('R144-r3 X-01/Y-01: real Edge full visible-text scan + strict single-line heights and same visual row at PC 240/260/280/320px and mobile 390px', async () => {
  const violations = [];
  const cases = [
    ...[240, 260, 280, 320].map((width) => ({
      name: `PC ${width}px`, width, mobile: false, compact: false,
      hosts: R144_R2_STRESS_HOSTS, snapshots: R144_R2_STRESS_SNAPSHOTS,
      expectedFullPeak: '峰值 CPU 100% · 内存 100%', rowIds: ['srv-laptop', 'srv-pc', 'srv-home', 'srv-cage'],
    })),
    {
      name: 'mobile 390px', width: 390, mobile: true, compact: true,
      hosts: R144_HOSTS_MOBILE, snapshots: R144_SNAPSHOTS,
      expectedFullPeak: '峰值 CPU 72% · 内存 88%', rowIds: ['srv-laptop', 'srv-pc', 'srv-home', 'srv-cage'],
    },
  ];
  for (const item of cases) {
    await page.setViewportSize(item.mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 });
    await fx(async (options) => { await window.fixture.mountHostResources(options); }, {
      mobile: item.mobile, compact: item.compact, themeName: 'light', hosts: item.hosts, snapshots: item.snapshots,
      ...(item.mobile ? {} : { sidebarWidth: item.width }),
    });
    const card = page.getByTestId('host-resources-card');
    await card.waitFor({ state: 'visible' });

    const expandedGeometry = await collectR3TextGeometry('[data-testid="host-resources-card"]', `${item.name} expanded card`);
    violations.push(...r3TextViolations(expandedGeometry));
    const expanded = await fx(({ rowIds }) => {
      const cardEl = document.querySelector('[data-testid="host-resources-card"]');
      const cr = cardEl.getBoundingClientRect();
      const header = [...cardEl.querySelectorAll('[data-testid="host-resources-title"] span, [data-testid="host-resources-detail"] span, [data-testid="host-resources-collapse"] span')].map((el) => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent, testid: el.getAttribute('data-testid'), width: r.width, height: r.height };
      });
      return {
        card: { top: cr.top, bottom: cr.bottom, width: cr.width, height: cr.height },
        header,
        rows: rowIds.map((id) => {
          const row = document.querySelector(`[data-testid="host-resources-row-${id}"]`);
          if (!row) return { id, missing: true };
          const rr = row.getBoundingClientRect();
          const spans = [...row.querySelectorAll('span')].map((span) => {
            const sr = span.getBoundingClientRect();
            return { text: span.textContent, left: sr.left, right: sr.right, top: sr.top, bottom: sr.bottom, height: sr.height };
          });
          return {
            id, missing: false, left: rr.left, right: rr.right, top: rr.top, bottom: rr.bottom, width: rr.width, height: rr.height,
            text: row.textContent, aria: row.getAttribute('aria-label'), spans,
          };
        }),
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    }, { rowIds: item.rowIds });
    if (!(expanded.card.width > 0 && expanded.card.height > 0)) violations.push(`${item.name}: expanded card has invalid box ${JSON.stringify(expanded.card)}`);
    if (expanded.docOverflow > 0) violations.push(`${item.name}: expanded page horizontal overflow ${expanded.docOverflow}px`);
    if (expanded.header.length < 3) violations.push(`${item.name}: header text nodes missing (${expanded.header.length})`);
    for (const row of expanded.rows) {
      if (row.missing) { violations.push(`${item.name}: row ${row.id} missing`); continue; }
      if (!(row.height > 0 && row.height <= 30)) violations.push(`${item.name}: expanded row ${row.id} height ${row.height}px violates strict single-line <=30px`);
      if (row.left < expanded.card.left - 1 || row.right > expanded.card.right + 1) violations.push(`${item.name}: row ${row.id} escapes card horizontally`);
      for (const span of row.spans) {
        if (span.left < row.left - 1 || span.right > row.right + 1) violations.push(`${item.name}: row ${row.id} span "${span.text}" escapes row horizontally`);
        if (span.top < row.top - 1 || span.bottom > row.bottom + 1) violations.push(`${item.name}: row ${row.id} span "${span.text}" escapes row vertically (row ${row.top.toFixed(1)}..${row.bottom.toFixed(1)}, span ${span.top.toFixed(1)}..${span.bottom.toFixed(1)})`);
      }
    }

    // Collapse: strict single visual row (title + peak summary same top/bottom band), height <= 44.
    await fx(() => document.querySelector('[data-testid="host-resources-collapse"]').click());
    const collapsedLocator = page.getByTestId('host-resources-collapsed');
    await collapsedLocator.waitFor({ state: 'visible' });
    const collapsedGeometry = await collectR3TextGeometry('[data-testid="host-resources-collapsed"]', `${item.name} collapsed bar`);
    violations.push(...r3TextViolations(collapsedGeometry));
    const collapsed = await fx(() => {
      const bar = document.querySelector('[data-testid="host-resources-collapsed"]');
      const br = bar.getBoundingClientRect();
      const peak = bar.querySelector('[data-testid="host-resources-collapsed-peak"]');
      const title = bar.querySelector('[data-testid="host-resources-collapsed-title"]') || [...bar.querySelectorAll('span')].find((span) => /多机资源|主机资源/.test(span.textContent || ''));
      if (!peak || !title) return { missing: true, height: br.height };
      const pr = peak.getBoundingClientRect();
      const tr = title.getBoundingClientRect();
      const titleMid = (tr.top + tr.bottom) / 2;
      const peakMid = (pr.top + pr.bottom) / 2;
      return {
        missing: false, height: br.height, width: br.width, left: br.left, right: br.right,
        aria: bar.getAttribute('aria-label'), peakText: peak.textContent, titleText: title.textContent,
        titleRect: { top: tr.top, bottom: tr.bottom, left: tr.left, right: tr.right, height: tr.height },
        peakRect: { top: pr.top, bottom: pr.bottom, left: pr.left, right: pr.right, height: pr.height },
        centerDelta: Math.abs(titleMid - peakMid),
        verticalOverlap: Math.min(tr.bottom, pr.bottom) - Math.max(tr.top, pr.top),
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    if (collapsed.missing) {
      violations.push(`${item.name}: collapsed title/peak node missing`);
    } else {
      if (!(collapsed.height > 0 && collapsed.height <= 44)) violations.push(`${item.name}: collapsed bar height ${collapsed.height}px violates strict single-line <=44px`);
      if (!(collapsed.verticalOverlap > 0 && collapsed.centerDelta <= 2.5)) {
        violations.push(`${item.name}: collapsed title "${collapsed.titleText}" and peak "${collapsed.peakText}" vertical centers differ too much (overlap ${collapsed.verticalOverlap.toFixed(1)}, centerDelta ${collapsed.centerDelta.toFixed(1)}, title ${JSON.stringify(collapsed.titleRect)}, peak ${JSON.stringify(collapsed.peakRect)})`);
      }
      if (!String(collapsed.aria || '').includes(item.expectedFullPeak)) {
        violations.push(`${item.name}: collapsed tooltip/accessibilityLabel lost full Chinese peak semantics (expected "${item.expectedFullPeak}", got "${collapsed.aria}")`);
      }
      if (!String(collapsed.aria || '').includes('每10秒刷新')) {
        violations.push(`${item.name}: collapsed tooltip/accessibilityLabel lost full refresh semantics (got "${collapsed.aria}")`);
      }
      if (collapsed.docOverflow > 0) violations.push(`${item.name}: collapsed page horizontal overflow ${collapsed.docOverflow}px`);
    }
    await fx(() => window.fixture.r144Unmount());
  }
  assert.deepEqual(violations, [], `R144 r3 X-01/Y-01 real-browser violations:\n${violations.join('\n')}`);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

/* ------------------------------------------------------------------------------------------------
 * R144 r4 X-04: continuous PC sidebar width sweep 240..360px (step <= 2px plus explicit 281, 290,
 * 300, 307, 315, 316) under a 100%/100% worst-case load with the longest host name and largest
 * legitimate used values (16.0/16核, 64.0/64G). Every visible text node must remain unclipped and
 * every expanded row / collapsed bar must stay strict single-line at EVERY width — no threshold gaps.
 * ---------------------------------------------------------------------------------------------- */
const R144_R4_EXTREME_CPU = { cpuUsageRatio: 1, cpuPercent: 100, cpuReady: true };
const R144_R4_EXTREME_MEM = { memUsageRatio: 1, memPercent: 100, availMemMB: 0 };
const R144_R4_EXTREME_HOSTS = [
  { serverId: 'srv-laptop', label: '公司-笔记本', status: 'online' },
  { serverId: 'srv-pc', label: '公司-pc', status: 'online' },
  { serverId: 'srv-home', label: '家里-pc', status: 'online' },
  { serverId: 'srv-cage', label: '公司-pc-cage', status: 'online' },
];
const R144_R4_EXTREME_SNAPSHOTS = {
  'srv-laptop': r144Snapshot('srv-laptop', {
    ...R144_R4_EXTREME_CPU, ...R144_R4_EXTREME_MEM,
    cpuCores: 8, cpuUsedCores: 8.0, totalMemMB: 32768, usedMemMB: 32768,
  }),
  'srv-pc': r144Snapshot('srv-pc', {
    ...R144_R4_EXTREME_CPU, ...R144_R4_EXTREME_MEM,
    cpuCores: 16, cpuUsedCores: 16.0, totalMemMB: 65536, usedMemMB: 65536, capacityState: 'full',
  }),
  'srv-home': r144Snapshot('srv-home', {
    ...R144_R4_EXTREME_CPU, ...R144_R4_EXTREME_MEM,
    cpuCores: 8, cpuUsedCores: 8.0, totalMemMB: 32768, usedMemMB: 32768,
  }),
  'srv-cage': r144Snapshot('srv-cage', {
    ...R144_R4_EXTREME_CPU, ...R144_R4_EXTREME_MEM,
    cpuCores: 16, cpuUsedCores: 16.0, totalMemMB: 65536, usedMemMB: 65536, capacityState: 'full',
  }),
};

test('R144-r4 X-04: continuous real Edge sweep 240..360px (step<=2px + 281/290/300/307/315/316) under 100% extreme load — every visible text node unclipped and strict single-line at every width', async () => {
  const sweepWidths = new Set();
  for (let width = 240; width <= 360; width += 2) sweepWidths.add(width);
  for (const width of [281, 290, 300, 307, 315, 316]) sweepWidths.add(width);
  const widths = [...sweepWidths].sort((a, b) => a - b);
  assert.ok(widths.length >= 60, 'sweep covers continuous widths');
  for (let i = 1; i < widths.length; i += 1) assert.ok(widths[i] - widths[i - 1] <= 2, `sweep gap <=2px at ${widths[i - 1]}..${widths[i]}`);

  const violations = [];
  const metrics = [];
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const sidebarWidth of widths) {
    await fx(async (options) => { await window.fixture.mountHostResources(options); }, {
      mobile: false, compact: false, themeName: 'light', sidebarWidth,
      hosts: R144_R4_EXTREME_HOSTS, snapshots: R144_R4_EXTREME_SNAPSHOTS,
    });
    const card = page.getByTestId('host-resources-card');
    await card.waitFor({ state: 'visible' });

    const expandedGeometry = await collectR3TextGeometry('[data-testid="host-resources-card"]', `r4 PC ${sidebarWidth}px expanded card`);
    violations.push(...r3TextViolations(expandedGeometry));
    const expanded = await fx(({ rowIds }) => {
      const cardEl = document.querySelector('[data-testid="host-resources-card"]');
      const cr = cardEl.getBoundingClientRect();
      const rows = rowIds.map((id) => {
        const row = document.querySelector(`[data-testid="host-resources-row-${id}"]`);
        if (!row) return { id, missing: true };
        const rr = row.getBoundingClientRect();
        const name = row.querySelector(`[data-testid="host-resources-row-name-${id}"]`);
        const nr = name.getBoundingClientRect();
        return {
          id, missing: false, top: rr.top, bottom: rr.bottom, left: rr.left, right: rr.right, width: rr.width, height: rr.height,
          scrollOverflow: row.scrollWidth - row.clientWidth,
          nameText: name.textContent, aria: row.getAttribute('aria-label'),
          nameScrollOverflow: name.scrollWidth - name.clientWidth, nameClientWidth: name.clientWidth, nameScrollWidth: name.scrollWidth,
          nameHeight: nr.height, rowText: row.textContent,
        };
      });
      return {
        cardLeft: cr.left, cardRight: cr.right, cardWidth: cr.width, cardScrollOverflow: cardEl.scrollWidth - cardEl.clientWidth,
        docOverflow: document.documentElement.scrollWidth - window.innerWidth, rows,
      };
    }, { rowIds: R144_R4_EXTREME_HOSTS.map((host) => host.serverId) });
    if (!(expanded.docOverflow <= 0)) violations.push(`r4 PC ${sidebarWidth}px: document horizontal overflow ${expanded.docOverflow}px`);
    if (!(expanded.cardScrollOverflow <= 0)) violations.push(`r4 PC ${sidebarWidth}px: card horizontal overflow ${expanded.cardScrollOverflow}px`);
    for (const row of expanded.rows) {
      const expected = R144_R4_EXTREME_HOSTS.find((host) => host.serverId === row.id).label;
      if (row.missing) { violations.push(`r4 PC ${sidebarWidth}px: row ${row.id} missing`); continue; }
      if (row.nameText !== expected) violations.push(`r4 PC ${sidebarWidth}px: row ${row.id} host name changed "${row.nameText}" !== "${expected}"`);
      if (row.nameScrollWidth > row.nameClientWidth) violations.push(`r4 PC ${sidebarWidth}px: row ${row.id} name "${row.nameText}" line-clamped/truncated (scrollWidth ${row.nameScrollWidth} > clientWidth ${row.nameClientWidth})`);
      if (!(row.height > 0 && row.height <= 30)) violations.push(`r4 PC ${sidebarWidth}px: row ${row.id} height ${row.height}px violates strict single-line <=30px`);
      if (row.scrollOverflow > 0) violations.push(`r4 PC ${sidebarWidth}px: row ${row.id} horizontal overflow ${row.scrollOverflow}px`);
      if (row.left < expanded.cardLeft - 1 || row.right > expanded.cardRight + 1) violations.push(`r4 PC ${sidebarWidth}px: row ${row.id} escapes card horizontally`);
    }
    // Full Chinese/accurate semantics for the longest-name extreme host remain in accessibilityLabel.
    const cageRow = expanded.rows.find((row) => row.id === 'srv-cage');
    if (cageRow && !cageRow.missing) {
      for (const needle of ['CPU 100%', '16.0/16核', '内存 100%', '64.0/64G']) {
        if (!String(cageRow.aria || '').includes(needle)) violations.push(`r4 PC ${sidebarWidth}px: srv-cage aria-label missing "${needle}" (${cageRow.aria})`);
      }
      const showsCageUsed = cageRow.rowText.includes('16.0/16核') || cageRow.rowText.includes('64.0/64G');
      if (expanded.cardWidth < 316) {
        if (showsCageUsed) violations.push(`r4 PC ${sidebarWidth}px: measured card ${expanded.cardWidth}px < 316px must stay in micro C/M form, but used values are visible (${cageRow.rowText})`);
        if (!cageRow.rowText.includes('C100%') || !cageRow.rowText.includes('M100%')) violations.push(`r4 PC ${sidebarWidth}px: micro row must still show compact CPU/memory percentages (${cageRow.rowText})`);
      } else if (!showsCageUsed) {
        violations.push(`r4 PC ${sidebarWidth}px: measured card ${expanded.cardWidth}px >= 316px should show compact used values with headroom (${cageRow.rowText})`);
      }
    }
    const metricsEntry = { width: sidebarWidth, cardWidth: expanded.cardWidth, maxRowHeight: Math.max(...expanded.rows.map((row) => row.height)) };

    await fx(() => document.querySelector('[data-testid="host-resources-collapse"]').click());
    const collapsedLocator = page.getByTestId('host-resources-collapsed');
    await collapsedLocator.waitFor({ state: 'visible' });
    const collapsedGeometry = await collectR3TextGeometry('[data-testid="host-resources-collapsed"]', `r4 PC ${sidebarWidth}px collapsed bar`);
    violations.push(...r3TextViolations(collapsedGeometry));
    const collapsed = await fx(() => {
      const bar = document.querySelector('[data-testid="host-resources-collapsed"]');
      const br = bar.getBoundingClientRect();
      const peak = bar.querySelector('[data-testid="host-resources-collapsed-peak"]');
      const title = bar.querySelector('[data-testid="host-resources-collapsed-title"]') || [...bar.querySelectorAll('span')].find((span) => /多机资源|主机资源/.test(span.textContent || ''));
      if (!peak || !title) return { missing: true, height: br.height };
      const pr = peak.getBoundingClientRect();
      const tr = title.getBoundingClientRect();
      return {
        missing: false, height: br.height, width: br.width, peakText: peak.textContent, titleText: title.textContent,
        aria: bar.getAttribute('aria-label'),
        overlap: Math.min(tr.bottom, pr.bottom) - Math.max(tr.top, pr.top),
        centerDelta: Math.abs((tr.top + tr.bottom) / 2 - (pr.top + pr.bottom) / 2),
        peakRect: { top: pr.top, bottom: pr.bottom, left: pr.left, right: pr.right, height: pr.height },
        titleRect: { top: tr.top, bottom: tr.bottom, left: tr.left, right: tr.right, height: tr.height },
      };
    });
    if (collapsed.missing) {
      violations.push(`r4 PC ${sidebarWidth}px: collapsed title/peak missing`);
    } else {
      if (!(collapsed.height > 0 && collapsed.height <= 44)) violations.push(`r4 PC ${sidebarWidth}px: collapsed bar height ${collapsed.height}px violates strict single-line <=44px`);
      if (!(collapsed.overlap > 0 && collapsed.centerDelta <= 2.5)) violations.push(`r4 PC ${sidebarWidth}px: collapsed title/peak not same visual row (overlap ${collapsed.overlap.toFixed(1)}, centerDelta ${collapsed.centerDelta.toFixed(1)}, title ${JSON.stringify(collapsed.titleRect)}, peak ${JSON.stringify(collapsed.peakRect)})`);
      for (const needle of ['峰值 CPU 100% · 内存 100%', '每10秒刷新']) {
        if (!String(collapsed.aria || '').includes(needle)) violations.push(`r4 PC ${sidebarWidth}px: collapsed aria-label missing "${needle}" (${collapsed.aria})`);
      }
    }
    metricsEntry.collapsedHeight = collapsed.height;
    metrics.push(metricsEntry);
    await fx(() => window.fixture.r144Unmount());
  }
  assert.deepEqual(violations, [], `R144 r4 continuous sweep violations (${violations.length}) across ${widths.length} widths:\n${violations.slice(0, 60).join('\n')}${violations.length > 60 ? `\n... and ${violations.length - 60} more` : ''}`);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});
