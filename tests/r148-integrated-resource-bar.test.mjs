import assert from "node:assert/strict";
import { test } from "node:test";

const loadFormat = () => import("../client/host-resources-format.ts");
const loadStore = () => import("../client/host-resources-store.ts");

const flush = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function snapshot(serverId, overrides = {}) {
  return {
    serverId,
    hostname: `${serverId}-host`,
    platform: "win32",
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
    containerCapped: false,
    capacityState: "open",
    sampledAt: 1_000,
    ...overrides,
  };
}

test("R148 format: short host names prefer 公/家/本/笼 aliases, adapt generic hostnames to short first characters and stay unique", async () => {
  const format = await loadFormat();
  assert.deepEqual(
    format.shortHostNames(["公司-笔记本", "公司-pc", "家里-pc", "公司-pc-cage"]),
    ["本", "公", "家", "笼"],
  );
  assert.deepEqual(
    format.shortHostNames(["公司-pc-cage", "家里-pc", "本机", "公司-pc"]),
    ["笼", "家", "本", "公"],
  );
  // Generic hostnames fall back to a short first character (CJK or Latin, upper-cased).
  assert.deepEqual(format.shortHostNames(["alpha-box", "beta-box", "studio", "北京-测试"]), ["A", "B", "S", "北"]);
  // Colliding generic prefixes escalate to a longer short name instead of rendering ambiguous chips.
  const colliding = format.shortHostNames(["公司-测试", "公司-运维", "公司-预发"]);
  assert.equal(colliding.length, 3);
  assert.equal(new Set(colliding).size, 3, `colliding short names must stay unique: ${colliding.join(",")}`);
  for (const short of colliding) assert.ok(short.length >= 1 && short.length <= 2, `short name stays compact: ${short}`);
  const duplicateLabels = format.shortHostNames(["alpha", "alpha"]);
  assert.equal(new Set(duplicateLabels).size, 2, `duplicate labels still disambiguate: ${duplicateLabels.join(",")}`);
  // R148-r2 X-03: meaningful-character extraction skips bracket punctuation, producing the exact
  // two-char collision aliases 研 / 零 / 零三 / 零四 instead of a dangling opening bracket.
  assert.deepEqual(
    format.shortHostNames([
      "研发-测试集群-训练节点-零〔一〕号",
      "研发-测试集群-训练节点-零〔二〕号",
      "研发-测试集群-训练节点-零〔三〕号",
      "研发-测试集群-训练节点-零〔四〕号",
    ]),
    ["研", "零", "零三", "零四"],
  );
  assert.deepEqual(format.shortHostNames([]), []);
});

test("R148 format: CPU/memory summary pairs use — for unready samples, keep genuine 0%, and severity thresholds follow normal/warning/danger tiers", async () => {
  const format = await loadFormat();
  assert.equal(format.HOST_RESOURCE_WARNING_THRESHOLD, 65);
  assert.equal(format.HOST_RESOURCE_DANGER_THRESHOLD, 85);
  assert.equal(format.formatMetricPercent(null), "—");
  assert.equal(format.formatMetricPercent(undefined), "—");
  assert.equal(format.formatMetricPercent(Number.NaN), "—");
  assert.equal(format.formatMetricPercent(0), "0");
  assert.equal(format.formatMetricPercent(44), "44");
  assert.equal(format.formatMetricPercent(100.4), "100");
  assert.equal(format.formatCpuMemPair(44, 68), "44/68");
  assert.equal(format.formatCpuMemPair(null, 88), "—/88");
  assert.equal(format.formatCpuMemPair(null, null), "—/—");
  assert.equal(format.formatCpuMemPair(0, 0), "0/0");
  assert.equal(format.formatCpuMemPair(undefined, 51), "—/51");

  assert.equal(format.metricSeverity(null), "unavailable");
  assert.equal(format.metricSeverity(0), "normal");
  assert.equal(format.metricSeverity(44), "normal");
  assert.equal(format.metricSeverity(64), "normal");
  assert.equal(format.metricSeverity(65), "warning");
  assert.equal(format.metricSeverity(72), "warning");
  assert.equal(format.metricSeverity(84), "warning");
  assert.equal(format.metricSeverity(85), "danger");
  assert.equal(format.metricSeverity(100), "danger");

  // CPU readiness is honest: cpuReady:false/null renders —, while a ready sample of 0% shows 0.
  const notReady = { cpuReady: false, cpuPercent: null };
  assert.equal(format.readyCpuPercent(notReady), null);
  assert.equal(format.readyCpuPercent({ cpuReady: false, cpuPercent: 57 }), null);
  assert.equal(format.readyCpuPercent({ cpuReady: true, cpuPercent: null }), null);
  assert.equal(format.readyCpuPercent({ cpuReady: true, cpuPercent: 0 }), 0);
  assert.equal(format.readyMemPercent(null), null);
  assert.equal(format.readyMemPercent({ memPercent: 0 }), 0);
  assert.equal(format.readyMemPercent({ memPercent: 88 }), 88);
  assert.equal(format.formatCpuMemPair(format.readyCpuPercent(notReady), format.readyMemPercent({ memPercent: 88 })), "—/88");
  assert.equal(format.formatCpuMemPair(format.readyCpuPercent({ cpuReady: true, cpuPercent: 0 }), format.readyMemPercent({ memPercent: 0 })), "0/0");
});

