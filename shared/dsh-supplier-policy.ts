import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * R200 — single pure authority for DSH supplier fault policy.
 *
 * Rules:
 *  - non-quota supplier failure taken over by Antigravity → 5-minute cooldown (never extended by
 *    concurrent/late failures inside the active window; automatically available once now >= deadline);
 *  - hard quota exhaustion → permanent retirement until an explicit user restore;
 *  - retired > cooldown > available, and retired can never be downgraded back to cooldown;
 *  - task-level/non-supplier errors (context length, content filter, aborted/canceled, explicit
 *    quota negation) neither cool nor retire.
 *
 * This file is browser-safe and has zero side effects.
 */

export const DSH_SUPPLIER_COOLDOWN_MS = 5 * 60_000;
export const DSH_SUPPLIER_FAILURE_RETENTION_MS = 10 * 60_000;
export const DSH_SUPPLIER_RECENT_FAILURE_LIMIT = 20;
export const DSH_SUPPLIER_RECENT_AG_LIMIT = 20;
export const DSH_SUPPLIER_POLICY_VERSION = 1 as const;
export const DSH_SUPPLIER_POLICY_FILE = "dsh-supplier-policy.json";
export const DSH_SUPPLIER_SYNC_RPC_NAME = "cross-host-orchestrator.sync-dsh-supplier-policy";

export type DshSupplierFailureClassification = "quota_exhausted" | "non_quota" | "none";
export type DshSupplierStoredStatus = "cooldown" | "retired";
export type DshSupplierEffectiveState = "available" | DshSupplierStoredStatus;
export type DshSupplierPolicyAction = "record_fallback" | "retire" | "restore";

export const dshSupplierFailureKindSchema = z.enum(["quota_exhausted", "non_quota"]);
export type DshSupplierFailureKind = z.output<typeof dshSupplierFailureKindSchema>;

export const dshSupplierFailureClassificationSchema = z.enum(["quota_exhausted", "non_quota", "none"]);
export const dshSupplierEffectiveStateSchema = z.enum(["available", "cooldown", "retired"]);

export const dshSupplierPolicyActionSchema = z.enum(["record_fallback", "retire", "restore"]);

export const dshSupplierEventInputSchema = z
  .object({
    action: dshSupplierPolicyActionSchema,
    supplier: z.string().trim().min(1).max(200),
    errorText: z.string().max(8_000).optional(),
    reason: z.string().max(2_000).optional(),
  })
  .strict();
export type DshSupplierEventInput = z.output<typeof dshSupplierEventInputSchema>;

export const dshSupplierPolicyEntrySchema = z
  .object({
    supplier: z.string().trim().min(1).max(200),
    key: z.string().trim().min(1).max(200),
    status: z.enum(["cooldown", "retired"]),
    cooldownUntil: z.number().finite().min(0).nullable(),
    retiredAt: z.number().finite().min(0).nullable(),
    reason: z.string().max(200),
    updatedAt: z.number().finite().min(0),
  })
  .strict();
export type DshSupplierPolicyEntry = z.output<typeof dshSupplierPolicyEntrySchema>;

export const dshSupplierPolicyDocumentSchema = z
  .object({
    version: z.literal(DSH_SUPPLIER_POLICY_VERSION),
    revision: z.number().int().min(0),
    entries: z.array(dshSupplierPolicyEntrySchema).max(500),
    updatedAt: z.number().finite().min(0),
  })
  .strict();
export type DshSupplierPolicyDocument = z.output<typeof dshSupplierPolicyDocumentSchema>;

export const dshSupplierViewSchema = z
  .object({
    supplier: z.string().trim().min(1).max(200),
    key: z.string().trim().min(1).max(200),
    state: z.enum(["cooldown", "retired"]),
    reason: z.string().max(200),
    since: z.number().finite().min(0),
    cooldownUntil: z.number().finite().min(0).nullable(),
    retiredAt: z.number().finite().min(0).nullable(),
    updatedAt: z.number().finite().min(0),
    remainingMs: z.number().finite().min(0).max(DSH_SUPPLIER_COOLDOWN_MS),
    remainingSeconds: z.number().int().min(0).max(DSH_SUPPLIER_COOLDOWN_MS / 1000),
  })
  .strict();
