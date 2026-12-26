import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * R164 — single authoritative usage-intensity gradient (c-26).
 *
 * resolveUsageIntensityColor(percent, { isDark, role, colors }) is pure and shared by the
 * mobile bars/rings/values, the drawer progress bars/percentages, and PC detail progress bars.
 */
const loadFormat = () => import("../client/host-resources-format.ts");

const lightColors = Object.freeze({ foreground: "#1a1a1e", foregroundMuted: "#71717a" });
const darkColors = Object.freeze({ foreground: "#f4f4f5", foregroundMuted: "#a1a1aa" });

function channels(hex) {
  assert.match(hex, /^#[0-9a-f]{6}$/);
  return [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
}

function luminance(hex) {
  const [r, g, b] = channels(hex).map((value) => {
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

const resolve = (format, percent, isDark, role) =>
  format.resolveUsageIntensityColor(percent, { isDark, role, colors: isDark ? darkColors : lightColors });

test("R164 gradient: missing, null and non-finite values return the theme muted token for every role and mode", async () => {
  const format = await loadFormat();
  assert.equal(typeof format.resolveUsageIntensityColor, "function");
  for (const isDark of [false, true]) {
    for (const role of ["graphic", "number", "alias"]) {
      for (const bad of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "50", {}, true]) {
        assert.equal(resolve(format, bad, isDark, role), isDark ? darkColors.foregroundMuted : lightColors.foregroundMuted, `${role}/${isDark}/${String(bad)}`);
      }
    }
  }
  // The muted fallback is the caller's live theme token, not a baked hex.
  const custom = { foreground: "#010203", foregroundMuted: "#abcdef" };
  assert.equal(format.resolveUsageIntensityColor(null, { isDark: false, role: "graphic", colors: custom }), "#abcdef");
});

test("R164 gradient: normal 0–64% interpolates light-down and dark-up with exact endpoints and clamped inputs", async () => {
  const format = await loadFormat();
  const graphLight = (p) => resolve(format, p, false, "graphic");
  const numLight = (p) => resolve(format, p, false, "number");
  const graphDark = (p) => resolve(format, p, true, "graphic");
  const numDark = (p) => resolve(format, p, true, "number");
  assert.equal(graphLight(0), "#9ca3af");
  assert.equal(graphLight(64), "#18181b");
  assert.equal(numLight(0), "#71717a");
  assert.equal(numLight(64), "#18181b");
  assert.equal(graphDark(0), "#6b7280");
  assert.equal(graphDark(64), "#f4f4f5");
  assert.equal(numDark(0), "#9ca3af");
  assert.equal(numDark(64), "#f4f4f5");
  // Endpoints at sampled percentages used by the 390×844 screenshots.
  assert.equal(graphLight(8), "#8c929d");
  assert.equal(graphLight(38), "#4e5057");
  assert.equal(graphLight(62), "#1c1c20");
  assert.equal(numLight(32), "#45454b");
  assert.equal(graphDark(8), "#7c828f");
  assert.equal(graphDark(38), "#bcbfc5");
  assert.equal(graphDark(62), "#f0f0f1");
  assert.equal(numDark(32), "#c8ccd2");
  // Clamping: below zero behaves as 0%, above 100% as 100%.
  assert.equal(graphLight(-25), graphLight(0));
  assert.equal(numLight(-0.5), numLight(0));
  assert.equal(graphDark(-100), graphDark(0));
  assert.equal(numDark(-1), numDark(0));
  // Fractions above 64 clamp to the end of the normal band until the warning threshold starts.
  assert.equal(graphLight(64.5), graphLight(64));
  // Monotonic darkening / brightening inside 0..64%.
  let previousLight = luminance(graphLight(0));
  let previousDark = luminance(graphDark(0));
  let previousNumLight = luminance(numLight(0));
  let previousNumDark = luminance(numDark(0));
  for (let percent = 1; percent <= 64; percent += 1) {
    const gl = luminance(graphLight(percent));
    const gd = luminance(graphDark(percent));
    const nl = luminance(numLight(percent));
    const nd = luminance(numDark(percent));
    assert.ok(gl <= previousLight + 1e-12, `light graphic must darken at ${percent}%`);
    assert.ok(gd >= previousDark - 1e-12, `dark graphic must brighten at ${percent}%`);
    assert.ok(nl <= previousNumLight + 1e-12, `light number must darken at ${percent}%`);
    assert.ok(nd >= previousNumDark - 1e-12, `dark number must brighten at ${percent}%`);
    previousLight = gl; previousDark = gd; previousNumLight = nl; previousNumDark = nd;
  }
  assert.ok(luminance(graphLight(64)) < luminance(graphLight(0)));
  assert.ok(luminance(graphDark(64)) > luminance(graphDark(0)));
});

test("R164 gradient: light-mode numbers keep a readable contrast floor across the normal band", async () => {
  const format = await loadFormat();
  const lightSurface2 = "#f4f4f5";
  const darkSurface2 = "#272a29";
  for (let percent = 0; percent <= 64; percent += 1) {
    const lightNumber = resolve(format, percent, false, "number");
    const darkNumber = resolve(format, percent, true, "number");
    assert.ok(contrast(lightNumber, lightSurface2) >= 4.39, `light number at ${percent}% contrast ${contrast(lightNumber, lightSurface2).toFixed(2)}`);
    assert.ok(contrast(darkNumber, darkSurface2) >= 5.7, `dark number at ${percent}% contrast ${contrast(darkNumber, darkSurface2).toFixed(2)}`);
    // The readable number ramp is never lighter than the specified floor.
    assert.ok(luminance(lightNumber) <= luminance("#71717a") + 1e-12);
    assert.ok(luminance(darkNumber) >= luminance("#9ca3af") - 1e-12);
  }
});

test("R164 gradient: 65–84% warning and 85–100% danger use exact soft amber/red ramps for graphics and numbers", async () => {
  const format = await loadFormat();
  const lightWarn = (p) => resolve(format, p, false, "graphic");
  const lightWarnNum = (p) => resolve(format, p, false, "number");
  const darkWarn = (p) => resolve(format, p, true, "graphic");
  const lightDanger = (p) => resolve(format, p, false, "graphic");
  const darkDanger = (p) => resolve(format, p, true, "graphic");
  assert.equal(lightWarn(65), "#d97706");
  assert.equal(lightWarn(84), "#9a3412");
  assert.equal(lightWarnNum(65), "#d97706");
  assert.equal(lightWarnNum(84), "#9a3412");
  assert.equal(darkWarn(65), "#f59e0b");
  assert.equal(darkWarn(84), "#fb923c");
  assert.equal(resolve(format, 65, true, "number"), "#f59e0b");
  assert.equal(resolve(format, 84, true, "number"), "#fb923c");
  assert.equal(lightWarn(74), "#bb570c");
  assert.equal(darkWarn(74), "#f89822");
  assert.equal(lightDanger(85), "#dc2626");
  assert.equal(lightDanger(100), "#991b1b");
  assert.equal(resolve(format, 85, false, "number"), "#dc2626");
  assert.equal(resolve(format, 100, false, "number"), "#991b1b");
  assert.equal(darkDanger(85), "#ef4444");
  assert.equal(darkDanger(100), "#ff6b6b");
  assert.equal(resolve(format, 85, true, "number"), "#ef4444");
  assert.equal(resolve(format, 100, true, "number"), "#ff6b6b");
  assert.equal(lightDanger(92), "#bd2121");
  assert.equal(darkDanger(92), "#f65656");
  assert.equal(lightWarn(150), lightDanger(100), "values above 100 clamp into the danger end");
  assert.equal(resolve(format, 1000, false, "graphic"), "#991b1b");
  assert.equal(resolve(format, 1000, true, "graphic"), "#ff6b6b");
  // Monotonic progress along each warning/danger ramp: every channel moves only toward
  // the deeper end colour (so each step is an interpolation progress increase).
  for (const [start, end, values] of [
    [lightWarn(65), lightWarn(84), Array.from({ length: 20 }, (_, i) => lightWarn(65 + i))],
    [darkWarn(65), darkWarn(84), Array.from({ length: 20 }, (_, i) => darkWarn(65 + i))],
    [lightDanger(85), lightDanger(100), Array.from({ length: 16 }, (_, i) => lightDanger(85 + i))],
    [darkDanger(85), darkDanger(100), Array.from({ length: 16 }, (_, i) => darkDanger(85 + i))],
  ]) {
    const s = channels(start);
    const e = channels(end);
    let previousProgress = -1;
    for (const value of values) {
      const c = channels(value);
      let progress = 0;
      let axes = 0;
      for (let i = 0; i < 3; i += 1) {
        if (e[i] === s[i]) continue;
        axes += 1;
        progress += (c[i] - s[i]) / (e[i] - s[i]);
        assert.ok(c[i] >= Math.min(s[i], e[i]) && c[i] <= Math.max(s[i], e[i]), `${value} stays between ${start} and ${end}`);
      }
      const mean = axes > 0 ? progress / axes : 0;
      assert.ok(mean >= previousProgress - 1e-9, `ramp ${start}->${end} progresses monotonically at ${value}`);
      previousProgress = mean;
    }
  }
  // The warning and danger bands are visually distinct from the normal end.
  assert.notEqual(lightWarn(65), resolve(format, 64, false, "graphic"));
  assert.notEqual(darkWarn(65), resolve(format, 64, true, "graphic"));
  assert.notEqual(lightDanger(85), lightWarn(84));
  assert.notEqual(darkDanger(85), darkWarn(84));
});

test("R164 gradient: alias keeps theme foreground below 65% peak and follows peak warning/danger at or above 65%", async () => {
  const format = await loadFormat();
  const alias = (peak, isDark) => format.resolveUsageIntensityColor(peak, { isDark, role: "alias", colors: isDark ? darkColors : lightColors });
  for (const isDark of [false, true]) {
    const colors = isDark ? darkColors : lightColors;
    for (const peak of [0, 1, 8, 32, 38, 50, 62, 64]) {
      assert.equal(alias(peak, isDark), colors.foreground, `alias peak ${peak}% (<65) stays theme foreground`);
    }
    // >=65% follows the peak warning ramp, >=85% the peak danger ramp.
    assert.equal(alias(65, isDark), isDark ? "#f59e0b" : "#d97706");
    assert.equal(alias(74, isDark), isDark ? "#f89822" : "#bb570c");
    assert.equal(alias(84, isDark), isDark ? "#fb923c" : "#9a3412");
    assert.equal(alias(85, isDark), isDark ? "#ef4444" : "#dc2626");
    assert.equal(alias(92, isDark), isDark ? "#f65656" : "#bd2121");
    assert.equal(alias(100, isDark), isDark ? "#ff6b6b" : "#991b1b");
    assert.equal(alias(null, isDark), colors.foregroundMuted);
    assert.equal(alias(Number.NaN, isDark), colors.foregroundMuted);
  }
  // Explicitly distinct from graphic at the same normal percentage.
  assert.notEqual(alias(38, false), resolve(format, 38, false, "graphic"));
  assert.equal(alias(38, false), lightColors.foreground);
});
