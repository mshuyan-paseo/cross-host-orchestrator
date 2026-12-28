import type { DshPolicySupplierView, DshSupplierHealthProbeClassification } from "../shared/dsh-policy.ts";

/**
 * R200 rework #1 S1 — presentation copy for the DSH policy UI.
 * Visible text is always plain Chinese; raw upstream codes/classifications and transport error
 * details are carried only in tooltips (title) for troubleshooting.
 */

export interface DshReasonCopy {
  /** Plain Chinese sentence shown in the row. */
  text: string;
  /** Raw upstream reason/classification for the hover tooltip only. */
  title: string | undefined;
}

function normalized(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

export function dshFriendlyClassification(classification: DshSupplierHealthProbeClassification | string | null | undefined): string {
  switch (normalized(classification)) {
    case "available": return "检测正常";
    case "quota_exhausted": return "额度用完";
    case "non_quota": return "供应商暂时不可用";
    case "config_error": return "凭据或配置有误";
    case "probe_protocol_error": return "检测服务响应异常";
    default: return "检测完成";
  }
}

export function dshFriendlyReason(
  state: DshPolicySupplierView["state"],
  reason: string | null | undefined,
  classification: DshSupplierHealthProbeClassification | string | null | undefined = null,
): DshReasonCopy {
  const rawReason = typeof reason === "string" ? reason.trim() : "";
  const haystack = normalized(rawReason);
  const probe = normalized(classification);
  const quota = probe === "quota_exhausted" || /quota|insufficient|余额|额度|402|billing/.test(haystack);
  let text: string;
  if (state === "retired") {
    text = quota ? "额度用完" : "已暂停向该供应商派发新会话";
  } else if (quota) {
    text = "额度用完";
  } else if (/rate.?limit|too many|429|请求过于频繁/.test(haystack)) {
    text = "请求过于频繁";
  } else if (probe === "config_error" || /invalid.?(api.)?key|unauthor|forbidden|config_error|凭据|密钥|鉴权|configuration/.test(haystack)) {
    text = "供应商凭据或配置有误";
  } else if (/timeout|timed.?out|etimedout|超时/.test(haystack)) {
    text = "供应商响应超时";
  } else if (probe === "probe_protocol_error") {
    text = "检测服务响应异常";
  } else {
    text = "供应商暂时不可用";
  }
  const rawParts: string[] = [];
  if (rawReason) rawParts.push(`原始原因：${rawReason.slice(0, 300)}`);
  if (probe) rawParts.push(`原始检测结果：${probe.slice(0, 80)}`);
  return { text, title: rawParts.length > 0 ? rawParts.join(" · ") : undefined };
}

export function dshRawReasonTitle(reason: string | null | undefined, classification: DshSupplierHealthProbeClassification | string | null | undefined): string | undefined {
  const parts: string[] = [];
  if (typeof reason === "string" && reason.trim()) parts.push(`原始原因：${reason.trim().slice(0, 300)}`);
  if (typeof classification === "string" && classification.trim()) parts.push(`原始检测结果：${classification.trim().slice(0, 80)}`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Tooltip-only technical detail for a failed view/action; never rendered as visible message copy. */
export function dshTechnicalErrorDetail(cause: unknown, fallback = "unknown error"): string {
  const detail = cause instanceof Error
    ? `${cause.name}: ${cause.message || fallback}`
    : typeof cause === "string" && cause.trim()
      ? cause.trim()
      : fallback;
  return detail.replace(/\s+/g, " ").trim().slice(0, 240) || fallback;
}