export type DshSupplierView = z.output<typeof dshSupplierViewSchema>;

/** Bounded sanitized DSH failure event carried by host facts snapshots (only these five fields). */
export const dshSupplierFailureEventSchema = z
  .object({
    eventId: z.string().trim().min(1).max(200),
    supplier: z.string().trim().min(1).max(200),
    kind: dshSupplierFailureKindSchema,
    parentAgentId: z.string().trim().min(1).max(200).nullable(),
    failedAt: z.number().finite().min(0),
  })
  .strict();
export type DshSupplierFailureEvent = z.output<typeof dshSupplierFailureEventSchema>;

/** Bounded sanitized antigravity-child observation carried by host facts snapshots. */
export const dshRecentAgChildSchema = z
  .object({
    eventId: z.string().trim().min(1).max(200),
    parentAgentId: z.string().trim().min(1).max(200),
    createdAt: z.number().finite().min(0),
  })
  .strict();
export type DshRecentAgChild = z.output<typeof dshRecentAgChildSchema>;

export const syncDshSupplierPolicyOutputSchema = z
  .object({
    accepted: z.boolean(),
    revision: z.number().int().min(0),
  })
  .strict();
export type SyncDshSupplierPolicyOutput = z.output<typeof syncDshSupplierPolicyOutputSchema>;

/** Controller → target policy push over the existing DaemonClient.invokePluginRpc channel. */
export const syncDshSupplierPolicyRpc = defineRpc({
  name: DSH_SUPPLIER_SYNC_RPC_NAME,
  input: dshSupplierPolicyDocumentSchema,
  output: syncDshSupplierPolicyOutputSchema,
});

export interface ParsedDshSupplier {
  supplier: string;
  key: string;
  model: string | null;
}

export function normalizeDshSupplierKey(supplier: string): string {
  return String(supplier ?? "").trim().toLowerCase();
}

/**
 * Parse `dsh-managed/["<supplier>","<model>"]`, raw `["<supplier>","<model>"]` (or the actual
 * two-element array) and a pure supplier name. Display name is trimmed but keeps original casing;
 * normalized key is trim().toLowerCase(). Returns null for empty/malformed values.
 */
export function parseDshSupplier(providerOrModel: unknown): ParsedDshSupplier | null {
  if (Array.isArray(providerOrModel)) {
    const supplierRaw = providerOrModel[0];
    const modelRaw = providerOrModel[1];
    if (typeof supplierRaw !== "string" || typeof modelRaw !== "string") return null;
    const supplier = supplierRaw.trim();
    const model = modelRaw.trim();
    if (!supplier || !model) return null;
    return { supplier, key: normalizeDshSupplierKey(supplier), model };
  }
  if (typeof providerOrModel !== "string") return null;
  let raw = providerOrModel.trim();
  if (!raw) return null;
  let hadProviderPrefix = false;
  if (/^dsh-managed\//i.test(raw)) {
    hadProviderPrefix = true;
    raw = raw.replace(/^dsh-managed\//i, "").trim();
    if (!raw) return null;
  }
  // `dsh-managed/` is only valid with the JSON-array model form; anything else is malformed.
  if (hadProviderPrefix && !raw.startsWith("[")) return null;
  if (raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return null;
      return parseDshSupplier(parsed);
    } catch {
      return null;
    }
  }
  // `dsh-managed` alone or a malformed provider-form remainder is not a supplier.
  if (/^dsh-managed$/i.test(raw)) return null;
  const supplier = raw.trim();
  if (!supplier) return null;
  return { supplier, key: normalizeDshSupplierKey(supplier), model: null };
}

const DIRECT_QUOTA_TOKENS = [
  "dsh_quota_exhausted",
  "quota_exceeded",
  "quota_exhausted",
  "quota exceeded",
  "quota exhausted",
  "insufficient_quota",
  "insufficient quota",
  "insufficient_balance",
  "insufficient balance",
  "billing_hard_limit_reached",
  "billing_not_active",
  "account_quota",
  "usage_limit_exceeded",
  "arrearage",
  "allocation_quota",
  "allocationquota",
  "throttling.allocationquota",
  "throttling_allocationquota",
  "allocationquota.freetieronly",
  "freetieronly",
] as const;

