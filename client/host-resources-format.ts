import type { HostResourcesSnapshot } from "../shared/host-resources.ts";

/**
 * R188 — pure formatting helpers for the compact collapsed meters.
 *
 * The old fixed 65/85 colour thresholds and the short-window severity classifier were removed:
 * colours now come exclusively from the scheduler verdict/trigger model in capacity-view-model.
 * Helpers here stay free of React / React Native imports so Node tests can exercise them.
 */

function parseColorRgb(color: unknown): [number, number, number] | null {
  if (typeof color !== "string") return null;
  const trimmed = color.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(trimmed);
  if (hex) {
    const digits = hex[1];
    if (digits.length === 3) {
      return [Number.parseInt(digits[0] + digits[0], 16), Number.parseInt(digits[1] + digits[1], 16), Number.parseInt(digits[2] + digits[2], 16)];
    }
    return [Number.parseInt(digits.slice(0, 2), 16), Number.parseInt(digits.slice(2, 4), 16), Number.parseInt(digits.slice(4, 6), 16)];
  }
  const rgb = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)/.exec(trimmed);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return null;
}

/** Perceived-brightness dark check for surface/theme colors (RWS-compatible 0.299/0.587/0.114). */
export function isDarkColor(color: unknown): boolean {
  const rgb = parseColorRgb(color);
  if (!rgb) return false;
  return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] < 128;
}

export function clampPercentValue(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** Visible value for CPU/memory percentages: an em dash when not ready, otherwise rounded integer. */
export function formatMetricPercent(value: number | null | undefined): string {
  const clamped = clampPercentValue(value);
  return clamped === null ? "—" : String(clamped);
}

/** Style A summary ratio pair: `44/68`, `—/88` when only CPU is still sampling, `—/—` when offline. */
export function formatCpuMemPair(cpuPercent: number | null | undefined, memPercent: number | null | undefined): string {
  return `${formatMetricPercent(cpuPercent)}/${formatMetricPercent(memPercent)}`;
}

/** CPU is only ready when the daemon explicitly says so and carries a real numeric percentage. */
export function readyCpuPercent(
  snapshot: { cpuReady?: boolean; cpuPercent?: number | null } | null | undefined,
): number | null {
  if (!snapshot || snapshot.cpuReady !== true) return null;
  return clampPercentValue(snapshot.cpuPercent);
}

export function readyMemPercent(
  snapshot: { memPercent?: number | null } | null | undefined,
): number | null {
  if (!snapshot) return null;
  return clampPercentValue(snapshot.memPercent);
}

export function formatCoresTotal(cores: number): string {
  if (!Number.isFinite(cores) || cores <= 0) return "—";
  return Math.abs(cores - Math.round(cores)) < 0.05 ? String(Math.round(cores)) : cores.toFixed(1).replace(/\.0$/, "");
}

export function formatMemoryTotalG(totalMemMB: number): string {
  const gb = Math.max(0, totalMemMB) / 1024;
  return Math.abs(gb - Math.round(gb)) < 0.05 ? `${Math.round(gb)}G` : `${gb.toFixed(1)}G`;
}

export function formatUsedG(usedMemMB: number): string {
  return (Math.max(0, usedMemMB) / 1024).toFixed(1);
}

/** Exact wide-row CPU used/total, e.g. `2.6/8核` or `16.0/16核`. */
export function formatCpuUsedTotal(snapshot: Pick<HostResourcesSnapshot, "cpuCores" | "cpuUsedCores">): string {
  const used = snapshot.cpuUsedCores;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return "—";
  return `${used.toFixed(1)}/${formatCoresTotal(snapshot.cpuCores)}核`;
}

/** Exact wide-row memory used/total GB, e.g. `17.0/32G` or `64.0/64G`. */
export function formatMemUsedTotal(snapshot: Pick<HostResourcesSnapshot, "usedMemMB" | "totalMemMB">): string {
  return `${formatUsedG(snapshot.usedMemMB)}/${formatMemoryTotalG(snapshot.totalMemMB)}`;
}

const SHORT_NAME_ALIAS_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/cage|笼/i, "笼"],
  [/笔记本|laptop|notebook|macbook|便携/i, "本"],
  [/家里|home|家/i, "家"],
  [/本机|local|主控|controller/i, "本"],
  [/公司|company|office|公/i, "公"],
];

