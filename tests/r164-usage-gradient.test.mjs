import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * R188 supersedes the R164 usage-intensity gradient on host resource surfaces.
 * Colours now express only the scheduler verdict: numbers/bars stay neutral unless that resource
 * actually triggered the limitation; the approved reference palette keeps small text ≥4.5:1.
 */
const loadModel = () => import("../client/capacity-view-model.ts");

// R188 r3 R2-01: approved light capacity muted token is slightly deeper (#6a6a73) than the
// host theme's generic foregroundMuted (#71717a), because muted rows also render on surface2.
const lightColors = Object.freeze({ foreground: "#1a1a1e", foregroundMuted: "#6a6a73" });
const darkColors = Object.freeze({ foreground: "#f4f4f5", foregroundMuted: "#a1a1aa" });

function luminance(hex) {
  const channels = [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
  const [r, g, b] = channels.map((value) => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("R188 colors: neutral metric defaults, triggered-only warning/danger colours, approved light palette", async () => {
  const model = await loadModel();
  const palette = model.capacityPalette(false, lightColors);
  assert.equal(palette.success, "#20744A");
  assert.equal(palette.warning, "#b45309");
  assert.equal(palette.danger, "#b04138");
  assert.equal(palette.foregroundMuted, "#6a6a73", "approved light muted row token");
  assert.equal(model.CAPACITY_PALETTES.light.foregroundMuted, "#6a6a73");
  const legacyHostTheme = model.capacityPalette(false, { foreground: "#1a1a1e", foregroundMuted: "#71717a" });
  assert.equal(legacyHostTheme.foregroundMuted, "#6a6a73", "capacity rows use the approved token, not the light host default #71717a that fails on surface2");
  // Not triggered: neutral foreground regardless of how high the raw percentage is.
  for (const tone of ["ok", "warning", "danger", "muted"]) {
    assert.equal(model.capacityMetricColor(false, tone, false, lightColors), lightColors.foreground);
    assert.equal(model.capacityBarColor(false, tone, false, lightColors), palette.neutralBar);
  }
  // Triggered resource follows the conclusion tone.
  assert.equal(model.capacityMetricColor(true, "warning", false, lightColors), "#b45309");
  assert.equal(model.capacityMetricColor(true, "danger", false, lightColors), "#b04138");
  assert.equal(model.capacityBarColor(true, "warning", false, lightColors), "#b45309");
  assert.equal(model.capacityBarColor(true, "danger", false, lightColors), "#b04138");
  // Green never colours metrics.
  assert.equal(model.capacityMetricColor(true, "ok", false, lightColors), lightColors.foreground);
});

test("R188 colors: dark palette keeps approved amber/red/green and neutral triggers", async () => {
  const model = await loadModel();
  const palette = model.capacityPalette(true, darkColors);
  assert.equal(palette.success, "#4ade80");
  assert.equal(palette.warning, "#f59e0b");
  assert.equal(palette.danger, "#ff7b72");
  assert.equal(model.capacityDotColor("ok", true, darkColors), "#4ade80");
  assert.equal(model.capacityMetricColor(true, "warning", true, darkColors), "#f59e0b");
  assert.equal(model.capacityMetricColor(true, "danger", true, darkColors), "#ff7b72");
  assert.equal(model.capacityMetricColor(false, "danger", true, darkColors), darkColors.foreground);
  assert.equal(model.capacityBarColor(false, "warning", true, darkColors), palette.neutralBar);
});

test("R188 colors: green conclusion text uses normal foreground while warning/danger colour dot and text", async () => {
  const model = await loadModel();
  for (const isDark of [false, true]) {
    const colors = isDark ? darkColors : lightColors;
    const palette = model.capacityPalette(isDark, colors);
    assert.equal(model.capacityConclusionColor("ok", isDark, colors), colors.foreground, "可承接 text is ordinary foreground");
    assert.equal(model.capacityDotColor("ok", isDark, colors), palette.success, "only its status dot is green");
    assert.equal(model.capacityConclusionColor("warning", isDark, colors), palette.warning);
    assert.equal(model.capacityDotColor("warning", isDark, colors), palette.warning);
    assert.equal(model.capacityConclusionColor("danger", isDark, colors), palette.danger);
    assert.equal(model.capacityDotColor("danger", isDark, colors), palette.danger);
    assert.equal(model.capacityConclusionColor("muted", isDark, colors), colors.foregroundMuted);
  }
});

test("R188 colors: all small text colours reach 4.5:1 contrast on their light and dark surfaces", async () => {
  const model = await loadModel();
  // Test-double theme surfaces (tests/ui-browser/browser-host.jsx): light surface0 #ffffff / surface1 #fafafa / surface2 #f4f4f5 (collapsed mobile bar), dark #0b0b0e / #131318 / #1b1b22.
  for (const [label, fg, bg] of [
    ["light warning on surface0", "#b45309", "#ffffff"],
    ["light warning on surface1", "#b45309", "#fafafa"],
    ["light danger on surface0", "#b04138", "#ffffff"],
    ["light danger on surface1", "#b04138", "#fafafa"],
    ["light foreground on surface0", "#1a1a1e", "#ffffff"],
    ["light muted on surface0", "#6a6a73", "#ffffff"],
    ["light muted on surface1", "#6a6a73", "#fafafa"],
    ["light muted on surface2 collapsed mobile bar", "#6a6a73", "#f4f4f5"],
    ["dark warning on surface0", "#f59e0b", "#0b0b0e"],
    ["dark warning on surface1", "#f59e0b", "#131318"],
    ["dark danger on surface0", "#ff7b72", "#0b0b0e"],
    ["dark danger on surface1", "#ff7b72", "#131318"],
    ["dark foreground on surface0", "#f4f4f5", "#0b0b0e"],
    ["dark muted on surface0", "#a1a1aa", "#0b0b0e"],
    ["dark muted on surface1", "#a1a1aa", "#131318"],
    ["dark muted on surface2 collapsed mobile bar", "#a1a1aa", "#1b1b22"],
  ]) {
    assert.ok(contrast(fg, bg) >= 4.5, `${label}: ${contrast(fg, bg).toFixed(2)} < 4.5`);
  }
  // R188 r3 explicit approved-token headroom: light muted reaches >=4.7 on surface2 and >=5.0 on surface1/0.
  assert.ok(contrast("#6a6a73", "#f4f4f5") >= 4.7, `light muted token on surface2 ${contrast("#6a6a73", "#f4f4f5").toFixed(4)}`);
  assert.ok(contrast("#6a6a73", "#fafafa") >= 5.0, `light muted token on surface1 ${contrast("#6a6a73", "#fafafa").toFixed(4)}`);
  assert.ok(contrast("#6a6a73", "#ffffff") >= 5.0, `light muted token on surface0 ${contrast("#6a6a73", "#ffffff").toFixed(4)}`);
  for (const isDark of [false, true]) {
    const colors = isDark ? darkColors : lightColors;
    const surface = isDark ? "#0b0b0e" : "#ffffff";
    for (const tone of ["ok", "warning", "danger", "muted"]) {
      assert.ok(contrast(model.capacityConclusionColor(tone, isDark, colors), surface) >= 4.5, `${isDark}/${tone}`);
      assert.ok(contrast(model.capacityMetricColor(true, tone === "ok" ? "danger" : tone, isDark, colors), surface) >= 4.5, `${isDark}/${tone}/metric`);
    }
  }
});

test("R188 colors: reservation segments are quiet grays and status dots use distinct shapes, never colour alone", async () => {
  const model = await loadModel();
  assert.equal(model.capacityReservationColor(false), "#d4d4d8");
  assert.equal(model.capacityReservationColor(true), "#52525b");
  assert.equal(model.CAPACITY_DOT_SHAPES.ok, "solid-circle");
  assert.equal(model.CAPACITY_DOT_SHAPES.small_only, "half-circle");
  assert.equal(model.CAPACITY_DOT_SHAPES.wait, "hollow-circle");
  assert.equal(model.CAPACITY_DOT_SHAPES.red, "solid-square");
  assert.equal(model.CAPACITY_DOT_SHAPES.backing_off, "hollow-circle");
  assert.equal(model.CAPACITY_DOT_SHAPES.probing, "ring-dot");
  assert.equal(model.CAPACITY_DOT_SHAPES.paused, "pause-bars");
  assert.equal(model.CAPACITY_DOT_SHAPES.controller, "hollow-circle-muted");
  assert.equal(model.CAPACITY_DOT_SHAPES.offline, "dash");
  assert.equal(model.CAPACITY_DOT_SHAPES.unknown, "hollow-diamond");
  const distinctCore = ["ok", "small_only", "wait", "red", "probing", "paused", "controller"].map((k) => model.CAPACITY_DOT_SHAPES[k]);
  assert.equal(new Set(distinctCore).size, 7, "four conclusions, probing, pause and controller all differ in shape");
});

test("R188 progress bars: R190 remaining battery is full at idle and empty at the role admit line (worker uses 80%); legacy pressure fields are preserved; zero usable memory is empty and red", async () => {
  const model = await loadModel();
  const shared = await import("../shared/capacity-verdict.ts");
  const green = shared.selectCapacityVerdict({ evaluations: { heavy: { admitted: true, elasticState: "open", reason: "可承接" }, normal: { admitted: true, elasticState: "open", reason: "可承接" }, light: { admitted: true, elasticState: "open", reason: "可承接" } } });
  const red = shared.selectCapacityVerdict({ evaluations: { heavy: { admitted: false, elasticState: "cruise", reason: "CPU 仅剩 30%", capacityLimit: { cpu: true, memory: false, cpuSustained: true, cpuBurst: false, memoryBottomLine: false, memoryAlert: false } }, normal: { admitted: false, elasticState: "cruise", reason: "CPU 仅剩 30%" }, light: { admitted: false, elasticState: "cruise", reason: "CPU 仅剩 30%" } } });
  // R196: expanded bar total length === true remaining fraction (1 - cpuAvg60s; availMemMB / totalMemMB);
  // legacy pressure fields (cpuBarFraction/memoryBarFraction) stay preserved for existing consumers.
  const at70 = shared.buildCapacityMetrics({ role: "interactive", totalMemMB: 32_768, availMemMB: 24_576, baseReserveMB: 3072, cpuCores: 16, cpuAvg60s: 0.70, cpuShortRatio: 0.70, cpuAvg60sSpanMs: 60_000 }, red);
  assert.equal(at70.cpuBarFraction, 1);
  assert.ok(Math.abs(at70.cpuRemainingFraction - 0.30) < 1e-9, "R196: 70% used -> 30% true remaining bar total");
  assert.ok(Math.abs(at70.netCpuRemaining - 0.30) < 1e-9);
  assert.equal(at70.reservedCpuSegment, 0);
  assert.equal(at70.admitCpuThreshold, 0.7);
  const below = shared.buildCapacityMetrics({ role: "interactive", totalMemMB: 32_768, availMemMB: 24_576, baseReserveMB: 3072, cpuCores: 16, cpuAvg60s: 0.35, cpuShortRatio: 0.35, cpuAvg60sSpanMs: 60_000 }, green);
  assert.ok(Math.abs(below.cpuBarFraction - 0.5) < 1e-9);
  assert.ok(Math.abs(below.cpuRemainingFraction - 0.65) < 1e-9, "R196: used 35% -> 65% true remaining");
  const idle = shared.buildCapacityMetrics({ role: "interactive", totalMemMB: 32_768, availMemMB: 24_576, baseReserveMB: 3072, cpuCores: 16, cpuAvg60s: 0, cpuShortRatio: 0, cpuAvg60sSpanMs: 60_000 }, green);
  assert.equal(idle.cpuRemainingFraction, 1, "idle CPU lights the whole battery");
  // worker legacy bar fraction uses 80%, while R196 remaining fraction is true remaining (1 - cpuAvg60s).
  const workerHalf = shared.buildCapacityMetrics({ role: "worker", totalMemMB: 32_768, availMemMB: 24_576, baseReserveMB: 2048, cpuCores: 16, cpuAvg60s: 0.40, cpuShortRatio: 0.40, cpuAvg60sSpanMs: 60_000 }, green);
  assert.equal(workerHalf.admitCpuThreshold, 0.8);
  assert.ok(Math.abs(workerHalf.cpuBarFraction - 0.5) < 1e-9);
  assert.ok(Math.abs(workerHalf.cpuRemainingFraction - 0.60) < 1e-9);
  const workerFull = shared.buildCapacityMetrics({ role: "worker", totalMemMB: 32_768, availMemMB: 24_576, baseReserveMB: 2048, cpuCores: 16, cpuAvg60s: 0.80, cpuShortRatio: 0.80, cpuAvg60sSpanMs: 60_000 }, red);
  assert.equal(workerFull.cpuBarFraction, 1);
  assert.ok(Math.abs(workerFull.cpuRemainingFraction - 0.20) < 1e-9);
  // Memory: R196 total length = physical availMemMB / totalMemMB; legacy memoryBarFraction stays preserved.
  const zeroMem = shared.buildCapacityMetrics({ role: "interactive", totalMemMB: 16_384, availMemMB: 3_072, baseReserveMB: 3072, cpuCores: 16, cpuAvg60s: 0.1, cpuShortRatio: 0.1, cpuAvg60sSpanMs: 60_000 }, red);
  assert.equal(zeroMem.availableAfterReserveMB, 0);
  assert.equal(zeroMem.memoryBarFraction, 1);
  assert.ok(Math.abs(zeroMem.memRemainingFraction - 3_072 / 16_384) < 1e-9, "R196: physical available 3GB/16GB = 18.75%");
  const halfMem = shared.buildCapacityMetrics({ role: "interactive", totalMemMB: 19_456, availMemMB: 9_728, baseReserveMB: 3072, cpuCores: 16, cpuAvg60s: 0.1, cpuShortRatio: 0.1, cpuAvg60sSpanMs: 60_000 }, green);
  assert.ok(Math.abs(halfMem.memoryBarFraction - (1 - 6656 / 16384)) < 1e-9);
  assert.ok(Math.abs(halfMem.memRemainingFraction - 0.5) < 1e-9, "R196 memory remaining = physical avail / total");
  assert.equal(halfMem.availableAfterReserveGB, 6.5);
  assert.equal(halfMem.displayAvailMemGB, 9.5);
  // Reservation gray segments sit strictly INSIDE total true remaining; solid + gray === total.
  const reservedVerdict = shared.selectCapacityVerdict({ evaluations: { heavy: { admitted: true, elasticState: "open", reason: "可承接", pendingBufferMB: 1024, pendingReservationCores: 1 }, normal: { admitted: true, elasticState: "open", reason: "可承接" }, light: { admitted: true, elasticState: "open", reason: "可承接" } } });
  const reserved = shared.buildCapacityMetrics({ role: "interactive", totalMemMB: 16_384, availMemMB: 12_000, baseReserveMB: 3072, cpuCores: 16, cpuAvg60s: 0.70, cpuShortRatio: 0.70, cpuAvg60sSpanMs: 60_000 }, reservedVerdict);
  assert.equal(reserved.reservedCores, 1);
  assert.equal(reserved.reservedMemMB, 1024);
  assert.equal(reserved.cpuBarFraction, 1);
  assert.equal(reserved.reservedCpuBarFraction, 0);
  assert.ok(reserved.cpuBarFraction + reserved.reservedCpuBarFraction <= 1);
  assert.ok(reserved.memoryBarFraction + reserved.reservedMemBarFraction <= 1);
  assert.ok(reserved.reservedMemBarFraction > 0);
  assert.ok(Math.abs(reserved.cpuRemainingFraction - 0.30) < 1e-9);
  assert.ok(Math.abs(reserved.reservedCpuSegment - 1 / 16) < 1e-9);
  assert.ok(Math.abs(reserved.netCpuRemaining + reserved.reservedCpuSegment - reserved.cpuRemainingFraction) < 1e-12);
  assert.ok(Math.abs(reserved.memRemainingFraction - 12_000 / 16_384) < 1e-9);
  assert.ok(Math.abs(reserved.reservedMemSegment - 1024 / 16_384) < 1e-9);
  assert.ok(Math.abs(reserved.memRemainingFraction - (reserved.netMemRemaining + reserved.reservedMemSegment)) < 1e-12);
  assert.ok(reserved.netMemRemaining < reserved.memRemainingFraction);
  void model;
});
