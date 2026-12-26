import type { HostResourcesSnapshot } from "../shared/host-resources.ts";

/**
 * R148 — pure formatting helpers for the integrated Style A resource bar.
 *
 * Kept free of React / React Native imports so plain Node unit tests can exercise the host short
 * names, honest sampling placeholders (`—`, never a fabricated `0%`), three-tier severity
 * thresholds and exact wide-row used/total values directly.
 */
export const HOST_RESOURCE_WARNING_THRESHOLD = 65;
export const HOST_RESOURCE_DANGER_THRESHOLD = 85;

export type HostMetricSeverity = "unavailable" | "normal" | "warning" | "danger";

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

export function metricSeverity(percent: number | null | undefined): HostMetricSeverity {
  const clamped = clampPercentValue(percent);
  if (clamped === null) return "unavailable";
  if (clamped >= HOST_RESOURCE_DANGER_THRESHOLD) return "danger";
  if (clamped >= HOST_RESOURCE_WARNING_THRESHOLD) return "warning";
  return "normal";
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
  const used = typeof snapshot.cpuUsedCores === "number" && Number.isFinite(snapshot.cpuUsedCores)
    ? Math.max(0, snapshot.cpuUsedCores)
    : 0;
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
  // Distinctive trailing tokens first: `公司-运维` -> 运, `host-32` -> 3/32.
  for (const segment of [...segments].reverse()) {
    const chars = [...segment];
    push(chars[0] ?? "");
    if (chars.length > 1) push(chars.slice(0, 2).join(""));
  }
  for (const segment of segments) {
    const chars = [...segment];
    if (chars.length > 1) push(chars.slice(0, 2).join(""));
  }
  const compact = segments.join("");
  for (let length = 2; length <= Math.min(4, compact.length); length += 1) push([...compact].slice(0, length).join(""));
  push([...trimmed].slice(0, 6).join(""));
  return candidates;
}

/**
 * R148 Style A ultra-short names for the four-host one-line bar.
 *
 * Fleet aliases: 公司-笔记本 -> 本, 公司-pc -> 公, 家里-pc -> 家, 公司-pc-cage -> 笼. Arbitrary
 * hostnames fall back to their first CJK/alphanumeric character (upper-cased for Latin); colliding
 * prefixes escalate to a distinctive short token and duplicates append a numeric suffix so every
 * chip stays unambiguous and compact.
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