function preferredShortName(label: string): string {
  const trimmed = String(label ?? "").trim();
  for (const [pattern, alias] of SHORT_NAME_ALIAS_RULES) {
    if (pattern.test(trimmed)) return alias;
  }
  const match = /[\p{L}\p{N}]/u.exec(trimmed);
  if (!match) return "?";
  return match[0].toUpperCase();
}

function shortNameCandidates(label: string): string[] {
  const trimmed = String(label ?? "").trim();
  const preferred = preferredShortName(trimmed);
  const candidates: string[] = [preferred];
  const push = (value: string) => {
    const trimmedValue = String(value ?? "").trim();
    if (trimmedValue.length > 0 && !candidates.includes(trimmedValue)) candidates.push(trimmedValue);
  };
  const segments = trimmed.split(/[\s\-_./·|:：()（）\[\]{}]+/u).filter((segment) => segment.length > 0);
  const meaningfulChars = (segment: string): string[] => [...segment].filter((ch) => /[\p{L}\p{N}]/u.test(ch));
  for (const segment of [...segments].reverse()) {
    const chars = meaningfulChars(segment);
    push(chars[0] ?? "");
    if (chars.length > 1) push(chars.slice(0, 2).join(""));
  }
  for (const segment of segments) {
    const chars = meaningfulChars(segment);
    if (chars.length > 1) push(chars.slice(0, 2).join(""));
  }
  const compact = segments.map((segment) => meaningfulChars(segment).join("")).join("");
  for (let length = 2; length <= Math.min(4, compact.length); length += 1) push([...compact].slice(0, length).join(""));
  push([...trimmed].slice(0, 6).join(""));
  return candidates;
}

/**
 * R188 keeps the R148 ultra-short names for the one-line collapsed bar.
 * Fleet aliases: 公司-笔记本 -> 本, 公司-pc -> 公, 家里-pc -> 家, 公司-pc-cage -> 笼.
 */
export function shortHostNames(labels: readonly string[]): string[] {
  const list = Array.isArray(labels) ? labels.map((label) => String(label ?? "")) : [];
  if (list.length === 0) return [];
  const candidates = list.map((label) => shortNameCandidates(label));
  const preferredCounts = new Map<string, number>();
  for (const list of candidates) {
    const preferred = list[0] ?? "?";
    preferredCounts.set(preferred, (preferredCounts.get(preferred) ?? 0) + 1);
  }
  const result: string[] = new Array(list.length).fill("");
  const used = new Set<string>();
  for (let index = 0; index < list.length; index += 1) {
    const preferred = candidates[index][0] ?? "?";
    if (preferredCounts.get(preferred) === 1 && !used.has(preferred)) {
      result[index] = preferred;
      used.add(preferred);
    }
  }
  for (let index = 0; index < list.length; index += 1) {
    if (result[index]) continue;
    let chosen: string | null = null;
    for (const candidate of candidates[index]) {
      if (!used.has(candidate)) {
        chosen = candidate;
        break;
      }
    }
    if (chosen === null) {
      const base = candidates[index][0] ?? "?";
      let suffix = 2;
      while (used.has(`${base}${suffix}`)) suffix += 1;
      chosen = `${base}${suffix}`;
    }
    result[index] = chosen;
    used.add(chosen);
  }
  return result;
}

/* --------------------------------------------------------------------------------------------- */
/* R148-r2 X-01/X-03: deterministic one-line summary capacity budget                            */
/* --------------------------------------------------------------------------------------------- */

export interface HostSummaryChipModel {
  readonly shortName: string;
  readonly cpuText: string;
  readonly memText: string;
}

