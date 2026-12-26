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

test('R148 desktop 1280×800: frameless transparent Style A footer blends with quota/sidebar, defaults collapsed with four ultra-short host chips, whole row toggles, and clicking anywhere in expanded rows opens the detail popover', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await fx(async (options) => { await window.fixture.mountHostResources(options); }, {
    mobile: false, compact: false, themeName: 'light', hosts: R148_DESKTOP_HOSTS, snapshots: R148_SNAPSHOTS,
  });
  const registrations = await fx(() => window.fixture.r144.registrations.map((entry) => ({ ...entry })));
  const sidebarRegs = registrations.filter((entry) => entry.kind === 'header' || entry.kind === 'footer');
  assert.equal(sidebarRegs.length, R148_DESKTOP_HOSTS.length, 'every host installation contributes exactly one sidebar item');
  assert.ok(sidebarRegs.every((entry) => entry.kind === 'footer'), 'desktop/web mounts via addSidebarFooterItem only');
  assert.ok(sidebarRegs.every((entry) => entry.id === 'host-resources' && entry.title === '多机资源'));
  assert.equal(registrations.some((entry) => entry.kind === 'header'), false, 'desktop never registers a header item');
  assert.ok(registrations.some((entry) => entry.kind === 'settings'), 'existing settings screen stays registered');

  const bar = page.getByTestId('host-resources-bar');
  await bar.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-bar"]')?.textContent.includes('32/53'));
  // Default: collapsed one-line Style A summary, no expanded rows, no legacy details/collapse buttons.
  assert.equal(await page.getByTestId('host-resources-summary').count(), 1);
  assert.equal(await page.getByTestId('host-resources-detail-area').count(), 0, 'first run defaults collapsed');
  assert.equal(await page.getByTestId('host-resources-row-srv-laptop').count(), 0);
  assert.equal(await page.locator('[data-testid="host-resources-detail"], [data-testid="host-resources-collapse"], [data-testid="host-resources-collapsed"]').count(), 0, 'legacy 详情 button / chevron controls are removed');

  const collapsed = await fx(() => {
    const q = (selector) => document.querySelector(selector);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const effectiveBg = (el) => {
      let node = el;
      while (node) {
        const bg = getComputedStyle(node).backgroundColor;
        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return bg;
        node = node.parentElement;
      }
      return 'transparent';
    };
    const bordersZero = (el) => ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'].every((prop) => Number.parseFloat(getComputedStyle(el)[prop]) === 0);
    const barEl = q('[data-testid="host-resources-bar"]');
    const summary = q('[data-testid="host-resources-summary"]');
    const quota = q('[data-r144-quota]');
    const sidebar = q('[data-r144-sidebar]');
    const ids = ['srv-laptop', 'srv-pc', 'srv-home', 'srv-cage'];
    const chips = Object.fromEntries(ids.map((id) => {
      const chip = q(`[data-testid="host-resources-summary-host-${id}"]`);
      const r = chip.getBoundingClientRect();
      const spanRect = (part) => rect(chip.querySelector(`[data-testid="host-resources-summary-${part}-${id}"]`));
      return [id, {
        text: chip.textContent.replace(/\s+/g, ' ').trim(),
        overflow: chip.scrollWidth - chip.clientWidth,
        rect: rect(chip),
        nameRect: spanRect('name'), cpuRect: spanRect('cpu'), memRect: spanRect('mem'),
        cpuText: chip.querySelector(`[data-testid="host-resources-summary-cpu-${id}"]`).textContent,
        memText: chip.querySelector(`[data-testid="host-resources-summary-mem-${id}"]`).textContent,
        cpuColor: getComputedStyle(chip.querySelector(`[data-testid="host-resources-summary-cpu-${id}"]`)).color,
        memColor: getComputedStyle(chip.querySelector(`[data-testid="host-resources-summary-mem-${id}"]`)).color,
        cpuTabular: getComputedStyle(chip.querySelector(`[data-testid="host-resources-summary-cpu-${id}"]`)).fontVariantNumeric,
        memTabular: getComputedStyle(chip.querySelector(`[data-testid="host-resources-summary-mem-${id}"]`)).fontVariantNumeric,
      }];
    }));
    return {
      sidebar: rect(sidebar), quota: rect(quota), bar: rect(barEl), summary: rect(summary),
      text: barEl.textContent.replace(/\s+/g, ' ').trim(),
      ariaLabel: summary.getAttribute('aria-label'), ariaExpanded: summary.getAttribute('aria-expanded'),
      barBg: getComputedStyle(barEl).backgroundColor,
      summaryBg: getComputedStyle(summary).backgroundColor,
      barEffectiveBg: effectiveBg(barEl), quotaEffectiveBg: effectiveBg(quota), sidebarEffectiveBg: effectiveBg(sidebar),
      barBordersZero: bordersZero(barEl), summaryBordersZero: bordersZero(summary),
      barRadius: getComputedStyle(barEl).borderRadius, barOverflow: barEl.scrollWidth - barEl.clientWidth,
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      chips,
    };
  });
  assert.equal(collapsed.text.includes('多机资源'), false, `visible Style A summary must not show 多机资源: ${collapsed.text}`);
  assert.equal(collapsed.text.includes('主机资源'), false, `visible Style A summary must not show 主机资源: ${collapsed.text}`);
  assert.equal(collapsed.text.includes('在线'), false, `visible Style A summary must not show the 在线 badge: ${collapsed.text}`);
  assert.equal(collapsed.text.includes('详情'), false, `visible Style A summary must not show 详情: ${collapsed.text}`);
  for (const arrow of ['▾', '▴', '▼', '▲', '▽', '△']) {
    assert.equal(collapsed.text.includes(arrow), false, `visible Style A summary must not render arrow ${arrow}: ${collapsed.text}`);
  }
  // Four-host one-line overview with alias short names + real CPU/memory percentages, offline as —.
  assert.equal(collapsed.chips['srv-laptop'].text, '本 32/53');
  assert.equal(collapsed.chips['srv-pc'].text, '公 72/64');
  assert.equal(collapsed.chips['srv-home'].text, '家 41/88');
  assert.equal(collapsed.chips['srv-cage'].text, '笼 —/—');
  assert.equal(collapsed.chips['srv-cage'].cpuText, '—');
  assert.equal(collapsed.chips['srv-cage'].memText, '—');
  // Full Chinese semantics live in accessibilityLabel (and accessibilityState).
  for (const needle of [
    '多机资源', '3 台在线', '共 4 台主机', '每10秒刷新', '已收起', '点击展开',
    '公司-笔记本 CPU 32%，2.6/8核，内存 53%，17.0/32G',
    '公司-pc CPU 72%，11.5/16核，内存 64%，41.0/64G',
    '家里-pc CPU 41%，3.3/8核，内存 88%，14.1/16G',
    '公司-pc-cage 离线',
  ]) {
    assert.ok(String(collapsed.ariaLabel || '').includes(needle), `summary aria-label keeps full Chinese semantics (${needle}): ${collapsed.ariaLabel}`);
  }
  assert.equal(collapsed.ariaExpanded, 'false');
  // Same-background frameless Style A: no independent gray card/capsule, no border, blends with quota bar/sidebar.
  assert.equal(collapsed.barBg, 'rgba(0, 0, 0, 0)', `bar surface should be transparent: ${collapsed.barBg}`);
  assert.equal(collapsed.summaryBg, 'rgba(0, 0, 0, 0)', `summary surface should be transparent: ${collapsed.summaryBg}`);
  assert.equal(collapsed.barEffectiveBg, collapsed.quotaEffectiveBg, `bar effective background ${collapsed.barEffectiveBg} must equal the official quota bar ${collapsed.quotaEffectiveBg}`);
  assert.equal(collapsed.barEffectiveBg, collapsed.sidebarEffectiveBg, `bar effective background must equal the sidebar background ${collapsed.sidebarEffectiveBg}`);
  assert.equal(collapsed.barBordersZero, true, 'bar has zero borders');
  assert.equal(collapsed.summaryBordersZero, true, 'summary has zero borders');
  assert.equal(Number.parseFloat(collapsed.barRadius), 0, `bar has no card radius: ${collapsed.barRadius}`);
  // Geometry: strict single line <=36px at default 320px, zero clipping/overflow.
  assert.ok(collapsed.bar.width > 0 && collapsed.bar.width <= collapsed.sidebar.width, 'bar fits inside sidebar');
  assert.ok(collapsed.bar.height > 0 && collapsed.bar.height <= 36, `collapsed bar must be strict single-line <=36px (${collapsed.bar.height}px)`);
  assert.ok(collapsed.summary.height > 0 && collapsed.summary.height <= 36, `collapsed summary must be <=36px (${collapsed.summary.height}px)`);
  assert.ok(collapsed.barOverflow <= 0, `collapsed bar has no horizontal overflow (${collapsed.barOverflow})`);
  assert.ok(collapsed.docOverflow <= 0, `desktop page has no horizontal overflow (${collapsed.docOverflow})`);
  for (const [id, chip] of Object.entries(collapsed.chips)) {
    assert.ok(chip.overflow <= 0, `chip ${id} has no horizontal overflow (${chip.overflow})`);
    assert.ok(chip.rect.left >= collapsed.bar.left - 1 && chip.rect.right <= collapsed.bar.right + 1, `chip ${id} stays inside the bar`);
    const centers = [chip.nameRect, chip.cpuRect, chip.memRect].map((r) => (r.top + r.bottom) / 2);
    assert.ok(Math.max(...centers) - Math.min(...centers) <= 2.5, `chip ${id} name/CPU/memory share one visual row (center delta ${(Math.max(...centers) - Math.min(...centers)).toFixed(2)})`);
    assert.equal(chip.cpuTabular, 'tabular-nums', `chip ${id} CPU uses tabular figures`);
    assert.equal(chip.memTabular, 'tabular-nums', `chip ${id} memory uses tabular figures`);
  }
  // Per-metric colors: normal follows theme foreground (#1a1a1e), >=65 amber (#d4a44a), >=85 soft red (#b04138).
  assert.equal(collapsed.chips['srv-laptop'].cpuColor, 'rgb(26, 26, 30)', '32% CPU uses theme foreground');
  assert.equal(collapsed.chips['srv-laptop'].memColor, 'rgb(26, 26, 30)', '53% memory uses theme foreground');
  assert.equal(collapsed.chips['srv-pc'].cpuColor, 'rgb(212, 164, 74)', '72% CPU uses warm amber');
  assert.equal(collapsed.chips['srv-pc'].memColor, 'rgb(26, 26, 30)', '64% memory stays normal foreground');
  assert.equal(collapsed.chips['srv-home'].cpuColor, 'rgb(26, 26, 30)', '41% CPU stays normal foreground');
  assert.equal(collapsed.chips['srv-home'].memColor, 'rgb(176, 65, 56)', '88% memory uses soft red');
  assert.equal(collapsed.chips['srv-cage'].cpuColor, 'rgb(113, 113, 122)', 'offline placeholder is muted, never fake green 0%');
  assert.equal(collapsed.chips['srv-cage'].memColor, 'rgb(113, 113, 122)');
  const collapsedTextGeometry = await r148CollectTextGeometry('[data-testid="host-resources-bar"]', 'R148 desktop collapsed bar');
  assert.deepEqual(r148TextViolations(collapsedTextGeometry), []);

  // Clicking the whole top summary row expands the four inline host rows.
  await page.getByTestId('host-resources-summary').click();
  const detailArea = page.getByTestId('host-resources-detail-area');
  await detailArea.waitFor({ state: 'visible' });
  assert.equal(await page.getByTestId('host-resources-row-srv-laptop').count(), 1);
  const expanded = await fx(() => {
    const q = (selector) => document.querySelector(selector);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const effectiveBg = (el) => {
      let node = el;
      while (node) {
        const bg = getComputedStyle(node).backgroundColor;
        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return bg;
        node = node.parentElement;
      }
      return 'transparent';
    };
    const bordersZero = (el) => ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'].every((prop) => Number.parseFloat(getComputedStyle(el)[prop]) === 0);
    const barEl = q('[data-testid="host-resources-bar"]');
    const area = q('[data-testid="host-resources-detail-area"]');
    const summary = q('[data-testid="host-resources-summary"]');
    const quota = q('[data-r144-quota]');
    const ids = ['srv-laptop', 'srv-pc', 'srv-home', 'srv-cage'];
    const rows = Object.fromEntries(ids.map((id) => {
      const row = q(`[data-testid="host-resources-row-${id}"]`);
      const r = row.getBoundingClientRect();
      const css = (part) => {
        const el = row.querySelector(`[data-testid="host-resources-row-${part}-${id}"]`);
        return el ? { text: el.textContent.trim(), color: getComputedStyle(el).color, tabular: getComputedStyle(el).fontVariantNumeric, rect: rect(el) } : null;
      };
      return [id, {
        rect: rect(row), text: row.textContent.replace(/\s+/g, ' ').trim(), aria: row.getAttribute('aria-label'), overflow: row.scrollWidth - row.clientWidth,
        bg: getComputedStyle(row).backgroundColor, bordersZero: bordersZero(row),
        name: css('name'), cpu: css('cpu'), mem: css('mem'), cpuExact: css('cpu-exact'), memExact: css('mem-exact'),
      }];
    }));
    return {
      bar: rect(barEl), area: rect(area), summary: rect(summary),
      areaBg: getComputedStyle(area).backgroundColor, areaEffectiveBg: effectiveBg(area), quotaEffectiveBg: effectiveBg(quota),
      areaBordersZero: bordersZero(area), areaRadius: getComputedStyle(area).borderRadius, areaOverflow: area.scrollWidth - area.clientWidth,
      barOverflow: barEl.scrollWidth - barEl.clientWidth, docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      summaryAria: summary.getAttribute('aria-label'), summaryExpanded: summary.getAttribute('aria-expanded'),
      text: barEl.textContent.replace(/\s+/g, ' ').trim(), rows,
    };
  });
  assert.equal(expanded.summaryExpanded, 'true');
  assert.ok(String(expanded.summaryAria).includes('已展开') && String(expanded.summaryAria).includes('点击收起'), `expanded summary aria announces collapse action: ${expanded.summaryAria}`);
  assert.equal(expanded.areaBg, 'rgba(0, 0, 0, 0)', `expanded detail area surface should be transparent: ${expanded.areaBg}`);
  assert.equal(expanded.areaEffectiveBg, expanded.quotaEffectiveBg, 'expanded area blends with the official quota bar background');
  assert.equal(expanded.areaBordersZero, true, 'expanded area has zero borders');
  assert.equal(Number.parseFloat(expanded.areaRadius), 0, `expanded area has no card radius: ${expanded.areaRadius}`);
  assert.ok(expanded.areaOverflow <= 0 && expanded.barOverflow <= 0 && expanded.docOverflow <= 0, 'expanded layout has zero horizontal overflow');
  assert.equal(expanded.text.includes('多机资源'), false, `expanded bar visible text must not show 多机资源: ${expanded.text}`);
  assert.equal(expanded.text.includes('在线'), false, `expanded bar visible text must not show 在线: ${expanded.text}`);
  assert.equal(expanded.text.includes('详情'), false, `expanded bar visible text must not show 详情: ${expanded.text}`);
  for (const arrow of ['▾', '▴', '▼', '▲', '▽', '△']) assert.equal(expanded.text.includes(arrow), false, `expanded bar must not render arrow ${arrow}`);
  const expectedRows = {
    'srv-laptop': { text: '公司-笔记本 CPU 32% 2.6/8核 内存 53% 17.0/32G', name: '公司-笔记本', cpu: 'CPU 32%', mem: '内存 53%', cpuExact: '2.6/8核', memExact: '17.0/32G', cpuColor: 'rgb(26, 26, 30)', memColor: 'rgb(26, 26, 30)' },
    'srv-pc': { text: '公司-pc CPU 72% 11.5/16核 内存 64% 41.0/64G', name: '公司-pc', cpu: 'CPU 72%', mem: '内存 64%', cpuExact: '11.5/16核', memExact: '41.0/64G', cpuColor: 'rgb(212, 164, 74)', memColor: 'rgb(26, 26, 30)' },
    'srv-home': { text: '家里-pc CPU 41% 3.3/8核 内存 88% 14.1/16G', name: '家里-pc', cpu: 'CPU 41%', mem: '内存 88%', cpuExact: '3.3/8核', memExact: '14.1/16G', cpuColor: 'rgb(26, 26, 30)', memColor: 'rgb(176, 65, 56)' },
    'srv-cage': { text: '公司-pc-cage CPU — 内存 —', name: '公司-pc-cage', cpu: 'CPU —', mem: '内存 —', cpuExact: null, memExact: null, cpuColor: 'rgb(113, 113, 122)', memColor: 'rgb(113, 113, 122)' },
  };
  for (const [id, expected] of Object.entries(expectedRows)) {
    const row = expanded.rows[id];
    assert.equal(row.name.text, expected.name, `row ${id} shows the complete host name`);
    assert.equal(row.text, expected.text, `row ${id} shows full name + percentages (+ exact values on the default wide sidebar): ${row.text}`);
    assert.equal(row.cpu.text, expected.cpu);
    assert.equal(row.mem.text, expected.mem);
    assert.equal(row.cpu.color, expected.cpuColor, `row ${id} CPU color`);
    assert.equal(row.mem.color, expected.memColor, `row ${id} memory color`);
    assert.equal(row.cpu.tabular, 'tabular-nums');
    assert.equal(row.mem.tabular, 'tabular-nums');
    assert.equal(row.cpuExact?.text ?? null, expected.cpuExact, `row ${id} exact CPU used/total`);
    assert.equal(row.memExact?.text ?? null, expected.memExact, `row ${id} exact memory used/total`);
    assert.equal(row.bg, 'rgba(0, 0, 0, 0)', `row ${id} has no independent gray background`);
    assert.equal(row.bordersZero, true, `row ${id} has no borders`);
    assert.ok(row.overflow <= 0, `row ${id} has zero horizontal overflow (${row.overflow})`);
    assert.ok(row.rect.height > 0 && row.rect.height <= 30, `row ${id} must stay strict single-line <=30px (${row.rect.height}px)`);
    assert.ok(row.rect.left >= expanded.bar.left - 1 && row.rect.right <= expanded.bar.right + 1, `row ${id} stays inside the bar`);
  }
  for (const needle of ['公司-笔记本', 'CPU 32%', '2.6/8核', '内存 53%', '17.0/32G']) {
    assert.ok(String(expanded.rows['srv-laptop'].aria || '').includes(needle), `row aria keeps full Chinese exact semantics (${needle}): ${expanded.rows['srv-laptop'].aria}`);
  }
  assert.ok(String(expanded.rows['srv-cage'].aria || '').includes('离线'), 'offline row aria announces 离线');
  const expandedTextGeometry = await r148CollectTextGeometry('[data-testid="host-resources-bar"]', 'R148 desktop expanded bar');
  assert.deepEqual(r148TextViolations(expandedTextGeometry), []);

  // Clicking ANY point in the expanded four-host area opens the detail popover — try multiple rows/positions.
  const popover = page.getByTestId('host-resources-popover');
  for (const targetId of ['srv-laptop', 'srv-pc', 'srv-home', 'srv-cage']) {
    await page.getByTestId(`host-resources-row-${targetId}`).click();
    await popover.waitFor({ state: 'visible' });
    assert.ok((await popover.textContent()).includes('跨主机实时资源'), `clicking expanded row ${targetId} opens the detail popover`);
    await page.getByTestId('r144-popover-backdrop').click({ position: { x: 10, y: 10 } });
    await popover.waitFor({ state: 'hidden' });
  }
  // Also click the empty right-hand edge inside the expanded area (not on any text node).
  const areaBox = await detailArea.boundingBox();
  await detailArea.click({ position: { x: areaBox.width - 2, y: areaBox.height - 2 } });
  await popover.waitFor({ state: 'visible' });
  const detailText = await popover.textContent();
  for (const needle of ['跨主机实时资源', '每 10s 自动刷新 · 刚刚更新 · 纯内存只读采集', '5s', '10s', '15s', '30s', '立即刷新', '可承接', '巡航中', '饱和', '离线']) {
    assert.ok(detailText.includes(needle), `detail popover must show ${needle}`);
  }
  assert.equal(await popover.locator('[data-testid^="host-resources-detail-host-"]').count(), 4);
  for (const needle of [
    '32% · 已用 2.6 核 / 共 8 核', '53% · 已用 17.0 GB / 共 32.0 GB',
    '72% · 已用 11.5 核 / 共 16 核', '64% · 已用 41.0 GB / 共 64.0 GB',
    '41% · 已用 3.3 核 / 共 8 核', '88% · 已用 14.1 GB / 共 16.0 GB',
  ]) {
    assert.ok(detailText.includes(needle), `detail popover shows exact metrics (${needle}): ${detailText}`);
  }
  const popMetrics = await fx(() => {
    const pop = document.querySelector('[data-testid="r144-popover"]');
    const root = document.querySelector('[data-testid="host-resources-popover"]');
    const r = pop.getBoundingClientRect();
    const cards = [...root.querySelectorAll('[data-testid^="host-resources-detail-host-"]')];
    return {
      left: r.left, right: r.right, width: r.width, height: r.height,
      overflowXInside: root.scrollWidth - root.clientWidth,
      cardsInside: cards.every((card) => { const cr = card.getBoundingClientRect(); return cr.left >= r.left - 1 && cr.right <= r.right + 1; }),
      detailCpuColors: Object.fromEntries(cards.map((card) => [card.getAttribute('data-testid'), getComputedStyle(card.querySelector('[data-testid="host-resources-detail-bar-cpu"]') ?? card).backgroundColor])),
      detailMemColors: Object.fromEntries(cards.map((card) => [card.getAttribute('data-testid'), getComputedStyle(card.querySelector('[data-testid="host-resources-detail-bar-mem"]') ?? card).backgroundColor])),
    };
  });
  assert.ok(popMetrics.width >= 360 && popMetrics.width <= 460, `desktop popover width is bounded: ${popMetrics.width}`);
  assert.ok(popMetrics.height > 0 && popMetrics.height < 800);
  assert.ok(popMetrics.left >= collapsed.sidebar.right, 'desktop popover is anchored beside the sidebar');
  assert.ok(popMetrics.overflowXInside <= 1, 'detail popover content has no horizontal overflow');
  assert.equal(popMetrics.cardsInside, true);
  // R164 c-26: PC detail progress bars use the mixed usage-intensity gradient (72% amber ramp, 88% red ramp).
  assert.equal(popMetrics.detailCpuColors['host-resources-detail-host-srv-pc'], 'rgb(194, 94, 10)');
  assert.equal(popMetrics.detailMemColors['host-resources-detail-host-srv-home'], 'rgb(207, 36, 36)');

  // Interval switch stays in the detail popover: shared state + persisted preference update.
  await page.getByTestId('host-resources-interval-5').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-popover"]')?.textContent.includes('每 5s 自动刷新'));
  assert.equal(await page.getByTestId('host-resources-interval-5').getAttribute('aria-selected'), 'true');
  const stored = await fx(() => { try { return window.localStorage.getItem('paseo.cross-host-orchestrator.host-resources.v1'); } catch { return null; } });
  assert.ok(stored && stored.includes('"intervalSec":5'), `refresh interval preference is stored locally: ${stored}`);

  // Manual refresh performs a fresh RPC and updates both popover detail and the bar behind it.
  const beforeManual = await fx(() => window.fixture.r144.invocations.length);
  const updatedLaptop = r148Snapshot('srv-laptop', { cpuUsageRatio: 0.35, cpuUsedCores: 2.8, cpuPercent: 35 });
  await fx(({ serverId, snapshot }) => window.fixture.r144SetSnapshot(serverId, snapshot), { serverId: 'srv-laptop', snapshot: updatedLaptop });
  await page.getByTestId('host-resources-refresh').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-detail-host-srv-laptop"]')?.textContent.includes('35% · 已用 2.8 核 / 共 8 核'));
  const afterManual = await fx(() => window.fixture.r144.invocations.length);
  assert.ok(afterManual > beforeManual, 'manual refresh invokes the host RPC executors again');
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-bar"]')?.textContent.includes('35/53'));
  assert.ok((await page.getByTestId('host-resources-row-srv-laptop').textContent()).includes('CPU 35%'));

  // Clicking the summary row while expanded collapses again (never opens the popover).
  await page.getByTestId('r144-popover-backdrop').click({ position: { x: 10, y: 10 } });
  await popover.waitFor({ state: 'hidden' });
  await page.getByTestId('host-resources-summary').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="host-resources-detail-area"]'));
  assert.equal(await page.getByTestId('host-resources-summary').getAttribute('aria-expanded'), 'false');
  assert.equal(await popover.count(), 0, 'clicking the top summary row only toggles; it never opens the detail popover');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