const TASK_LEVEL_FAILURE_RE =
  /context_length_exceeded|context length exceeded|content_filter|content filter|datainspectionfailed|data inspection failed|\baborted\b|\bcanceled\b|\bcancelled\b/i;

const EXPLICIT_NEGATION_RE =
  /\b(?:not|isn'?t|is\s+not|wasn'?t|was\s+not|no)\s+(?:a\s+|an\s+)?(?:quota|billing|balance)(?:\s+(?:error|issue|exhaustion|exceeded|problem))?\b|(?:并非|不是|非)[^。；;，,\n]{0,8}(?:额度|配额|欠费|余额)(?:耗尽|不足|问题|错误)?|(?:额度|配额|余额|quota)[^。；;，,\n]{0,8}(?:没有|没有|未|没)(?:耗尽|用尽|用完|不足|超限|超出)/i;

const CHINESE_QUOTA_RE =
  /(?:额度|配额|用量|余额|token\s*包|资源包|套餐|免费额度)[^。；;，,\n]{0,12}?(?:用尽|耗尽|用完|不足|超限|达到上限)/i;

/**
 * Authority-aligned with dsh-orchestrator/server/errors.ts:
 *  - quota_exhausted: hard quota/billing/balance/arrears signals only (402 / hard tokens / Chinese);
 *  - non_quota: supplier-level transient failures including bare 429 burst and bare 403
 *    (e.g. AccessDenied.Unpurchased on a single model) — never retires the whole supplier;
 *  - none: task-level errors, explicit quota negation, or empty evidence.
 */
export function classifyDshSupplierFailure(
  input: { code?: string | number | null; message?: string | null } | null | undefined,
): DshSupplierFailureClassification {
  const codeText = input?.code === undefined || input?.code === null ? "" : String(input.code).trim();
  const messageText = typeof input?.message === "string" ? input.message.trim() : "";
  const combined = [codeText, messageText].filter((part) => part.length > 0).join(" ");
  if (!combined) return "none";
  const lower = combined.toLowerCase();
  if (EXPLICIT_NEGATION_RE.test(lower)) return "none";
  if (TASK_LEVEL_FAILURE_RE.test(lower)) return "none";
  if (/(?:^|[^\d])402(?:[^\d]|$)/.test(lower)) return "quota_exhausted";
  if (DIRECT_QUOTA_TOKENS.some((token) => lower.includes(token))) return "quota_exhausted";
  if (CHINESE_QUOTA_RE.test(lower)) return "quota_exhausted";
  if (/欠费/.test(lower)) return "quota_exhausted";
  return "non_quota";
}