export interface HostSummaryLayout {
  readonly fontSize: number;
  readonly dotSize: number;
  readonly shown: readonly HostSummaryChipModel[];
  readonly shownCount: number;
  readonly hiddenCount: number;
  readonly overflowText: string | null;
  readonly estimatedWidth: number;
}

/** Descending density steps; the planner picks the largest step that fits all hosts, or falls back to +K at the preferred step. */
export const HOST_SUMMARY_FONT_STEPS: readonly number[] = Object.freeze([12, 11, 10.5, 10, 9.5, 9, 8.5]);
export const HOST_SUMMARY_MIN_FONT_SIZE = 8.5;
const HOST_SUMMARY_DEFAULT_WIDTH = 304;
const WIDTH_EPSILON = 0.001;

function summaryDotSizeForFont(fontSize: number): number {
  return fontSize <= 9.5 ? 4 : 5;
}

function summaryDotMargin(dotSize: number): number {
  return dotSize <= 4 ? 1.5 : 2;
}

function summaryMinGap(fontSize: number): number {
  return fontSize >= 9.5 ? 2 : 1;
}

/**
 * Conservative per-character width budget (measured against Edge system-ui at weight 500 with
 * tabular numerals, plus headroom). CJK/fullwidth glyphs cost one full em; ASCII digits ~0.595em,
 * Latin letters ~0.68em, slash ~0.44em, plus ~0.76em, space ~0.31em. A two-char CJK short name
 * therefore costs a full extra em over a one-char alias (X-03).
 */
export function summaryCharWidthEm(ch: string): number {
  if (ch === " ") return 0.31;
  if (ch === "+") return 0.76;
  if (ch === "/") return 0.44;
  if (ch === "—" || ch === "…") return 1.0;
  if (ch >= "0" && ch <= "9") return 0.595;
  if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z")) return 0.68;
  const codePoint = ch.codePointAt(0) ?? 0;
  if (codePoint < 0x80) {
    if (ch === "." || ch === "," || ch === ":" || ch === ";" || ch === "'" || ch === "`") return 0.35;
    if (ch === "-" || ch === "_") return 0.45;
    return 0.56;
  }
  return 1.0;
}

export function estimateSummaryTextWidth(text: string, fontSize: number): number {
  let em = 0;
  for (const ch of String(text ?? "")) em += summaryCharWidthEm(ch);
  return em * fontSize;
}

export function estimateSummaryChipWidth(chip: HostSummaryChipModel, fontSize: number): number {
  const dotSize = summaryDotSizeForFont(fontSize);
  return dotSize + summaryDotMargin(dotSize)
    + estimateSummaryTextWidth(`${chip.shortName} ${chip.cpuText}/${chip.memText}`, fontSize);
}

function estimateOverflowBadgeWidth(hiddenCount: number, fontSize: number): number {
  // The compact `+K` badge is a single text span with marginLeft:1 in the component.
  return estimateSummaryTextWidth(`+${hiddenCount}`, fontSize) + 1;
}

export function preferredSummaryFontSize(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 11;
  if (width < 260) return 9;
  if (width < 300) return 10;
  if (width < 332) return 11;
  return 12;
}

interface LayoutChoice {
  shownCount: number;
  hiddenCount: number;
  overflowText: string | null;
  estimatedWidth: number;
}

function fitAllAtFont(
  chips: readonly HostSummaryChipModel[],
  width: number,
  fontSize: number,
): LayoutChoice | null {
  const gap = summaryMinGap(fontSize);
  let occupied = 0;
  for (let index = 0; index < chips.length; index += 1) {
    occupied += estimateSummaryChipWidth(chips[index], fontSize);
    if (index > 0) occupied += gap;
  }
  if (occupied > width + WIDTH_EPSILON) return null;
  return { shownCount: chips.length, hiddenCount: 0, overflowText: null, estimatedWidth: occupied };
}