test('R148 persistence: first run defaults collapsed, clicking the row expands and remembers expanded across remount, clicking again remembers collapsed', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const mount = async (preserveStorage) => {
    await fx(async (options) => { await window.fixture.mountHostResources(options); }, {
      mobile: false, compact: false, themeName: 'light', hosts: R148_DESKTOP_HOSTS, snapshots: R148_SNAPSHOTS, preserveStorage,
    });
    await page.getByTestId('host-resources-bar').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-bar"]')?.textContent.includes('32/53'));
  };
  const storedPreferences = () => fx(() => {
    try { return JSON.parse(window.localStorage.getItem('paseo.cross-host-orchestrator.host-resources.v1') || 'null'); } catch { return null; }
  });
  await mount(false);
  assert.equal(await page.getByTestId('host-resources-detail-area').count(), 0, 'first run is collapsed');
  assert.equal(await page.getByTestId('host-resources-summary').getAttribute('aria-expanded'), 'false');
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
  let stored = await storedPreferences();
  assert.equal(stored?.collapsed, false, `expanding persists collapsed:false: ${JSON.stringify(stored)}`);
  await fx(() => window.fixture.r144Unmount());
  await mount(true);
  assert.equal(await page.getByTestId('host-resources-detail-area').count(), 1, 'expanded state is remembered after remount');
  assert.equal(await page.getByTestId('host-resources-row-srv-laptop').count(), 1);
  assert.equal(await page.getByTestId('host-resources-summary').getAttribute('aria-expanded'), 'true');
  await page.getByTestId('host-resources-summary').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="host-resources-detail-area"]'));
  stored = await storedPreferences();
  assert.equal(stored?.collapsed, true, `collapsing persists collapsed:true: ${JSON.stringify(stored)}`);
  await fx(() => window.fixture.r144Unmount());
  await mount(true);
  assert.equal(await page.getByTestId('host-resources-detail-area').count(), 0, 'collapsed state is remembered after remount');
  assert.equal(await page.getByTestId('host-resources-summary').getAttribute('aria-expanded'), 'false');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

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