function finiteTimestamp(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function boundedReason(value: unknown): string {
  if (typeof value !== "string") return "";
  const flattened = value.replace(/[\r\n\t]+/g, " ").trim();
  return Array.from(flattened).slice(0, 200).join("");
}

export function createEmptyDshSupplierPolicyDocument(now = 0): DshSupplierPolicyDocument {
  return { version: DSH_SUPPLIER_POLICY_VERSION, revision: 0, entries: [], updatedAt: finiteTimestamp(now) };
}

export function normalizeDshSupplierPolicyDocument(raw: unknown): DshSupplierPolicyDocument | null {
  const parsed = dshSupplierPolicyDocumentSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function findEntry(entries: readonly DshSupplierPolicyEntry[], key: string): DshSupplierPolicyEntry | undefined {
  return entries.find((entry) => entry.key === key);
}

function effectiveStateFromEntries(entries: readonly DshSupplierPolicyEntry[], key: string, now: number): DshSupplierEffectiveState {
  const entry = findEntry(entries, key);
  if (!entry) return "available";
  if (entry.status === "retired") return "retired";
  if (entry.status === "cooldown" && typeof entry.cooldownUntil === "number" && Number.isFinite(entry.cooldownUntil) && now < entry.cooldownUntil) {
    return "cooldown";
  }
  return "available";
}

export function effectiveDshSupplierState(
  document: Pick<DshSupplierPolicyDocument, "entries">,
  supplierOrKey: string,
  now: number,
): DshSupplierEffectiveState {
  const parsed = parseDshSupplier(supplierOrKey);
  const key = parsed?.key ?? normalizeDshSupplierKey(supplierOrKey);
  if (!key) return "available";
  return effectiveStateFromEntries(document.entries, key, finiteTimestamp(now));
}

export interface ApplyDshSupplierEventInput {
  action: DshSupplierPolicyAction;
  supplier: string;
  errorText?: string;
  reason?: string;
  /** Optional precomputed classification (server classifies the raw full error text before redaction). */
  classification?: DshSupplierFailureClassification;
  now: number;
}

export interface ApplyDshSupplierEventResult {
  document: DshSupplierPolicyDocument;
  changed: boolean;
  classification: DshSupplierFailureClassification;
  supplier: string;
  key: string;
  state: DshSupplierEffectiveState;
}

/**
 * Pure deterministic transition. The returned document is always a fresh clone; unchanged inputs
 * return the same revision/content. `retired > cooldown > available` is preserved in every path.
 */
export function applyDshSupplierPolicyEvent(
  document: DshSupplierPolicyDocument,
  event: ApplyDshSupplierEventInput,
): ApplyDshSupplierEventResult {
  const at = finiteTimestamp(event.now);
  const parsed = parseDshSupplier(event.supplier);
  const clone: DshSupplierPolicyDocument = {
    version: DSH_SUPPLIER_POLICY_VERSION,
    revision: document.revision,
    entries: document.entries.map((entry) => ({ ...entry })),
    updatedAt: document.updatedAt,
  };
  if (!parsed) {
    return { document: clone, changed: false, classification: "none", supplier: "", key: "", state: "available" };
  }
  const { supplier, key } = parsed;
  const errorText = typeof event.errorText === "string" ? event.errorText.trim() : "";
  let classification: DshSupplierFailureClassification = event.classification ?? "none";
  if (!event.classification) {
    if (event.action === "retire") classification = "quota_exhausted";
    else if (event.action === "record_fallback") classification = errorText ? classifyDshSupplierFailure({ message: errorText }) : "non_quota";
  }

  const current = effectiveStateFromEntries(clone.entries, key, at);
  const entryIndex = clone.entries.findIndex((entry) => entry.key === key);
  const existing = entryIndex >= 0 ? clone.entries[entryIndex] : undefined;
  const displayName = existing?.supplier ?? supplier;

  const finish = (changed: boolean, state: DshSupplierEffectiveState): ApplyDshSupplierEventResult => {
    if (changed) {
      clone.entries.sort((left, right) => left.key.localeCompare(right.key));
      clone.updatedAt = at;
    }
    return { document: clone, changed, classification, supplier: displayName, key, state };
  };

  if (event.action === "restore") {
    if (!existing) return finish(false, "available");
    clone.entries.splice(entryIndex, 1);
    if (current === "retired" || current === "cooldown") {
      clone.revision += 1;
    }
    return finish(true, "available");
  }

  if (event.action === "record_fallback" && classification === "none") {
    return finish(false, current);
  }

  const quotaRetirement = event.action === "retire" || classification === "quota_exhausted";
  if (quotaRetirement) {
    if (current === "retired") return finish(false, "retired");
    const reason = boundedReason(event.reason) || boundedReason(errorText) || "额度耗尽";
    const nextEntry: DshSupplierPolicyEntry = {
      supplier: displayName,
      key,
      status: "retired",
      cooldownUntil: null,
      retiredAt: at,
      reason,
      updatedAt: at,
    };
    if (entryIndex >= 0) clone.entries[entryIndex] = nextEntry;
    else clone.entries.push(nextEntry);
    clone.revision += 1;
    return finish(true, "retired");
  }

  // Non-quota fallback: retired is terminal; active cooldown is never extended.
  if (current === "retired") return finish(false, "retired");
  if (current === "cooldown") return finish(false, "cooldown");
  const reason = boundedReason(event.reason) || boundedReason(errorText) || "非额度故障，由 Antigravity 接替后进入 5 分钟冷却";
  const nextEntry: DshSupplierPolicyEntry = {
    supplier: displayName,
    key,
    status: "cooldown",
    cooldownUntil: at + DSH_SUPPLIER_COOLDOWN_MS,
    retiredAt: null,
    reason,
    updatedAt: at,
  };
  if (entryIndex >= 0) clone.entries[entryIndex] = nextEntry;
  else clone.entries.push(nextEntry);
  clone.revision += 1;
  return finish(true, "cooldown");
}

/** Materialize only currently effective cooldown/retired views; expired cooldowns are available. */
export function listDshSupplierViews(document: Pick<DshSupplierPolicyDocument, "entries">, now: number): DshSupplierView[] {
  const at = finiteTimestamp(now);
  const views: DshSupplierView[] = [];
  for (const entry of document.entries) {
    if (entry.status === "retired") {
      const retiredAt = typeof entry.retiredAt === "number" && Number.isFinite(entry.retiredAt) ? entry.retiredAt : entry.updatedAt;
      views.push({
        supplier: entry.supplier,
        key: entry.key,
        state: "retired",
        reason: entry.reason,
        since: retiredAt,
        cooldownUntil: null,
        retiredAt,
        updatedAt: entry.updatedAt,
        remainingMs: 0,
        remainingSeconds: 0,
      });
      continue;
    }
    if (entry.status === "cooldown" && typeof entry.cooldownUntil === "number" && Number.isFinite(entry.cooldownUntil) && at < entry.cooldownUntil) {
      const remainingMs = Math.max(0, Math.min(DSH_SUPPLIER_COOLDOWN_MS, entry.cooldownUntil - at));
      views.push({
        supplier: entry.supplier,
        key: entry.key,
        state: "cooldown",
        reason: entry.reason,
        since: entry.updatedAt,
        cooldownUntil: entry.cooldownUntil,
        retiredAt: null,
        updatedAt: entry.updatedAt,
        remainingMs,
        remainingSeconds: Math.min(DSH_SUPPLIER_COOLDOWN_MS / 1000, Math.max(1, Math.ceil(remainingMs / 1000))),
      });
    }
  }
  const priority: Record<DshSupplierStoredStatus, number> = { retired: 0, cooldown: 1 };
  views.sort((left, right) => priority[left.state] - priority[right.state] || left.key.localeCompare(right.key));
  return views;
}

export function formatDshSupplierRemaining(remainingMs: number): string {
  const safe = Number.isFinite(remainingMs) ? Math.max(0, remainingMs) : 0;
  const totalSeconds = Math.ceil(safe / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes} 分 ${seconds} 秒`;
}

function formatDshSupplierTimestamp(timestamp: number | null | undefined): string {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp < 0) return "未知";
  try {
    return new Date(timestamp).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  } catch {
    return "未知";
  }
}

/** Human-readable rejection message used by agent.create.before; null means available. */
export function dshSupplierBlockMessage(view: DshSupplierView, now: number = Date.now()): string | null {
  if (view.state === "retired") {
    return `DSH 供应商「${view.supplier}」因额度耗尽已退役，所有派发会话均被拒绝；请在跨主机调度设置或详情页点击「恢复可用」手动恢复。`;
  }
  if (view.state === "cooldown") {
    const deadline = typeof view.cooldownUntil === "number" && Number.isFinite(view.cooldownUntil) ? view.cooldownUntil : now + view.remainingMs;
    const remainingMs = deadline - now;
    if (!(remainingMs > 0)) return null;
    return `DSH 供应商「${view.supplier}」处于非额度故障冷却中，剩余 ${formatDshSupplierRemaining(remainingMs)}；到期后自动恢复可派发。`;
  }
  return null;
}

/** Top-of-tool human summary. Always lists current cooldown (with remaining seconds) and retired. */
export function formatDshSupplierPolicyLine(views: readonly DshSupplierView[]): string {
  if (views.length === 0) return "[DSH 供应商策略] 当前无冷却或退役供应商（全部可用）";
  const parts = views.map((view) => {
    if (view.state === "retired") {
      return `已退役：${view.supplier}（原因：${view.reason || "额度耗尽"}，退役时间：${formatDshSupplierTimestamp(view.retiredAt ?? view.since)}）`;
    }
    return `冷却中：${view.supplier}（剩余 ${formatDshSupplierRemaining(view.remainingMs)}（${view.remainingSeconds} 秒），原因：${view.reason || "非额度故障"}）`;
  });
  return `[DSH 供应商策略] ${parts.join("；")}`;
}