test("R148 format: wide-row exact used/total core and GB values keep their precision", async () => {
  const format = await loadFormat();
  assert.equal(format.formatCpuUsedTotal(snapshot("srv-a")), "3.5/8核");
  assert.equal(format.formatCpuUsedTotal(snapshot("srv-a", { cpuCores: 16, cpuUsedCores: 11.5 })), "11.5/16核");
  assert.equal(format.formatCpuUsedTotal(snapshot("srv-a", { cpuCores: 12.5, cpuUsedCores: 0 })), "0.0/12.5核");
  assert.equal(format.formatMemUsedTotal(snapshot("srv-a")), "21.8/32G");
  assert.equal(format.formatMemUsedTotal(snapshot("srv-a", { totalMemMB: 65536, usedMemMB: 41943, memPercent: 64 })), "41.0/64G");
  assert.equal(format.formatMemUsedTotal(snapshot("srv-a", { totalMemMB: 16384, usedMemMB: 16384, memPercent: 100 })), "16.0/16G");
});

test("R148 preferences: default collapsed on first run, explicit expanded preference persists across controllers and is shared across host instances", async () => {
  const { HostResourcesController, getSharedHostResourcesRuntime, resetSharedHostResourcesRuntime } = await loadStore();
  const fresh = new HostResourcesController({ setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(fresh.getState().collapsed, true, "first run defaults to the one-line collapsed Style A bar");
  assert.equal(fresh.getState().intervalSec, 10);
  fresh.dispose();

  const missing = new HostResourcesController({ storage: { read: () => null, write: () => {} }, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(missing.getState().collapsed, true, "missing stored preferences default to collapsed");
  missing.dispose();

  const invalid = new HostResourcesController({ storage: { read: () => ({ collapsed: "yes", intervalSec: 999 }), write: () => {} }, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(invalid.getState().collapsed, true, "invalid collapsed preference falls back to collapsed");
  assert.equal(invalid.getState().intervalSec, 10);
  invalid.dispose();

  const persisted = { collapsed: true, intervalSec: 10 };
  const writes = [];
  const storage = {
    read: () => persisted,
    write: (value) => { writes.push(value); persisted.collapsed = value.collapsed; persisted.intervalSec = value.intervalSec; },
  };
  const first = new HostResourcesController({ storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(first.getState().collapsed, true);
  first.setCollapsed(false);
  assert.equal(first.getState().collapsed, false, "clicking the summary row expands");
  assert.deepEqual(writes.at(-1), { collapsed: false, intervalSec: 10 }, "expanded state is written to storage");
  first.dispose();

  const second = new HostResourcesController({ storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(second.getState().collapsed, false, "expanded state is remembered across controllers");
  second.setCollapsed(true);
  assert.equal(second.getState().collapsed, true);
  second.dispose();
  const third = new HostResourcesController({ storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.equal(third.getState().collapsed, true, "collapsed state is remembered across controllers");
  third.dispose();

  const root = {};
  const sharedA = getSharedHostResourcesRuntime({ root, storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  const sharedB = getSharedHostResourcesRuntime({ root, storage, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  assert.strictEqual(sharedA, sharedB);
  sharedA.setCollapsed(true);
  assert.equal(sharedB.getState().collapsed, true);
  sharedB.setCollapsed(false);
  assert.equal(sharedA.getState().collapsed, false, "every host bundle observes the same persisted collapse state");
  resetSharedHostResourcesRuntime(root);
});

test("R148-r2 X-01: summary layout budget keeps four common chips fully visible and deterministically truncates 5/6/10 hosts to prefix + compact +K inside every measured width", async () => {
  const format = await loadFormat();
  assert.equal(typeof format.planHostSummaryLayout, "function", "R148-r2 must expose the deterministic summary layout budget");
  assert.equal(typeof format.estimateSummaryChipWidth, "function", "R148-r2 must expose the conservative chip width estimator");
  const model = (shortName, cpuPercent, memPercent) => ({
    shortName,
    cpuText: format.formatMetricPercent(cpuPercent),
    memText: format.formatMetricPercent(memPercent),
  });
  const widths = [];
  for (let width = 224; width <= 344; width += 1) widths.push(width);
  assert.equal(widths.length, 121, "bar measured widths 224..344 correspond to PC sidebar 240..360px");

  // Conservative visual width: a two-char CJK name is wider than a one-char name.
  const oneChar = model("零", 100, 100);
  const twoChar = model("零三", 100, 100);
  assert.ok(format.estimateSummaryChipWidth(twoChar, 9) > format.estimateSummaryChipWidth(oneChar, 9), "two-char CJK short name must cost more width budget than a single char");
  assert.ok(format.estimateSummaryChipWidth(model("W", 44, 68), 9) > format.estimateSummaryChipWidth(model("i", 44, 68), 9) - 0.0001);

  // Four common single-char hosts: every width shows all four (no +K), estimated width fits.
  const common = [
    model("本", 100, 100), model("公", 100, 100), model("家", 100, 100), model("笼", 100, 100),
  ];
  for (const width of widths) {
    const layout = format.planHostSummaryLayout(common, width);
    assert.equal(layout.shownCount, 4, `width ${width}: four common hosts must all be shown`);
    assert.equal(layout.hiddenCount, 0, `width ${width}: four common hosts need no +K badge`);
    assert.deepEqual(layout.shown.map((chip) => chip.shortName), ["本", "公", "家", "笼"]);
    assert.ok(layout.estimatedWidth <= width + 0.001, `width ${width}: four-chip estimate ${layout.estimatedWidth} must fit`);
    assert.ok(layout.fontSize >= 8.5 && layout.fontSize <= 12, `width ${width}: font size ${layout.fontSize} stays within compact readable steps`);
  }

  // Five extreme hosts: deterministic prefix + "+K" on narrow widths, all five when wide enough.
  const five = ["本", "公", "家", "笼", "备"].map((shortName) => model(shortName, 100, 100));
  let sawOverflow = false;
  let sawAll = false;
  for (const width of widths) {
    const layout = format.planHostSummaryLayout(five, width);
    assert.equal(layout.shownCount + layout.hiddenCount, 5, `width ${width}: every host is either shown or counted in +K`);
    assert.ok(layout.shownCount >= 1 && layout.shownCount <= 5, `width ${width}: valid shown count ${layout.shownCount}`);
    assert.deepEqual(layout.shown.map((chip) => chip.shortName), ["本", "公", "家", "笼", "备"].slice(0, layout.shownCount), `width ${width}: original-order prefix`);
    assert.ok(layout.estimatedWidth <= width + 0.001, `width ${width}: five-host layout estimate ${layout.estimatedWidth} must fit in ${width}`);
    if (layout.hiddenCount > 0) { sawOverflow = true; assert.equal(layout.overflowText, `+${layout.hiddenCount}`); }
    else { assert.equal(layout.overflowText, null); sawAll = true; }
  }
  assert.equal(sawOverflow, true, "narrow widths must exercise the +K budget fallback");
  assert.equal(sawAll, true, "wide widths must be able to fit all five hosts");
  const fiveAtNarrowest = format.planHostSummaryLayout(five, 224);
  assert.ok(fiveAtNarrowest.shownCount < 5 && fiveAtNarrowest.shownCount >= 1, "240px sidebar (bar 224px) cannot fit five extreme chips — must truncate");

  // Six normal hosts: some widths truncate, some fit all six; never over budget.
  const six = ["本", "公", "家", "笼", "备", "测"].map((shortName) => model(shortName, 44, 68));
  let sixOverflow = false;
  let sixAll = false;
  for (const width of widths) {
    const layout = format.planHostSummaryLayout(six, width);
    assert.equal(layout.shownCount + layout.hiddenCount, 6);
    assert.ok(layout.shownCount >= 1 && layout.shownCount <= 6);
    assert.ok(layout.estimatedWidth <= width + 0.001, `width ${width}: six-host estimate ${layout.estimatedWidth} must fit in ${width}`);
    if (layout.hiddenCount > 0) sixOverflow = true; else sixAll = true;
  }
  assert.equal(sixOverflow, true);
  assert.equal(sixAll, true);

  // Ten hosts: always truncated by budget, including +K badge widths, but at least one chip remains.
  const ten = ["本", "公", "家", "笼", "备", "测", "研", "运", "预", "构"].map((shortName) => model(shortName, 100, 100));
  for (const width of widths) {
    const layout = format.planHostSummaryLayout(ten, width);
    assert.equal(layout.shownCount + layout.hiddenCount, 10);
    assert.ok(layout.shownCount >= 1 && layout.shownCount < 10, `width ${width}: ten hosts must truncate to ${layout.shownCount} shown + ${layout.overflowText}`);
    assert.deepEqual(layout.shown.map((chip) => chip.shortName), ten.slice(0, layout.shownCount).map((chip) => chip.shortName));
    assert.ok(layout.estimatedWidth <= width + 0.001, `width ${width}: ten-host estimate ${layout.estimatedWidth} must fit in ${width}`);
    assert.match(layout.overflowText, /^\+\d+$/);
  }

  // X-03 two-char CJK names: true visual width budget still fits all four at every width (auto
  // density downgrade where narrow), never overflowing even at 240px with 100%/100% values.
  const twoCharSet = ["研", "零", "零三", "零四"].map((shortName) => model(shortName, 100, 100));
  for (const width of widths) {
    const layout = format.planHostSummaryLayout(twoCharSet, width);
    assert.equal(layout.shownCount, 4, `width ${width}: all four two-char chips must fit via compact density budget`);
    assert.equal(layout.hiddenCount, 0);
    assert.ok(layout.estimatedWidth <= width + 0.001, `width ${width}: two-char layout estimate ${layout.estimatedWidth} must fit in ${width}`);
    assert.ok(layout.fontSize >= 8.5, `width ${width}: compact density never goes below 8.5px (got ${layout.fontSize})`);
  }
  assert.ok(format.planHostSummaryLayout(twoCharSet, 224).fontSize < format.planHostSummaryLayout(common, 224).fontSize, "two-char names downgrade density at 240px");
});

test("R148-r2 W-01: null cpuUsedCores never produces a fabricated 0.0/16核 exact value", async () => {
  const format = await loadFormat();
  assert.equal(format.formatCpuUsedTotal({ cpuCores: 16, cpuUsedCores: 16.0 }), "16.0/16核");
  assert.equal(format.formatCpuUsedTotal({ cpuCores: 16, cpuUsedCores: 11.5 }), "11.5/16核");
  const degraded = format.formatCpuUsedTotal({ cpuCores: 16, cpuUsedCores: null });
  assert.notEqual(degraded, "0.0/16核", "null used cores must never be coerced to a fabricated 0.0 exact value");
  assert.equal(degraded, "—", "null used cores degrade to an honest placeholder");
});