test('R148 sampling placeholders: cpuReady:false shows —/88 in summary and CPU — in rows, never a fabricated 0%, while valid memory and honest detail remain', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const hosts = [{ serverId: 'srv-sampling', label: '采样中主机', status: 'online' }];
  const snapshots = {
    'srv-sampling': r148Snapshot('srv-sampling', {
      cpuReady: false, cpuUsageRatio: null, cpuUsedCores: null, cpuPercent: null,
      totalMemMB: 16384, availMemMB: 1966, usedMemMB: 14418, memUsageRatio: 14418 / 16384, memPercent: 88,
      capacityState: 'unknown',
    }),
  };
  await fx(async (options) => { await window.fixture.mountHostResources(options); }, {
    mobile: false, compact: false, themeName: 'light', hosts, snapshots, sidebarWidth: 320,
  });
  const bar = page.getByTestId('host-resources-bar');
  await bar.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-bar"]')?.textContent.includes('—/88'));
  const summaryText = (await bar.textContent()).replace(/\s+/g, ' ').trim();
  assert.ok(summaryText.includes('—/88'), `summary shows — for unready CPU and valid 88 memory: ${summaryText}`);
  assert.equal(/0%|0\/|0\.0/.test(summaryText), false, `summary must not fabricate 0% / 0 / 0.0: ${summaryText}`);
  const summaryAria = await page.getByTestId('host-resources-summary').getAttribute('aria-label');
  assert.ok(String(summaryAria).includes('采样中主机 CPU 采样中…，内存 88%，14.1/16G'), `summary aria announces honest sampling + exact memory: ${summaryAria}`);
  assert.equal(/CPU\s*0%|0\.0核|0\.0\/\d/.test(String(summaryAria)), false, `summary aria must not announce fake 0%: ${summaryAria}`);

  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
  const row = page.getByTestId('host-resources-row-srv-sampling');
  const rowText = (await row.textContent()).replace(/\s+/g, ' ').trim();
  assert.ok(rowText.includes('采样中主机 CPU — 内存 88% 14.1/16G'), `row shows full name, CPU —, valid memory percentage and exact memory: ${rowText}`);
  assert.equal(/0%|0\/|0\.0/.test(rowText), false, `row must not contain fake 0% / 0.0 used values: ${rowText}`);
  const ariaLabel = await row.getAttribute('aria-label');
  assert.ok(String(ariaLabel).includes('采样中…'), `row aria-label announces sampling: ${ariaLabel}`);
  assert.equal(/CPU\s*0%|0\.0核|0\.0\/\d/.test(String(ariaLabel)), false, `row aria-label must not announce fake 0% / 0.0核: ${ariaLabel}`);
  assert.ok(String(ariaLabel).includes('内存 88%，14.1/16G'), `row aria-label keeps exact memory metrics: ${ariaLabel}`);
  const colors = await fx(() => ({
    cpu: getComputedStyle(document.querySelector('[data-testid="host-resources-row-cpu-srv-sampling"]')).color,
    mem: getComputedStyle(document.querySelector('[data-testid="host-resources-row-mem-srv-sampling"]')).color,
  }));
  assert.equal(colors.cpu, 'rgb(113, 113, 122)', 'unavailable CPU placeholder uses muted theme color');
  assert.equal(colors.mem, 'rgb(176, 65, 56)', 'valid 88% memory still uses soft red');

  await row.click();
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

test('R148 continuous real Edge sweep 240..360px (every integer width, step 1px) under 100% extreme load — collapsed Style A <=36px and expanded rows <=30px, strict single line, zero clipping/overflow, full names + percentages everywhere, exact used/total on wide widths', async () => {
  const widths = [];
  for (let width = 240; width <= 360; width += 1) widths.push(width);
  assert.equal(widths.length, 121, 'sweep covers every integer width 240..360');
  for (let i = 1; i < widths.length; i += 1) assert.equal(widths[i] - widths[i - 1], 1, 'sweep is contiguous with no gaps');

  const violations = [];
  const metrics = [];
  const hostIds = R148_EXTREME_HOSTS.map((host) => host.serverId);
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const sidebarWidth of widths) {
    await fx(async (options) => { await window.fixture.mountHostResources(options); }, {
      mobile: false, compact: false, themeName: 'light', sidebarWidth,
      hosts: R148_EXTREME_HOSTS, snapshots: R148_EXTREME_SNAPSHOTS,
    });
    const summary = page.getByTestId('host-resources-summary');
    await summary.waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-bar"]')?.textContent.includes('100/100'));
    await fx(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));

    const collapsedGeometry = await r148CollectTextGeometry('[data-testid="host-resources-bar"]', `R148 PC ${sidebarWidth}px collapsed Style A bar`);
    violations.push(...r148TextViolations(collapsedGeometry));
    const collapsed = await fx(({ hostIds: ids }) => {
      const q = (selector) => document.querySelector(selector);
      const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const bar = q('[data-testid="host-resources-bar"]');
      const summaryEl = q('[data-testid="host-resources-summary"]');
      const sidebar = q('[data-r144-sidebar]');
      const chips = ids.map((id) => {
        const chip = q(`[data-testid="host-resources-summary-host-${id}"]`);
        const name = chip.querySelector(`[data-testid="host-resources-summary-name-${id}"]`);
        const cpu = chip.querySelector(`[data-testid="host-resources-summary-cpu-${id}"]`);
        const mem = chip.querySelector(`[data-testid="host-resources-summary-mem-${id}"]`);
        return {
          id, text: chip.textContent.replace(/\s+/g, ' ').trim(), rect: rect(chip), scrollOverflow: chip.scrollWidth - chip.clientWidth,
          name: { text: name.textContent, rect: rect(name), overflow: name.scrollWidth - name.clientWidth },
          cpu: { text: cpu.textContent, rect: rect(cpu), overflow: cpu.scrollWidth - cpu.clientWidth, color: getComputedStyle(cpu).color },
          mem: { text: mem.textContent, rect: rect(mem), overflow: mem.scrollWidth - mem.clientWidth, color: getComputedStyle(mem).color },
        };
      });
      return {
        sidebar: rect(sidebar), bar: rect(bar), barOverflow: bar.scrollWidth - bar.clientWidth,
        summary: rect(summaryEl), summaryOverflow: summaryEl.scrollWidth - summaryEl.clientWidth,
        aria: summaryEl.getAttribute('aria-label'), expanded: summaryEl.getAttribute('aria-expanded'),
        text: bar.textContent.replace(/\s+/g, ' ').trim(),
        docOverflow: document.documentElement.scrollWidth - window.innerWidth, chips,
      };
    }, { hostIds });
    if (!(collapsed.docOverflow <= 0)) violations.push(`R148 PC ${sidebarWidth}px: document horizontal overflow ${collapsed.docOverflow}px`);
    if (!(collapsed.barOverflow <= 0)) violations.push(`R148 PC ${sidebarWidth}px: collapsed bar horizontal overflow ${collapsed.barOverflow}px`);
    if (!(collapsed.summaryOverflow <= 0)) violations.push(`R148 PC ${sidebarWidth}px: summary row horizontal overflow ${collapsed.summaryOverflow}px`);
    if (!(collapsed.bar.height > 0 && collapsed.bar.height <= 36)) violations.push(`R148 PC ${sidebarWidth}px: collapsed bar height ${collapsed.bar.height}px violates strict single-line <=36px`);
    if (!(collapsed.summary.height > 0 && collapsed.summary.height <= 36)) violations.push(`R148 PC ${sidebarWidth}px: summary height ${collapsed.summary.height}px violates <=36px`);
    if (!(collapsed.bar.width > 0 && collapsed.bar.width <= collapsed.sidebar.width + 1)) violations.push(`R148 PC ${sidebarWidth}px: bar width ${collapsed.bar.width}px exceeds sidebar ${collapsed.sidebar.width}px`);
    if (collapsed.bar.left < collapsed.sidebar.left - 1 || collapsed.bar.right > collapsed.sidebar.right + 1) violations.push(`R148 PC ${sidebarWidth}px: bar escapes the sidebar horizontally`);
    for (const chip of collapsed.chips) {
      const expected = R148_EXTREME_EXPECTED[chip.id];
      if (chip.text !== `${expected.short} 100/100`) violations.push(`R148 PC ${sidebarWidth}px: collapsed chip ${chip.id} text "${chip.text}" !== "${expected.short} 100/100"`);
      if (!(chip.scrollOverflow <= 0)) violations.push(`R148 PC ${sidebarWidth}px: collapsed chip ${chip.id} horizontally clipped by ${chip.scrollOverflow}px`);
      if (chip.rect.left < collapsed.bar.left - 1 || chip.rect.right > collapsed.bar.right + 1) violations.push(`R148 PC ${sidebarWidth}px: collapsed chip ${chip.id} escapes the bar (${chip.rect.left.toFixed(1)}..${chip.rect.right.toFixed(1)} vs ${collapsed.bar.left.toFixed(1)}..${collapsed.bar.right.toFixed(1)})`);
      if (chip.name.overflow > 0 || chip.cpu.overflow > 0 || chip.mem.overflow > 0) violations.push(`R148 PC ${sidebarWidth}px: collapsed chip ${chip.id} span clipped (name ${chip.name.overflow}, cpu ${chip.cpu.overflow}, mem ${chip.mem.overflow})`);
      const centers = [chip.name.rect, chip.cpu.rect, chip.mem.rect].map((r) => (r.top + r.bottom) / 2);
      const delta = Math.max(...centers) - Math.min(...centers);
      if (delta > 2.5) violations.push(`R148 PC ${sidebarWidth}px: collapsed chip ${chip.id} name/CPU/memory not on one visual row (center delta ${delta.toFixed(2)}px)`);
      if (chip.cpu.color !== 'rgb(176, 65, 56)' || chip.mem.color !== 'rgb(176, 65, 56)') violations.push(`R148 PC ${sidebarWidth}px: 100% values must use soft red (${chip.cpu.color}/${chip.mem.color})`);
    }
    for (const needle of ['多机资源', '4 台在线', '每10秒刷新', '已收起', '点击展开']) {
      if (!String(collapsed.aria || '').includes(needle)) violations.push(`R148 PC ${sidebarWidth}px: collapsed aria missing "${needle}" (${collapsed.aria})`);
    }
    for (const id of hostIds) {
      const expected = R148_EXTREME_EXPECTED[id];
      for (const needle of [`${expected.label} CPU 100%`, expected.exactCpu, `内存 100%`, expected.exactMem]) {
        if (!String(collapsed.aria || '').includes(needle)) violations.push(`R148 PC ${sidebarWidth}px: collapsed aria missing "${needle}" for ${id} (${collapsed.aria})`);
      }
    }
    for (const forbidden of ['多机资源', '主机资源', '在线', '详情', '▾', '▴', '▼', '▲']) {
      if (collapsed.text.includes(forbidden)) violations.push(`R148 PC ${sidebarWidth}px: collapsed visible text contains forbidden legacy glyph/wording "${forbidden}" (${collapsed.text})`);
    }
    if (collapsed.expanded !== 'false') violations.push(`R148 PC ${sidebarWidth}px: collapsed aria-expanded "${collapsed.expanded}" !== "false"`);

    // Expand via the whole top row.
    await summary.click();
    await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
    await fx(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const expandedGeometry = await r148CollectTextGeometry('[data-testid="host-resources-bar"]', `R148 PC ${sidebarWidth}px expanded bar`);
    violations.push(...r148TextViolations(expandedGeometry));
    const expanded = await fx(({ hostIds: ids }) => {
      const q = (selector) => document.querySelector(selector);
      const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const bar = q('[data-testid="host-resources-bar"]');
      const area = q('[data-testid="host-resources-detail-area"]');
      const rows = ids.map((id) => {
        const row = q(`[data-testid="host-resources-row-${id}"]`);
        if (!row) return { id, missing: true };
        const name = q(`[data-testid="host-resources-row-name-${id}"]`);
        const cpu = q(`[data-testid="host-resources-row-cpu-${id}"]`);
        const mem = q(`[data-testid="host-resources-row-mem-${id}"]`);
        const cpuExact = q(`[data-testid="host-resources-row-cpu-exact-${id}"]`);
        const memExact = q(`[data-testid="host-resources-row-mem-exact-${id}"]`);
        const inspect = (el) => el ? { text: el.textContent.trim(), rect: rect(el), overflow: el.scrollWidth - el.clientWidth, top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom } : null;
        return {
          id, missing: false, rect: rect(row), overflow: row.scrollWidth - row.clientWidth,
          text: row.textContent.replace(/\s+/g, ' ').trim(), aria: row.getAttribute('aria-label'),
          name: { text: name.textContent, rect: rect(name), overflow: name.scrollWidth - name.clientWidth },
          cpu: inspect(cpu), mem: inspect(mem), cpuExact: inspect(cpuExact), memExact: inspect(memExact),
        };
      });
      return {
        bar: rect(bar), barOverflow: bar.scrollWidth - bar.clientWidth, area: rect(area), areaOverflow: area.scrollWidth - area.clientWidth,
        summaryExpanded: q('[data-testid="host-resources-summary"]').getAttribute('aria-expanded'),
        docOverflow: document.documentElement.scrollWidth - window.innerWidth, rows,
      };
    }, { hostIds });
    if (!(expanded.docOverflow <= 0)) violations.push(`R148 PC ${sidebarWidth}px: expanded document horizontal overflow ${expanded.docOverflow}px`);
    if (!(expanded.barOverflow <= 0)) violations.push(`R148 PC ${sidebarWidth}px: expanded bar horizontal overflow ${expanded.barOverflow}px`);
    if (!(expanded.areaOverflow <= 0)) violations.push(`R148 PC ${sidebarWidth}px: expanded detail area horizontal overflow ${expanded.areaOverflow}px`);
    if (expanded.summaryExpanded !== 'true') violations.push(`R148 PC ${sidebarWidth}px: expanded aria-expanded "${expanded.summaryExpanded}" !== "true"`);
    const wide = expanded.bar.width >= R148_WIDE_USED_MIN_WIDTH;
    for (const row of expanded.rows) {
      if (row.missing) { violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} missing`); continue; }
      const expected = R148_EXTREME_EXPECTED[row.id];
      if (row.name.text !== expected.label) violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} host name "${row.name.text}" !== "${expected.label}"`);
      if (row.name.overflow > 0) violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} host name truncated/line-clamped by ${row.name.overflow}px`);
      if (!(row.rect.width > 0 && row.rect.height > 0 && row.rect.height <= 30)) violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} height ${row.rect.height}px violates strict single-line <=30px`);
      if (!(row.overflow <= 0)) violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} horizontal overflow ${row.overflow}px`);
      if (row.rect.left < expanded.bar.left - 1 || row.rect.right > expanded.bar.right + 1) violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} escapes bar horizontally (${row.rect.left.toFixed(1)}..${row.rect.right.toFixed(1)} vs ${expanded.bar.left.toFixed(1)}..${expanded.bar.right.toFixed(1)})`);
      if (row.name.rect.left < row.rect.left - 1 || row.name.rect.right > row.rect.right + 1) violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} name rect escapes row`);
      if (!row.text.includes(expected.label)) violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} visible text lost full host name (${row.text})`);
      if (!row.text.includes('CPU 100%') || !row.text.includes('内存 100%')) violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} must show CPU/memory percentages (${row.text})`);
      const centers = [row.name.rect, row.cpu.rect, row.mem.rect].map((r) => (r.top + r.bottom) / 2);
      const delta = Math.max(...centers) - Math.min(...centers);
      if (delta > 2.5) violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} name/CPU/memory not one visual row (center delta ${delta.toFixed(2)}px)`);
      for (const needle of [`${expected.label} CPU 100%`, expected.exactCpu, '内存 100%', expected.exactMem]) {
        if (!String(row.aria || '').includes(needle)) violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} aria-label missing "${needle}" (${row.aria})`);
      }
      if (wide) {
        if (!row.cpuExact || row.cpuExact.text !== expected.exactCpu) violations.push(`R148 PC ${sidebarWidth}px: wide bar ${expanded.bar.width}px row ${row.id} must show exact CPU used/total ${expected.exactCpu} (got ${row.cpuExact?.text ?? 'missing'})`);
        if (!row.memExact || row.memExact.text !== expected.exactMem) violations.push(`R148 PC ${sidebarWidth}px: wide bar ${expanded.bar.width}px row ${row.id} must show exact memory used/total ${expected.exactMem} (got ${row.memExact?.text ?? 'missing'})`);
        for (const [part, exact] of [['CPU', row.cpuExact], ['memory', row.memExact]]) {
          if (!exact) continue;
          if (exact.overflow > 0) violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} exact ${part} value clipped by ${exact.overflow}px`);
          if (exact.rect.left < row.rect.left - 1 || exact.rect.right > row.rect.right + 1) violations.push(`R148 PC ${sidebarWidth}px: row ${row.id} exact ${part} value escapes row`);
        }
      } else {
        if (row.cpuExact || row.memExact) violations.push(`R148 PC ${sidebarWidth}px: narrow bar ${expanded.bar.width}px < ${R148_WIDE_USED_MIN_WIDTH}px must keep rows to percentages only, but exact used/total is visible (${row.text})`);
        if (row.text.includes(expected.exactCpu) || row.text.includes(expected.exactMem)) violations.push(`R148 PC ${sidebarWidth}px: narrow bar ${expanded.bar.width}px shows exact values in text (${row.text})`);
      }
    }
    metrics.push({
      sidebarWidth, barWidth: Number(expanded.bar.width.toFixed(2)), wide,
      collapsedHeight: Number(collapsed.bar.height.toFixed(2)),
      maxRowHeight: Math.max(...expanded.rows.map((row) => row.rect?.height ?? 0)),
    });
    await fx(() => window.fixture.r144Unmount());
  }
  assert.deepEqual(violations, [], `R148 continuous sweep violations (${violations.length}) across ${widths.length} widths:\n${violations.slice(0, 80).join('\n')}${violations.length > 80 ? `\n... and ${violations.length - 80} more` : ''}`);
  assert.equal(metrics.length, widths.length);
  assert.ok(metrics.every((entry) => entry.collapsedHeight > 0 && entry.collapsedHeight <= 36), 'every width keeps the collapsed bar <=36px');
  assert.ok(metrics.every((entry) => entry.maxRowHeight > 0 && entry.maxRowHeight <= 30), 'every width keeps expanded rows <=30px');
  assert.ok(metrics.some((entry) => entry.wide) && metrics.some((entry) => !entry.wide), 'sweep covers both narrow percentage-only widths and wide widths with exact used/total values');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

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