function truncateAtFont(
  chips: readonly HostSummaryChipModel[],
  width: number,
  fontSize: number,
): LayoutChoice {
  const gap = summaryMinGap(fontSize);
  const total = chips.length;
  if (total === 0) return { shownCount: 0, hiddenCount: 0, overflowText: null, estimatedWidth: 0 };
  let prefixWidth = 0;
  let best: LayoutChoice | null = null;
  for (let count = 1; count <= total; count += 1) {
    prefixWidth += estimateSummaryChipWidth(chips[count - 1], fontSize);
    const hidden = total - count;
    if (hidden === 0) {
      const occupied = prefixWidth + gap * (count - 1);
      if (occupied <= width + WIDTH_EPSILON) {
        best = { shownCount: count, hiddenCount: 0, overflowText: null, estimatedWidth: occupied };
      }
      continue;
    }
    const badgeWidth = estimateOverflowBadgeWidth(hidden, fontSize);
    const itemCount = count + 1;
    const occupied = prefixWidth + badgeWidth + gap * (itemCount - 1);
    if (occupied <= width + WIDTH_EPSILON) {
      best = { shownCount: count, hiddenCount: hidden, overflowText: `+${hidden}`, estimatedWidth: occupied };
    }
  }
  if (best) return best;
  // Practically unreachable with compact short names, but guarantee at least the first host +K
  // rather than an empty summary if an extreme font/width combination cannot fit anything.
  const hidden = total - 1;
  const occupied = estimateSummaryChipWidth(chips[0], fontSize) + estimateOverflowBadgeWidth(hidden, fontSize) + gap;
  return { shownCount: 1, hiddenCount: hidden, overflowText: `+${hidden}`, estimatedWidth: occupied };
}

/**
 * Deterministic summary layout planner (X-01/X-03).
 *
 * 1. Start from the preferred density for the measured bar width and try every compact font step
 *    down to 8.5px: the first step where ALL chips fit shows every host (so four common hosts,
 *    and even four two-char CJK aliases, stay fully visible at 240..360px).
 * 2. If no step can fit all hosts (5/6/10 hosts), keep the preferred density for readability and
 *    choose the largest original-order prefix N whose estimated chip widths plus a compact `+K`
 *    badge, margin and minimum gaps fit the measured width. Hidden hosts remain fully rendered in
 *    the expanded area and fully described in the summary accessibilityLabel.
 */
export function planHostSummaryLayout(
  chips: readonly HostSummaryChipModel[],
  measuredWidth: number,
): HostSummaryLayout {
  const safeWidth = typeof measuredWidth === "number" && Number.isFinite(measuredWidth) && measuredWidth > 0
    ? measuredWidth
    : HOST_SUMMARY_DEFAULT_WIDTH;
  const preferred = preferredSummaryFontSize(safeWidth);
  if (!Array.isArray(chips) || chips.length === 0) {
    return { fontSize: preferred, dotSize: summaryDotSizeForFont(preferred), shown: [], shownCount: 0, hiddenCount: 0, overflowText: null, estimatedWidth: 0 };
  }
  for (const fontSize of HOST_SUMMARY_FONT_STEPS) {
    if (fontSize > preferred + WIDTH_EPSILON) continue;
    const all = fitAllAtFont(chips, safeWidth, fontSize);
    if (all) {
      return {
        fontSize,
        dotSize: summaryDotSizeForFont(fontSize),
        shown: chips.slice(0, all.shownCount),
        shownCount: all.shownCount,
        hiddenCount: 0,
        overflowText: null,
        estimatedWidth: all.estimatedWidth,
      };
    }
  }
  const fontSize = Math.max(HOST_SUMMARY_MIN_FONT_SIZE, preferred);
  const fallback = truncateAtFont(chips, safeWidth, fontSize);
  return {
    fontSize,
    dotSize: summaryDotSizeForFont(fontSize),
    shown: chips.slice(0, fallback.shownCount),
    shownCount: fallback.shownCount,
    hiddenCount: fallback.hiddenCount,
    overflowText: fallback.overflowText,
    estimatedWidth: fallback.estimatedWidth,
  };
}