test('R148-r2 X-01: real Edge 240..360px every-width sweep for 5 extreme / 6 normal / 10 hosts — summary deterministically truncates to prefix + compact +K within <=36px, while expanded rows still show every host', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const violations = [];
  const metrics = [];
  const scenarios = [
    {
      name: 'X-01 5 hosts 100%/100%', hosts: R2_X01_FIVE_HOSTS, snapshots: R2_X01_FIVE_SNAPSHOTS,
      shorts: ['本', '公', '家', '笼', '备'], ratio: '100/100', cpuPercent: 100, memPercent: 100, readyNeedle: '100/100',
    },
    {
      name: 'X-01 6 hosts 44%/68%', hosts: R2_X01_SIX_HOSTS, snapshots: R2_X01_SIX_SNAPSHOTS,
      shorts: ['本', '公', '家', '笼', '备', '测'], ratio: '44/68', cpuPercent: 44, memPercent: 68, readyNeedle: '44/68',
    },
    {
      name: 'X-01 10 hosts 100%/100%', hosts: R2_X01_TEN_HOSTS, snapshots: R2_X01_TEN_SNAPSHOTS,
      shorts: ['本', '公', '家', '笼', '备', '测', '研', '运', '预', '构'], ratio: '100/100', cpuPercent: 100, memPercent: 100, readyNeedle: '100/100',
    },
  ];
  for (const scenario of scenarios) {
    const hostIds = scenario.hosts.map((host) => host.serverId);
    const total = scenario.hosts.length;
    let minShown = total;
    let maxShown = 0;
    let overflowWidths = 0;
    for (const sidebarWidth of R2_SWEEP_WIDTHS) {
      await r2MountAndWait(sidebarWidth, scenario.hosts, scenario.snapshots, scenario.readyNeedle);
      const collapsedGeometry = await r148CollectTextGeometry('[data-testid="host-resources-bar"]', `${scenario.name} PC ${sidebarWidth}px collapsed`);
      violations.push(...r148TextViolations(collapsedGeometry));
      const c = await r2ReadCollapsed();
      const prefix = `${scenario.name} PC ${sidebarWidth}px`;
      if (!(c.docOverflow <= 0)) violations.push(`${prefix}: document horizontal overflow ${c.docOverflow}px`);
      if (!(c.barOverflow <= 0)) violations.push(`${prefix}: collapsed bar horizontal overflow ${c.barOverflow}px`);
      if (!(c.summaryOverflow <= 0)) violations.push(`${prefix}: collapsed summary horizontal overflow ${c.summaryOverflow}px`);
      if (!(c.bar.height > 0 && c.bar.height <= 36)) violations.push(`${prefix}: collapsed bar height ${c.bar.height}px violates <=36px strict single line`);
      if (!(c.summary.height > 0 && c.summary.height <= 36)) violations.push(`${prefix}: summary height ${c.summary.height}px violates <=36px strict single line`);
      if (!(c.bar.width > 0 && c.bar.width <= c.sidebar.width + 1)) violations.push(`${prefix}: bar width ${c.bar.width}px exceeds sidebar ${c.sidebar.width}px`);
      if (c.expanded !== 'false') violations.push(`${prefix}: aria-expanded "${c.expanded}" !== "false"`);
      const shown = c.chips.length;
      minShown = Math.min(minShown, shown);
      maxShown = Math.max(maxShown, shown);
      if (shown < 1 || shown > total) violations.push(`${prefix}: shown chip count ${shown} outside 1..${total}`);
      if (shown < total) {
        overflowWidths += 1;
        if (!c.more) {
          violations.push(`${prefix}: ${total - shown} hidden hosts require a compact +${total - shown} badge, but none rendered`);
        } else {
          const expectedMore = `+${total - shown}`;
          if (c.more.text !== expectedMore) violations.push(`${prefix}: overflow badge text "${c.more.text}" !== "${expectedMore}"`);
          if (c.more.overflow > 0) violations.push(`${prefix}: overflow badge horizontally clipped by ${c.more.overflow}px`);
          if (c.more.rect.left < c.bar.left - 1 || c.more.rect.right > c.bar.right + 1) violations.push(`${prefix}: overflow badge escapes the bar`);
          if (c.more.rect.top < c.bar.top - 1 || c.more.rect.bottom > c.bar.bottom + 1) violations.push(`${prefix}: overflow badge escapes vertically`);
        }
      } else if (c.more) {
        violations.push(`${prefix}: all ${total} hosts fit, but an unexpected overflow badge "${c.more.text}" rendered`);
      }
      for (let index = 0; index < c.chips.length; index += 1) {
        const chip = c.chips[index];
        const expectedText = `${scenario.shorts[index]} ${scenario.ratio}`;
        if (chip.text !== expectedText) violations.push(`${prefix}: chip ${index + 1} text "${chip.text}" !== "${expectedText}" (expect first N hosts in original order)`);
        if (chip.overflow > 0) violations.push(`${prefix}: chip ${index + 1} "${chip.text}" horizontally clipped by ${chip.overflow}px`);
        if (chip.rect.left < c.bar.left - 1 || chip.rect.right > c.bar.right + 1) violations.push(`${prefix}: chip ${index + 1} "${chip.text}" escapes the bar horizontally`);
        if (chip.rect.top < c.bar.top - 1 || chip.rect.bottom > c.bar.bottom + 1) violations.push(`${prefix}: chip ${index + 1} "${chip.text}" escapes the bar vertically`);
      }
      for (const host of scenario.hosts) {
        if (!String(c.aria || '').includes(host.label)) violations.push(`${prefix}: summary aria-label lost hidden/visible host semantics "${host.label}" (${c.aria})`);
      }
      if (!String(c.aria || '').includes('已收起')) violations.push(`${prefix}: summary aria-label missing collapsed state`);
      // Expanded area must still list and render every host, including hidden summary hosts.
      await page.getByTestId('host-resources-summary').click();
      await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
      await fx(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const expandedGeometry = await r148CollectTextGeometry('[data-testid="host-resources-bar"]', `${scenario.name} PC ${sidebarWidth}px expanded`);
      violations.push(...r148TextViolations(expandedGeometry));
      const e = await r2ReadExpanded(hostIds);
      if (e.summaryExpanded !== 'true') violations.push(`${prefix}: expanded aria-expanded "${e.summaryExpanded}" !== "true"`);
      if (!(e.docOverflow <= 0)) violations.push(`${prefix}: expanded document horizontal overflow ${e.docOverflow}px`);
      if (!(e.barOverflow <= 0)) violations.push(`${prefix}: expanded bar horizontal overflow ${e.barOverflow}px`);
      if (!(e.areaOverflow <= 0)) violations.push(`${prefix}: expanded detail area horizontal overflow ${e.areaOverflow}px`);
      for (const row of e.rows) {
        const host = scenario.hosts.find((candidate) => candidate.serverId === row.id);
        if (row.missing) { violations.push(`${prefix}: expanded row ${row.id} missing`); continue; }
        if (row.name.text !== host.label) violations.push(`${prefix}: row ${row.id} name "${row.name.text}" !== "${host.label}"`);
        if (row.name.scrollWidth > row.name.clientWidth) violations.push(`${prefix}: expanded standard host name ${row.id} unexpectedly truncated by ${row.name.scrollWidth - row.name.clientWidth}px`);
        if (!(row.rect.height > 0 && row.rect.height <= 30)) violations.push(`${prefix}: expanded row ${row.id} height ${row.rect.height}px violates <=30px strict single line`);
        if (!(row.overflow <= 0)) violations.push(`${prefix}: expanded row ${row.id} horizontal overflow ${row.overflow}px`);
        if (row.rect.left < e.bar.left - 1 || row.rect.right > e.bar.right + 1) violations.push(`${prefix}: expanded row ${row.id} escapes bar`);
        if (!row.text.includes(host.label)) violations.push(`${prefix}: expanded row ${row.id} text lost full host name (${row.text})`);
        if (!row.text.includes(`CPU ${scenario.cpuPercent}%`) || !row.text.includes(`内存 ${scenario.memPercent}%`)) violations.push(`${prefix}: expanded row ${row.id} missing CPU/memory percentages (${row.text})`);
        if (!String(row.aria || '').includes(host.label)) violations.push(`${prefix}: expanded row ${row.id} aria-label missing full host name "${host.label}"`);
      }
      if (e.rows.filter((row) => !row.missing).length !== total) violations.push(`${prefix}: expanded area rendered ${e.rows.filter((row) => !row.missing).length}/${total} hosts`);
      await fx(() => window.fixture.r144Unmount());
    }
    metrics.push({ name: scenario.name, minShown, maxShown, overflowWidths, widths: R2_SWEEP_WIDTHS.length });
    if (!(minShown >= 1)) violations.push(`${scenario.name}: summary never showed a chip`);
    if (!(overflowWidths > 0)) violations.push(`${scenario.name}: expected narrow widths to exercise the +K overflow badge (overflow widths ${overflowWidths})`);
  }
  assert.deepEqual(violations, [], `R148-r2 X-01 violations (${violations.length}) across 3 scenarios × 121 widths:\n${violations.slice(0, 100).join('\n')}${violations.length > 100 ? `\n... and ${violations.length - 100} more` : ''}`);
  assert.equal(metrics.length, 3);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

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

test('R148-r2 X-02: real Edge 240..360px every-width sweep for 4 unknown long Chinese/English host names — expanded rows ellipsize the name inside <=30px strict single line with zero overflow and full name in aria-label', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const violations = [];
  const hostIds = R2_X02_LONG_HOSTS.map((host) => host.serverId);
  const shorts = ['北', '上', 'R', 'S'];
  let truncatedNameSamples = 0;
  for (const sidebarWidth of R2_SWEEP_WIDTHS) {
    await r2MountAndWait(sidebarWidth, R2_X02_LONG_HOSTS, R2_X02_LONG_SNAPSHOTS, '100/100');
    const prefix = `X-02 long names PC ${sidebarWidth}px`;
    const collapsedGeometry = await r148CollectTextGeometry('[data-testid="host-resources-bar"]', `${prefix} collapsed`);
    violations.push(...r148TextViolations(collapsedGeometry));
    const c = await r2ReadCollapsed();
    if (!(c.docOverflow <= 0)) violations.push(`${prefix}: document horizontal overflow ${c.docOverflow}px`);
    if (!(c.barOverflow <= 0)) violations.push(`${prefix}: collapsed bar horizontal overflow ${c.barOverflow}px`);
    if (!(c.bar.height > 0 && c.bar.height <= 36)) violations.push(`${prefix}: collapsed height ${c.bar.height}px violates <=36px`);
    if (c.chips.length !== 4 || c.more) violations.push(`${prefix}: expected all 4 single-char chips and no overflow badge, got ${c.chips.length} chips / ${c.more?.text ?? 'no badge'}`);
    for (let index = 0; index < c.chips.length; index += 1) {
      if (c.chips[index].text !== `${shorts[index]} 100/100`) violations.push(`${prefix}: chip ${index + 1} text "${c.chips[index].text}" !== "${shorts[index]} 100/100"`);
      if (c.chips[index].overflow > 0) violations.push(`${prefix}: chip ${index + 1} clipped by ${c.chips[index].overflow}px`);
    }
    await page.getByTestId('host-resources-summary').click();
    await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
    await fx(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const allowNameEllipsis = (node) => String(node.testid || '').startsWith('host-resources-row-name-');
    const expandedGeometry = await r148CollectTextGeometry('[data-testid="host-resources-bar"]', `${prefix} expanded`);
    violations.push(...r148TextViolations(expandedGeometry, allowNameEllipsis));
    const e = await r2ReadExpanded(hostIds);
    if (!(e.docOverflow <= 0)) violations.push(`${prefix}: expanded document horizontal overflow ${e.docOverflow}px`);
    if (!(e.barOverflow <= 0)) violations.push(`${prefix}: expanded bar horizontal overflow ${e.barOverflow}px`);
    if (!(e.areaOverflow <= 0)) violations.push(`${prefix}: expanded area horizontal overflow ${e.areaOverflow}px`);
    for (const row of e.rows) {
      const host = R2_X02_LONG_HOSTS.find((candidate) => candidate.serverId === row.id);
      if (row.missing) { violations.push(`${prefix}: row ${row.id} missing`); continue; }
      if (row.name.text !== host.label) violations.push(`${prefix}: row ${row.id} name text "${row.name.text}" !== "${host.label}"`);
      if (row.name.clamp !== '1') violations.push(`${prefix}: row ${row.id} name must be numberOfLines=1 / ellipsize tail (webkit-line-clamp="${row.name.clamp}")`);
      if (row.name.overflow !== 'hidden') violations.push(`${prefix}: row ${row.id} name computed overflow "${row.name.overflow}" !== "hidden"`);
      if (row.name.naturalWidth > row.name.clientWidth + 1) {
        truncatedNameSamples += 1;
      }
      if (row.name.rect.left < row.rect.left - 1 || row.name.rect.right > row.rect.right + 1) violations.push(`${prefix}: row ${row.id} name rect escapes row bounds`);
      if (!(row.rect.height > 0 && row.rect.height <= 30)) violations.push(`${prefix}: row ${row.id} height ${row.rect.height}px violates <=30px strict single line`);
      if (!(row.overflow <= 0)) violations.push(`${prefix}: row ${row.id} horizontal overflow ${row.overflow}px`);
      if (row.rect.left < e.bar.left - 1 || row.rect.right > e.bar.right + 1) violations.push(`${prefix}: row ${row.id} escapes bar horizontally`);
      if (!row.text.includes(host.label)) violations.push(`${prefix}: row ${row.id} text lost full host name`);
      if (!row.text.includes('CPU 100%') || !row.text.includes('内存 100%')) violations.push(`${prefix}: row ${row.id} missing percentages (${row.text})`);
      for (const needle of [host.label, 'CPU 100%', '16.0/16核', '内存 100%', '64.0/64G']) {
        if (!String(row.aria || '').includes(needle)) violations.push(`${prefix}: row ${row.id} aria-label missing "${needle}" (${row.aria})`);
      }
    }
    if (e.rows.filter((row) => !row.missing).length !== 4) violations.push(`${prefix}: expected all 4 long-name rows`);
    await fx(() => window.fixture.r144Unmount());
  }
  assert.ok(truncatedNameSamples > 0, 'at least some long-name rows must actively ellipsize instead of silently fitting');
  assert.deepEqual(violations, [], `R148-r2 X-02 violations (${violations.length}) across 121 widths:\n${violations.slice(0, 100).join('\n')}${violations.length > 100 ? `\n... and ${violations.length - 100} more` : ''}`);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

const R2_X03_LABELS = [
  '研发-测试集群-训练节点-零〔一〕号',
  '研发-测试集群-训练节点-零〔二〕号',
  '研发-测试集群-训练节点-零〔三〕号',
  '研发-测试集群-训练节点-零〔四〕号',
];
const R2_X03_HOSTS = R2_X03_LABELS.map((label, index) => ({ serverId: `srv-x03-${index + 1}`, label, status: 'online' }));
const R2_X03_SNAPSHOTS = Object.fromEntries(R2_X03_HOSTS.map((host) => [host.serverId, r2ExtremeSnapshot(host.serverId)]));

test('R148-r2 X-03: real Edge 240..360px every-width sweep for alias-collision two-char short names 研/零/零三/零四 — budget measures true CJK widths, collapsed shows all four <=36px and expanded rows never overflow', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const violations = [];
  const hostIds = R2_X03_HOSTS.map((host) => host.serverId);
  const shorts = ['研', '零', '零三', '零四'];
  for (const sidebarWidth of R2_SWEEP_WIDTHS) {
    await r2MountAndWait(sidebarWidth, R2_X03_HOSTS, R2_X03_SNAPSHOTS, '100/100');
    const prefix = `X-03 two-char short names PC ${sidebarWidth}px`;
    const collapsedGeometry = await r148CollectTextGeometry('[data-testid="host-resources-bar"]', `${prefix} collapsed`);
    violations.push(...r148TextViolations(collapsedGeometry));
    const c = await r2ReadCollapsed();
    if (!(c.docOverflow <= 0)) violations.push(`${prefix}: document horizontal overflow ${c.docOverflow}px`);
    if (!(c.barOverflow <= 0)) violations.push(`${prefix}: collapsed bar horizontal overflow ${c.barOverflow}px`);
    if (!(c.summaryOverflow <= 0)) violations.push(`${prefix}: collapsed summary horizontal overflow ${c.summaryOverflow}px`);
    if (!(c.bar.height > 0 && c.bar.height <= 36)) violations.push(`${prefix}: collapsed height ${c.bar.height}px violates <=36px`);
    if (c.chips.length !== 4 || c.more) violations.push(`${prefix}: expected all four two-char chips fully shown (no +K fallback), got ${c.chips.length} chips / ${c.more?.text ?? 'no badge'} (${c.text})`);
    for (let index = 0; index < c.chips.length; index += 1) {
      const chip = c.chips[index];
      if (chip.text !== `${shorts[index]} 100/100`) violations.push(`${prefix}: chip ${index + 1} text "${chip.text}" !== "${shorts[index]} 100/100"`);
      if (chip.overflow > 0) violations.push(`${prefix}: chip ${index + 1} "${chip.text}" clipped by ${chip.overflow}px`);
      if (chip.rect.left < c.bar.left - 1 || chip.rect.right > c.bar.right + 1) violations.push(`${prefix}: chip ${index + 1} "${chip.text}" escapes bar (${chip.rect.left.toFixed(1)}..${chip.rect.right.toFixed(1)} vs ${c.bar.left.toFixed(1)}..${c.bar.right.toFixed(1)})`);
    }
    await page.getByTestId('host-resources-summary').click();
    await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
    await fx(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const allowNameEllipsis = (node) => String(node.testid || '').startsWith('host-resources-row-name-');
    const expandedGeometry = await r148CollectTextGeometry('[data-testid="host-resources-bar"]', `${prefix} expanded`);
    violations.push(...r148TextViolations(expandedGeometry, allowNameEllipsis));
    const e = await r2ReadExpanded(hostIds);
    if (!(e.docOverflow <= 0)) violations.push(`${prefix}: expanded document horizontal overflow ${e.docOverflow}px`);
    if (!(e.barOverflow <= 0)) violations.push(`${prefix}: expanded bar horizontal overflow ${e.barOverflow}px`);
    if (!(e.areaOverflow <= 0)) violations.push(`${prefix}: expanded area horizontal overflow ${e.areaOverflow}px`);
    if (e.rows.filter((row) => !row.missing).length !== 4) violations.push(`${prefix}: expected all four expanded rows`);
    for (const row of e.rows) {
      const host = R2_X03_HOSTS.find((candidate) => candidate.serverId === row.id);
      if (row.missing) { violations.push(`${prefix}: row ${row.id} missing`); continue; }
      if (row.name.text !== host.label) violations.push(`${prefix}: row ${row.id} name text lost full label`);
      if (row.name.clamp !== '1') violations.push(`${prefix}: row ${row.id} long label must clamp to one line with ellipsis (clamp="${row.name.clamp}")`);
      if (row.name.rect.left < row.rect.left - 1 || row.name.rect.right > row.rect.right + 1) violations.push(`${prefix}: row ${row.id} name rect escapes row`);
      if (!(row.rect.height > 0 && row.rect.height <= 30)) violations.push(`${prefix}: row ${row.id} height ${row.rect.height}px violates <=30px strict single line`);
      if (!(row.overflow <= 0)) violations.push(`${prefix}: row ${row.id} horizontal overflow ${row.overflow}px`);
      if (!row.text.includes(host.label)) violations.push(`${prefix}: row ${row.id} text lost full host label`);
      if (!row.text.includes('CPU 100%') || !row.text.includes('内存 100%')) violations.push(`${prefix}: row ${row.id} missing percentages (${row.text})`);
      for (const needle of [host.label, 'CPU 100%', '8.0/8核', '内存 100%', '32.0/32G']) {
        if (!String(row.aria || '').includes(needle)) violations.push(`${prefix}: row ${row.id} aria-label missing "${needle}" (${row.aria})`);
      }
    }
    await fx(() => window.fixture.r144Unmount());
  }
  assert.deepEqual(violations, [], `R148-r2 X-03 violations (${violations.length}) across 121 widths:\n${violations.slice(0, 100).join('\n')}${violations.length > 100 ? `\n... and ${violations.length - 100} more` : ''}`);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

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

test('R148-r2 W-01: real Edge 240..360px every-width sweep with cpuReady:true and cpuUsedCores:null — wide expanded rows never fabricate 0.0/16核, degrade to CPU percentage while memory exact/percent stays honest and the popover shows the known percentage with honest used placeholder', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const violations = [];
  for (const sidebarWidth of R2_SWEEP_WIDTHS) {
    await r2MountAndWait(sidebarWidth, R2_W01_HOSTS, R2_W01_SNAPSHOTS, '72/64');
    const prefix = `W-01 PC ${sidebarWidth}px`;
    const collapsedGeometry = await r148CollectTextGeometry('[data-testid="host-resources-bar"]', `${prefix} collapsed`);
    violations.push(...r148TextViolations(collapsedGeometry));
    const c = await r2ReadCollapsed();
    if (!(c.docOverflow <= 0)) violations.push(`${prefix}: document horizontal overflow ${c.docOverflow}px`);
    if (!(c.barOverflow <= 0)) violations.push(`${prefix}: collapsed bar horizontal overflow ${c.barOverflow}px`);
    if (!(c.bar.height > 0 && c.bar.height <= 36)) violations.push(`${prefix}: collapsed height ${c.bar.height}px violates <=36px`);
    if (c.chips.length !== 1 || c.more) violations.push(`${prefix}: expected one chip and no badge, got ${c.chips.length}/${c.more?.text ?? 'none'}`);
    if (c.chips[0]?.text !== '公 72/64') violations.push(`${prefix}: chip text "${c.chips[0]?.text}" !== "公 72/64"`);
    if (!String(c.aria || '').includes('公司-pc CPU 72%，内存 64%，41.0/64G')) violations.push(`${prefix}: summary aria lost honest metrics (${c.aria})`);
    if (String(c.aria || '').includes('0.0/')) violations.push(`${prefix}: summary aria contains fabricated 0.0/ (${c.aria})`);
    await page.getByTestId('host-resources-summary').click();
    await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
    await fx(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const expandedGeometry = await r148CollectTextGeometry('[data-testid="host-resources-bar"]', `${prefix} expanded`);
    violations.push(...r148TextViolations(expandedGeometry));
    const e = await r2ReadExpanded(['srv-w01']);
    const row = e.rows[0];
    if (!row || row.missing) { violations.push(`${prefix}: expanded row missing`); continue; }
    if (!(e.docOverflow <= 0)) violations.push(`${prefix}: expanded document horizontal overflow ${e.docOverflow}px`);
    if (!(e.barOverflow <= 0)) violations.push(`${prefix}: expanded bar horizontal overflow ${e.barOverflow}px`);
    if (!(e.areaOverflow <= 0)) violations.push(`${prefix}: expanded area horizontal overflow ${e.areaOverflow}px`);
    if (!(row.rect.height > 0 && row.rect.height <= 30)) violations.push(`${prefix}: row height ${row.rect.height}px violates <=30px`);
    if (row.overflow > 0) violations.push(`${prefix}: row horizontal overflow ${row.overflow}px`);
    if (row.cpuExact !== null) violations.push(`${prefix}: cpuUsedCores:null must not render a CPU exact column, got "${row.cpuExact}"`);
    if (/0\.0\//.test(row.text)) violations.push(`${prefix}: row text fabricated 0.0/ exact value (${row.text})`);
    if (/0\.0\//.test(String(row.aria || ''))) violations.push(`${prefix}: row aria fabricated 0.0/ exact value (${row.aria})`);
    if (!row.text.includes('CPU 72%') || !row.text.includes('内存 64%')) violations.push(`${prefix}: row must keep honest percentages (${row.text})`);
    if (!String(row.aria || '').includes('CPU 72%') || !String(row.aria || '').includes('内存 64%，41.0/64G')) violations.push(`${prefix}: row aria lost honest percentage/memory exact semantics (${row.aria})`);
    const wide = e.bar.width >= 302;
    if (wide) {
      if (row.memExact !== '41.0/64G') violations.push(`${prefix}: wide row must still show valid memory exact 41.0/64G (got ${row.memExact})`);
      if (row.text !== '公司-pc CPU 72% 内存 64% 41.0/64G') violations.push(`${prefix}: wide row text "${row.text}" !== "公司-pc CPU 72% 内存 64% 41.0/64G"`);
    } else {
      if (row.memExact !== null) violations.push(`${prefix}: narrow row should omit exact values, got ${row.memExact}`);
      if (row.text !== '公司-pc CPU 72% 内存 64%') violations.push(`${prefix}: narrow row text "${row.text}" !== "公司-pc CPU 72% 内存 64%"`);
    }
    if (sidebarWidth === 320) {
      await page.getByTestId('host-resources-row-srv-w01').click();
      const popover = page.getByTestId('host-resources-popover');
      await popover.waitFor({ state: 'visible' });
      const detailCard = await page.getByTestId('host-resources-detail-host-srv-w01').textContent();
      if (!detailCard.includes('72% · 已用 — / 共 16 核')) violations.push(`${prefix}: popover must keep the known 72% and put an honest — only in the missing used-core slot (${detailCard})`);
      if (detailCard.includes('采样中…')) violations.push(`${prefix}: known 72% must never be mislabeled as 采样中… (${detailCard})`);
      if (!detailCard.includes('64% · 已用 41.0 GB / 共 64.0 GB')) violations.push(`${prefix}: popover lost valid memory exact value (${detailCard})`);
      if (detailCard.includes('已用 0.0 核') || /(^|[^\d])0% ·/.test(detailCard)) violations.push(`${prefix}: popover fabricated 0% / 0.0核 (${detailCard})`);
      const cpuFill = await fx(() => {
        const bar = document.querySelector('[data-testid="host-resources-detail-host-srv-w01"] [data-testid="host-resources-detail-bar-cpu"]');
        const track = bar.parentElement;
        const br = bar.getBoundingClientRect();
        const tr = track.getBoundingClientRect();
        return { inlineWidth: bar.style.width, ratio: tr.width > 0 ? br.width / tr.width : -1, rectWidth: br.width, color: getComputedStyle(bar).backgroundColor };
      });
      if (cpuFill.inlineWidth !== '72%') violations.push(`${prefix}: popover CPU fill inline width "${cpuFill.inlineWidth}" must be 72%`);
      if (!(cpuFill.rectWidth > 0 && Math.abs(cpuFill.ratio - 0.72) <= 0.03)) violations.push(`${prefix}: popover CPU fill rendered ratio ${cpuFill.ratio} (${cpuFill.rectWidth}px) must be ~72%, never 0px`);
      if (cpuFill.color !== 'rgb(194, 94, 10)') violations.push(`${prefix}: popover 72% CPU fill color ${cpuFill.color} must be warning amber ramp rgb(194, 94, 10)`);
      await page.getByTestId('r144-popover-backdrop').click({ position: { x: 10, y: 10 } });
      await popover.waitFor({ state: 'hidden' });
    }
    await fx(() => window.fixture.r144Unmount());
  }
  assert.deepEqual(violations, [], `R148-r2 W-01 violations (${violations.length}) across 121 widths:\n${violations.slice(0, 100).join('\n')}${violations.length > 100 ? `\n... and ${violations.length - 100} more` : ''}`);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

/* ------------------------------------------------------------------------------------------------
 * R148 r3 final-seal closures:
 *  - S-02: the real-Edge host double no longer synthesizes aria-expanded / aria-selected from
 *    accessibilityState (matching real react-native-web@0.21.2 Pressable). These DOM attributes
 *    must come from explicit standard aria props passed by the production component.
 *  - W-01: known cpuReady:true + cpuPercent:50 with cpuUsedCores:null renders a unified 50% in both
 *    the expanded row and the detail popover, with a real 50% severity-colored fill bar and only
 *    the missing used-core slot shown as an honest dash. cpuReady:false stays 采样中 / 0% muted.
 * ---------------------------------------------------------------------------------------------- */
test('R148-r3 S-02 real DOM: explicit aria-expanded on the summary row toggles false→true→false and explicit aria-selected marks only the active refresh interval without any accessibilityState synthesis', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await r2MountAndWait(320, R148_DESKTOP_HOSTS, R148_SNAPSHOTS, '32/53');
  const attr = (testID, name) => fx(({ testID: id, name: attribute }) => document.querySelector(`[data-testid="${id}"]`)?.getAttribute(attribute) ?? null, { testID, name });
  assert.equal(await attr('host-resources-summary', 'aria-expanded'), 'false', 'real DOM summary starts with explicit aria-expanded="false"');
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
  assert.equal(await attr('host-resources-summary', 'aria-expanded'), 'true', 'real DOM summary aria-expanded becomes "true" after row click');
  await page.getByTestId('host-resources-summary').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="host-resources-detail-area"]'));
  assert.equal(await attr('host-resources-summary', 'aria-expanded'), 'false', 'real DOM summary aria-expanded returns to "false"');
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
  await page.getByTestId('host-resources-row-srv-laptop').click();
  const popover = page.getByTestId('host-resources-popover');
  await popover.waitFor({ state: 'visible' });
  for (const seconds of [5, 10, 15, 30]) {
    const id = `host-resources-interval-${seconds}`;
    assert.equal(await attr(id, 'aria-selected'), seconds === 10 ? 'true' : 'false', `real DOM interval ${seconds}s explicit aria-selected (default 10s active)`);
    assert.equal(await attr(id, 'aria-pressed'), null, `interval ${seconds}s must not receive a fake aria-pressed synthesized from accessibilityState`);
  }
  await page.getByTestId('host-resources-interval-5').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-popover"]')?.textContent.includes('每 5s 自动刷新'));
  for (const seconds of [5, 10, 15, 30]) {
    const id = `host-resources-interval-${seconds}`;
    assert.equal(await attr(id, 'aria-selected'), seconds === 5 ? 'true' : 'false', `real DOM interval ${seconds}s explicit aria-selected after clicking 5s`);
    assert.equal(await attr(id, 'aria-pressed'), null, `interval ${seconds}s still has no fabricated aria-pressed`);
  }
  assert.equal(await attr('host-resources-summary', 'aria-expanded'), 'true', 'summary behind the popover stays explicitly expanded');
  await page.getByTestId('r144-popover-backdrop').click({ position: { x: 10, y: 10 } });
  await popover.waitFor({ state: 'hidden' });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

test('R148-r3 W-01 real DOM: known cpuReady:true cpuPercent:50 with cpuUsedCores:null renders unified 50% in the row and popover with a real 50% severity-colored fill bar and honest — used placeholder; cpuReady:false stays 采样中 with 0% muted fill', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const violations = [];
  const readyHosts = [{ serverId: 'srv-w50', label: '公司-pc', status: 'online' }];
  const readySnapshots = {
    'srv-w50': r148Snapshot('srv-w50', {
      cpuCores: 16,
      cpuReady: true,
      cpuUsageRatio: 0.5,
      cpuUsedCores: null,
      cpuPercent: 50,
      totalMemMB: 32768,
      availMemMB: 19661,
      usedMemMB: 13107,
      memUsageRatio: 13107 / 32768,
      memPercent: 40,
      capacityState: 'cruise',
    }),
  };
  await r2MountAndWait(320, readyHosts, readySnapshots, '50/40');
  let c = await r2ReadCollapsed();
  if (c.chips[0]?.text !== '公 50/40') violations.push(`ready50: summary chip "${c.chips[0]?.text}" !== "公 50/40"`);
  if (!String(c.aria || '').includes('公司-pc CPU 50%，内存 40%，12.8/32G')) violations.push(`ready50: summary aria lost known 50% (${c.aria})`);
  if (String(c.aria || '').includes('0.0/16核')) violations.push(`ready50: summary aria fabricated 0.0/16核 (${c.aria})`);
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
  await fx(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  let e = await r2ReadExpanded(['srv-w50']);
  let row = e.rows[0];
  if (!row || row.missing) violations.push('ready50: expanded row missing');
  else {
    if (row.text !== '公司-pc CPU 50% 内存 40% 12.8/32G') violations.push(`ready50: row text "${row.text}" !== "公司-pc CPU 50% 内存 40% 12.8/32G"`);
    if (row.cpuExact !== null) violations.push(`ready50: null cpuUsedCores must not render CPU exact column, got "${row.cpuExact}"`);
    if (row.text.includes('采样中') || /0\.0\//.test(row.text)) violations.push(`ready50: row mislabeled known 50% (${row.text})`);
    if (!String(row.aria || '').includes('CPU 50%') || String(row.aria || '').includes('0.0/16核')) violations.push(`ready50: row aria dishonest (${row.aria})`);
  }
  await page.getByTestId('host-resources-row-srv-w50').click();
  let popover = page.getByTestId('host-resources-popover');
  await popover.waitFor({ state: 'visible' });
  let detailCard = await page.getByTestId('host-resources-detail-host-srv-w50').textContent();
  if (!detailCard.includes('50% · 已用 — / 共 16 核')) violations.push(`ready50: popover must show known 50% with honest — used slot (${detailCard})`);
  if (!detailCard.includes('40% · 已用 12.8 GB / 共 32.0 GB')) violations.push(`ready50: popover lost memory exact value (${detailCard})`);
  if (detailCard.includes('采样中…')) violations.push(`ready50: popover mislabeled known 50% as 采样中… (${detailCard})`);
  if (detailCard.includes('已用 0.0 核') || /(^|[^\d])0% ·/.test(detailCard)) violations.push(`ready50: popover fabricated 0% / 0.0核 (${detailCard})`);
  let bars = await fx(() => {
    const card = document.querySelector('[data-testid="host-resources-detail-host-srv-w50"]');
    const inspect = (testid) => {
      const bar = card.querySelector(`[data-testid="${testid}"]`);
      const track = bar.parentElement;
      const br = bar.getBoundingClientRect();
      const tr = track.getBoundingClientRect();
      return { inlineWidth: bar.style.width, rectWidth: br.width, trackWidth: tr.width, ratio: tr.width > 0 ? br.width / tr.width : -1, color: getComputedStyle(bar).backgroundColor };
    };
    return { cpu: inspect('host-resources-detail-bar-cpu'), mem: inspect('host-resources-detail-bar-mem') };
  });
  if (bars.cpu.inlineWidth !== '50%') violations.push(`ready50: CPU fill inline width "${bars.cpu.inlineWidth}" !== "50%"`);
  if (!(bars.cpu.rectWidth > 0 && Math.abs(bars.cpu.ratio - 0.5) <= 0.03)) violations.push(`ready50: CPU fill rendered ratio ${bars.cpu.ratio} (${bars.cpu.rectWidth}px / ${bars.cpu.trackWidth}px) must be ~50%, never 0px`);
  if (bars.cpu.color !== 'rgb(53, 54, 59)') violations.push(`ready50: 50% CPU fill color ${bars.cpu.color} must be neutral graphic ramp rgb(53, 54, 59)`);
  if (bars.mem.inlineWidth !== '40%' || !(Math.abs(bars.mem.ratio - 0.4) <= 0.03) || bars.mem.color !== 'rgb(74, 76, 83)') violations.push(`ready50: memory 40% fill unexpected ${JSON.stringify(bars.mem)}`);
  await page.getByTestId('r144-popover-backdrop').click({ position: { x: 10, y: 10 } });
  await popover.waitFor({ state: 'hidden' });
  await fx(() => window.fixture.r144Unmount());

  // cpuReady:false must remain honestly unavailable: row — / popover 采样中… / 0% muted fill.
  const samplingHosts = [{ serverId: 'srv-wsampling', label: '采样机', status: 'online' }];
  const samplingSnapshots = {
    'srv-wsampling': r148Snapshot('srv-wsampling', {
      cpuCores: 16,
      cpuReady: false,
      cpuUsageRatio: null,
      cpuUsedCores: null,
      cpuPercent: null,
      totalMemMB: 16384,
      availMemMB: 1966,
      usedMemMB: 14418,
      memUsageRatio: 14418 / 16384,
      memPercent: 88,
      capacityState: 'unknown',
    }),
  };
  await r2MountAndWait(320, samplingHosts, samplingSnapshots, '—/88');
  c = await r2ReadCollapsed();
  if (c.chips[0]?.text !== '采 —/88') violations.push(`sampling: summary chip "${c.chips[0]?.text}" !== "采 —/88"`);
  if (String(c.aria || '').includes('CPU 0%') || /CPU\s*0%/.test(String(c.aria || ''))) violations.push(`sampling: summary aria fabricated CPU 0% (${c.aria})`);
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
  await fx(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  e = await r2ReadExpanded(['srv-wsampling']);
  row = e.rows[0];
  if (!row || row.missing) violations.push('sampling: expanded row missing');
  else {
    if (row.text !== '采样机 CPU — 内存 88% 14.1/16G') violations.push(`sampling: row text "${row.text}" !== "采样机 CPU — 内存 88% 14.1/16G"`);
    if (row.text.includes('CPU 0%') || /0\.0\//.test(row.text)) violations.push(`sampling: row fabricated 0% / 0.0 core (${row.text})`);
    if (!String(row.aria || '').includes('CPU 采样中…') || /CPU\s*0%/.test(String(row.aria || '')) || String(row.aria || '').includes('0.0核')) violations.push(`sampling: row aria dishonest (${row.aria})`);
  }
  await page.getByTestId('host-resources-row-srv-wsampling').click();
  popover = page.getByTestId('host-resources-popover');
  await popover.waitFor({ state: 'visible' });
  detailCard = await page.getByTestId('host-resources-detail-host-srv-wsampling').textContent();
  if (!detailCard.includes('采样中…')) violations.push(`sampling: popover must stay 采样中… (${detailCard})`);
  if (!detailCard.includes('88% · 已用 14.1 GB / 共 16.0 GB')) violations.push(`sampling: popover lost valid memory exact (${detailCard})`);
  if (/(^|[^\d])0% ·/.test(detailCard) || detailCard.includes('已用 0.0 核')) violations.push(`sampling: popover fabricated 0% / 0.0核 (${detailCard})`);
  bars = await fx(() => {
    const card = document.querySelector('[data-testid="host-resources-detail-host-srv-wsampling"]');
    const inspect = (testid) => {
      const bar = card.querySelector(`[data-testid="${testid}"]`);
      const track = bar.parentElement;
      const br = bar.getBoundingClientRect();
      const tr = track.getBoundingClientRect();
      return { inlineWidth: bar.style.width, rectWidth: br.width, trackWidth: tr.width, ratio: tr.width > 0 ? br.width / tr.width : -1, color: getComputedStyle(bar).backgroundColor };
    };
    return { cpu: inspect('host-resources-detail-bar-cpu'), mem: inspect('host-resources-detail-bar-mem') };
  });
  if (bars.cpu.inlineWidth !== '0%' || !(bars.cpu.rectWidth <= 0.5) || bars.cpu.color !== 'rgb(113, 113, 122)') violations.push(`sampling: CPU fill must be 0% muted for cpuReady:false, got ${JSON.stringify(bars.cpu)}`);
  if (bars.mem.inlineWidth !== '88%' || !(Math.abs(bars.mem.ratio - 0.88) <= 0.03) || bars.mem.color !== 'rgb(207, 36, 36)') violations.push(`sampling: memory 88% fill unexpected ${JSON.stringify(bars.mem)}`);
  await page.getByTestId('r144-popover-backdrop').click({ position: { x: 10, y: 10 } });
  await popover.waitFor({ state: 'hidden' });
  await fx(() => window.fixture.r144Unmount());
  assert.deepEqual(violations, [], `R148-r3 W-01 real DOM violations (${violations.length}):\n${violations.join('\n')}`);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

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

test('R151 real Edge PC detail popover: controller discovery, server summary/status badges, pause/resume + cancel click flows, refresh controls, no overflow', async () => {
  await fx(async (options) => {
    await window.fixture.mountHostResources(options);
  }, {
    hosts: R151_HOSTS,
    snapshots: R151_SNAPSHOTS,
    views: { 'srv-pc': r151ControllerView(), 'srv-home': r151WorkerView() },
  });
  // Sidebar collapsed Style A is untouched: summary renders the real snapshots.
  await page.getByTestId('host-resources-summary').waitFor({ state: 'visible' });
  const summaryText = await page.getByTestId('host-resources-summary').textContent();
  assert.ok(summaryText.includes('32/53') && summaryText.includes('41/88'), `R148 Style A summary remains intact: ${summaryText}`);
  // Expand, then click anywhere in the expanded area to open the detail popover.
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
  await page.getByTestId('host-resources-row-srv-home').click();
  const popover = page.getByTestId('host-resources-popover');
  await popover.waitFor({ state: 'visible' });

  // Opening the popover calls get-orchestrator-view; the controller bundle is found even though
  // the worker bundle is the newest pool entry.
  await page.getByTestId('host-resources-orchestrator-summary').waitFor({ state: 'visible' });
  const viewCalls = await fx(() => window.fixture.r144.invocations.filter((entry) => entry.name === 'cross-host-orchestrator.get-orchestrator-view'));
  assert.ok(viewCalls.some((entry) => entry.serverId === 'srv-pc'), 'controller view RPC was invoked');
  assert.equal(await page.getByTestId('host-resources-orchestrator-summary').textContent(), '1 项任务正等主机空位 · 1 个会话在跑');
  const pauseButton = page.getByTestId('host-resources-pause-toggle');
  assert.equal((await pauseButton.textContent()).trim(), '暂停唤醒');
  assert.equal(await pauseButton.getAttribute('role'), 'button');

  // R148 header controls remain: 5/10/15/30 with explicit aria-selected and manual refresh.
  for (const seconds of [5, 10, 15, 30]) {
    assert.equal(await page.getByTestId(`host-resources-interval-${seconds}`).count(), 1, `interval ${seconds}s exists`);
  }
  assert.equal(await page.getByTestId('host-resources-interval-10').getAttribute('aria-selected'), 'true');
  assert.equal(await page.getByTestId('host-resources-refresh').count(), 1);

  // Each host keeps its real CPU/memory progress bars and gains the server statusText badge.
  assert.equal(await popover.locator('[data-testid^="host-resources-detail-host-"]').count(), 2);
  assert.equal(await page.getByTestId('host-resources-detail-bar-cpu').count(), 2);
  assert.equal(await page.getByTestId('host-resources-detail-bar-mem').count(), 2);
  assert.equal((await page.getByTestId('host-resources-status-srv-pc').textContent()).trim(), '主控机');
  assert.equal((await page.getByTestId('host-resources-status-srv-home').textContent()).trim(), '可承接 · 空闲');
  const pcCard = await page.getByTestId('host-resources-detail-host-srv-pc').textContent();
  assert.ok(pcCard.includes('32% · 已用 5.1 核 / 共 16 核'), `server view CPU metrics render: ${pcCard}`);
  assert.ok(pcCard.includes('53% · 已用 17.0 GB / 共 32.0 GB'), `server view memory metrics render: ${pcCard}`);
  const cpuFill = await fx(() => {
    const bar = document.querySelector('[data-testid="host-resources-detail-host-srv-pc"] [data-testid="host-resources-detail-bar-cpu"]');
    return { inline: bar.style.width, color: getComputedStyle(bar).backgroundColor, width: bar.getBoundingClientRect().width };
  });
  assert.equal(cpuFill.inline, '32%');
  assert.equal(cpuFill.color, 'rgb(90, 94, 101)', 'R164 c-26: 32% CPU uses the light neutral graphic ramp');
  assert.ok(cpuFill.width > 0, 'CPU progress bar has real pixels');

  // Compact waiting block only because doorbells.length > 0.
  const waiting = page.getByTestId('host-resources-waiting');
  await waiting.waitFor({ state: 'visible' });
  const waitingText = await waiting.textContent();
  assert.ok(waitingText.includes('等待空位'));
  assert.ok(waitingText.includes('R141 共享母版 r4'));
  assert.ok(waitingText.includes('仅公司-pc'));
  const cancelButton = page.getByTestId('host-resources-doorbell-cancel-R141');
  assert.equal((await cancelButton.textContent()).trim(), '取消');

  // Pause click -> set-scheduler-control set_paused true; summary and button update authoritatively.
  await pauseButton.click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-orchestrator-summary"]')?.textContent === '自动唤醒已暂停 · 共 1 个会话在跑 · 1 项等待空位');
  assert.equal((await pauseButton.textContent()).trim(), '恢复唤醒');
  let calls = await fx(() => window.fixture.r144.controlCalls.map((entry) => ({ ...entry })));
  assert.deepEqual(calls.at(-1), { serverId: 'srv-pc', input: { action: 'set_paused', paused: true } });
  assert.equal(await waiting.isVisible(), true, 'pausing never removes armed doorbells from the view');
  assert.equal(await cancelButton.isVisible(), true, 'cancel stays available while paused');

  // Resume click -> paused false, original summary returns.
  await pauseButton.click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-orchestrator-summary"]')?.textContent === '1 项任务正等主机空位 · 1 个会话在跑');
  assert.equal((await pauseButton.textContent()).trim(), '暂停唤醒');
  calls = await fx(() => window.fixture.r144.controlCalls.map((entry) => ({ ...entry })));
  assert.deepEqual(calls.at(-1), { serverId: 'srv-pc', input: { action: 'set_paused', paused: false } });

  // Cancel click -> owner-scoped cancel_doorbell; waiting block disappears completely (no blank area).
  await cancelButton.click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="host-resources-waiting"]'));
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-orchestrator-summary"]')?.textContent === '当前无任务被主机资源卡住 · 1 个会话在跑（其余受前置/同仓约束，见需求胶囊）');
  calls = await fx(() => window.fixture.r144.controlCalls.map((entry) => ({ ...entry })));
  assert.deepEqual(calls.at(-1), { serverId: 'srv-pc', input: { action: 'cancel_doorbell', controllerAgentId: 'ctrl-a', waitKey: 'R141' } });
  assert.equal(await popover.getByTestId('host-resources-waiting').count(), 0);
  assert.equal(await popover.locator('[data-testid^="host-resources-detail-host-"]').count(), 2, 'host cards remain after cancelling a bell');

  // Manual refresh re-invokes the view RPC and the per-host snapshots; layout remains bounded.
  const beforeRefresh = await fx(() => window.fixture.r144.invocations.filter((entry) => entry.name === 'cross-host-orchestrator.get-orchestrator-view').length);
  await page.getByTestId('host-resources-refresh').click();
  await page.waitForFunction((count) => window.fixture.r144.invocations.filter((entry) => entry.name === 'cross-host-orchestrator.get-orchestrator-view').length > count, beforeRefresh);
  const geometry = await fx(() => {
    const root = document.querySelector('[data-testid="host-resources-popover"]');
    const pop = document.querySelector('[data-testid="r144-popover"]');
    const r = pop.getBoundingClientRect();
    const cards = [...root.querySelectorAll('[data-testid^="host-resources-detail-host-"]')];
    return {
      overflowX: root.scrollWidth - root.clientWidth,
      cardsInside: cards.every((card) => { const cr = card.getBoundingClientRect(); return cr.left >= r.left - 1 && cr.right <= r.right + 1; }),
      summaryVisible: Boolean(document.querySelector('[data-testid="host-resources-orchestrator-summary"]')),
    };
  });
  assert.ok(geometry.overflowX <= 1, `detail content has no horizontal overflow (${geometry.overflowX})`);
  assert.equal(geometry.cardsInside, true);
  assert.equal(geometry.summaryVisible, true);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

test('R159 real Edge pause/resume control: native Pause/Play vector icons with clean text labels and zero pause/play emoji glyphs in any button', async () => {
  await fx(async (options) => {
    await window.fixture.mountHostResources(options);
  }, {
    hosts: R151_HOSTS,
    snapshots: R151_SNAPSHOTS,
    views: { 'srv-pc': r151ControllerView(), 'srv-home': r151WorkerView() },
  });
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-detail-area').waitFor({ state: 'visible' });
  await page.getByTestId('host-resources-row-srv-home').click();
  const popover = page.getByTestId('host-resources-popover');
  await popover.waitFor({ state: 'visible' });
  await page.getByTestId('host-resources-orchestrator-summary').waitFor({ state: 'visible' });
  const pauseButton = page.getByTestId('host-resources-pause-toggle');
  const inspectPauseControl = () => fx(() => {
    const button = document.querySelector('[data-testid="host-resources-pause-toggle"]');
    const allButtons = [...document.querySelectorAll('[role="button"], button')];
    const forbidden = /[\u23F8\u23EF\u23F9\u23FA\u25B6\u25B8\u25BA\u23F5\uFE0F]/u;
    return {
      label: button.getAttribute('aria-label'),
      role: button.getAttribute('role'),
      text: button.textContent.trim(),
      icons: [...button.querySelectorAll('[data-icon]')].map((el) => ({ icon: el.getAttribute('data-icon'), text: el.textContent })),
      forbiddenInAnyButton: allButtons.filter((el) => forbidden.test(el.textContent ?? '')).map((el) => el.textContent),
    };
  });
  let state = await inspectPauseControl();
  assert.equal(state.role, 'button');
  assert.equal(state.label, '暂停唤醒');
  assert.equal(state.text, '暂停唤醒', 'button text is the clean label only, never an emoji prefix');
  assert.deepEqual(state.icons, [{ icon: 'Pause', text: '' }], 'unpaused control renders the native Pause vector icon');
  assert.deepEqual(state.forbiddenInAnyButton, [], 'no button text contains pause/play emoji glyphs');

  await pauseButton.click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-orchestrator-summary"]')?.textContent === '自动唤醒已暂停 · 共 1 个会话在跑 · 1 项等待空位');
  state = await inspectPauseControl();
  assert.equal(state.label, '恢复唤醒');
  assert.equal(state.text, '恢复唤醒', 'paused button text is the clean label only');
  assert.deepEqual(state.icons, [{ icon: 'Play', text: '' }], 'paused control renders the native Play vector icon');
  assert.deepEqual(state.forbiddenInAnyButton, []);

  await pauseButton.click();
  await page.waitForFunction(() => document.querySelector('[data-testid="host-resources-orchestrator-summary"]')?.textContent === '1 项任务正等主机空位 · 1 个会话在跑');
  state = await inspectPauseControl();
  assert.equal(state.text, '暂停唤醒');
  assert.deepEqual(state.icons, [{ icon: 'Pause', text: '' }]);
  assert.deepEqual(state.forbiddenInAnyButton, []);
  const controlCalls = await fx(() => window.fixture.r144.controlCalls.map((entry) => ({ ...entry })));
  assert.deepEqual(controlCalls.slice(-2), [
    { serverId: 'srv-pc', input: { action: 'set_paused', paused: true } },
    { serverId: 'srv-pc', input: { action: 'set_paused', paused: false } },
  ]);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

test('R151 real Edge fallback: old/erroring get-orchestrator-view gracefully falls back to get-host-resources without breaking the R148 popover', async () => {
  await fx(async (options) => {
    await window.fixture.mountHostResources(options);
  }, {
    hosts: R151_HOSTS,
    snapshots: R151_SNAPSHOTS,
    views: { 'srv-pc': r151ControllerView() },
    viewFailures: ['srv-pc', 'srv-home'],
  });
  await page.getByTestId('host-resources-summary').click();
  await page.getByTestId('host-resources-row-srv-pc').click();
  const popover = page.getByTestId('host-resources-popover');
  await popover.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="host-resources-detail-host-"]').length === 2);
  const body = await popover.textContent();
  assert.ok(body.includes('跨主机实时资源'));
  assert.ok(body.includes('53% · 已用 17.0 GB / 共 32.0 GB'), `fallback still uses get-host-resources snapshots: ${body}`);
  assert.equal(await page.getByTestId('host-resources-orchestrator-summary').count(), 0, 'no orchestrator status bar on the legacy fallback');
  assert.equal(await page.getByTestId('host-resources-waiting').count(), 0);
  assert.equal(await page.getByTestId('host-resources-detail-bar-cpu').count(), 2);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await fx(() => window.fixture.r144Unmount());
});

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
      bar: bar ? { rect: rect(bar), css: css(bar, ['backgroundColor', 'borderBottomWidth', 'borderBottomColor', 'borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'borderTopLeftRadius']) } : null,
      summary: summary ? {
        rect: rect(summary), css: css(summary, ['paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom', 'flexDirection', 'alignItems', 'backgroundColor']),
        hitSlop: summary.getAttribute('data-hitslop'), ariaExpanded: summary.getAttribute('aria-expanded'), label: summary.getAttribute('aria-label'), text: summary.textContent,
      } : null,
      row: row ? { rect: rect(row), css: css(row, ['gap', 'flexDirection', 'alignItems', 'width', 'paddingLeft', 'paddingRight']), scrollWidth: row.scrollWidth, clientWidth: row.clientWidth } : null,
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
  assert.ok(Math.abs(data.summary.rect.height - 36) <= 0.6, `top row visual height is 36px, got ${data.summary.rect.height}`);
  assert.ok(Math.abs(data.bar.rect.height - (data.summary.rect.height + 1)) <= 0.6, 'bar adds only the 1px bottom hairline below the 36px row');
  assert.equal(data.summary.css.paddingLeft, '16px');
  assert.equal(data.summary.css.paddingRight, '16px');
  assert.deepEqual(JSON.parse(data.summary.hitSlop), { top: 4, bottom: 4, left: 0, right: 0 }, 'vertical hitSlop 4+4 keeps the 36px visual row at >=44px touch');
  assert.equal(data.summary.ariaExpanded, null, 'no intermediate collapsed/expanded layer on mobile');
  assert.equal(data.dots, 0, 'top bar never paints status dots');
  assert.equal(data.bars, 4, 'four equal host meter groups render');
  assert.equal(data.rings, 0);
  const widths = data.chips.map((chip) => chip.rect.width);
  assert.ok(Math.max(...widths) - Math.min(...widths) <= 0.6, `all four host columns have equal widths: ${widths.join(',')}`);
  for (let index = 0; index < data.chips.length; index += 1) {
    const chip = data.chips[index];
    assert.ok(chip, `chip ${index} exists`);
    assert.equal(chip.css.flexGrow, '1');
    assert.equal(chip.css.flexShrink, '1');
    assert.equal(chip.css.flexBasis, '0px');
    assert.equal(chip.css.minWidth, '0px');
    assert.equal(chip.css.gap, '5px');
    if (index > 0) {
      const gap = chip.rect.left - data.chips[index - 1].rect.right;
      assert.ok(Math.abs(gap - 6) <= 0.6, `gap between chip ${index - 1} and ${index} is 6px, got ${gap}`);
    }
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

test('R164 real Edge 390×844 drawer: one tap opens directly, vector Pause/Play, statusText badges, gradient bars, style toggle above bottom interval bar', async () => {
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
  // Style segmented radio sits directly above the bottom refresh interval row.
  const footer390 = await fx(() => {
    const q = (id) => document.querySelector(`[data-testid="${id}"]`);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const css = (el, props) => { const c = getComputedStyle(el); const out = {}; for (const prop of props) out[prop] = c[prop]; return out; };
    const group = q('host-resource-style-group');
    const bars = q('host-resource-style-bars');
    const rings = q('host-resource-style-rings');
    const interval = q('host-resource-interval-group');
    const refresh = q('host-resource-refresh');
    const drawer = q('host-resource-drawer');
    const buttons = [bars, rings].map((el) => ({ rect: rect(el), css: css(el, ['minHeight', 'height', 'paddingLeft', 'paddingRight', 'flexDirection', 'alignItems', 'justifyContent']), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, text: el.textContent, spanRects: el.querySelectorAll('span').length ? [...el.querySelectorAll('span')].map((span) => ({ rect: rect(span), lineRects: span.getClientRects().length })) : [] }));
    return {
      group: { rect: rect(group), css: css(group, ['flexDirection', 'alignItems', 'gap']), role: group.getAttribute('role'), label: group.getAttribute('aria-label') },
      buttons,
      interval: { rect: rect(interval), css: css(interval, ['flexDirection', 'height', 'padding']) },
      refresh: { rect: rect(refresh), text: refresh.textContent },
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
  assert.ok(footer390.group.rect.bottom <= footer390.interval.rect.top + 0.5, 'style row is above the bottom interval row');
  assert.ok(footer390.interval.rect.top - footer390.group.rect.bottom <= 12, 'style row sits directly above the interval row');
  assert.ok(footer390.refresh.rect.top >= footer390.interval.rect.top - 0.5 && footer390.refresh.rect.bottom <= footer390.drawerRect.bottom, 'manual refresh shares the bottom row');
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
    return {
      drawer: rect(drawer), group: rect(group), interval: rect(interval),
      scrollWidth: drawer.scrollWidth, clientWidth: drawer.clientWidth,
      buttons: [q('host-resource-style-bars'), q('host-resource-style-rings')].map((el) => ({ rect: rect(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, height: rect(el).height, top: rect(el).top, spanLineRects: [...el.querySelectorAll('span')].flatMap((span) => [...span.getClientRects()].map((r) => ({ top: Math.round(r.top), height: r.height }))) })),
      intervalButtons: [...interval.querySelectorAll('[data-testid^="host-resource-interval-"]')].map((el) => ({ text: el.textContent, rect: rect(el), top: rect(el).top, height: rect(el).height })),
      refresh: rect(q('host-resource-refresh')),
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
  assert.ok(footer320.group.bottom <= footer320.interval.top + 0.5, '320px style row stays above interval row');
  const intervalTops = footer320.intervalButtons.map((item) => item.top);
  assert.ok(Math.max(...intervalTops) - Math.min(...intervalTops) <= 0.5, '320px: 5/10/15/30s buttons remain on one row');
  assert.ok(Math.abs(footer320.intervalButtons[0].top - footer320.refresh.top) <= 0.5 || Math.abs((footer320.intervalButtons[0].rect.top + footer320.intervalButtons[0].height / 2) - (footer320.refresh.top + footer320.refresh.height / 2)) <= 6, '320px: manual refresh stays in the bottom row');
  assert.ok(footer320.interval.right <= footer320.refresh.left + 1, '320px interval group and refresh button do not overlap');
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
