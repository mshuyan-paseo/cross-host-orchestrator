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
export const DSH_SUPPLIER_FACTS_RPC_NAME = "cross-host-orchestrator.get-dsh-supplier-facts";
export const DSH_SUPPLIER_POLICY_VIEW_RPC_NAME = "cross-host-orchestrator.get-dsh-supplier-policy-view";
export const DSH_SUPPLIER_RESTORE_RPC_NAME = "cross-host-orchestrator.restore-dsh-supplier";
export const DSH_SUPPLIER_METADATA_KEY = "cross-host-orchestrator.dshSupplier";
export const DSH_SUPPLIER_SYNC_INTERVAL_MS = 10_000;
export const DSH_SUPPLIER_SEEN_CACHE_LIMIT = 512;
/** S2-01: restore timestamps are recent-only bounded metadata (normalized supplier key -> epoch ms). */
export const DSH_SUPPLIER_RESTORED_AT_RETENTION_MS = 24 * 60 * 60_000;
export const DSH_SUPPLIER_RESTORED_AT_LIMIT = 128;
/** S2-02: bounded tiny local optimistic overlay persisted only on worker hosts. */
export const DSH_SUPPLIER_LOCAL_OPTIMISTIC_LIMIT = 64;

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
    restoredAtBySupplier: z.record(z.string().trim().min(1).max(200), z.number().finite().min(0)).optional(),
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

/**
 * S2-02 local persisted envelope: the authoritative baseline document stays intact in its own fields
 * while a worker may also store its unsynced optimistic overlay and bounded pending observation queues.
 * Legacy R2 files without the three optional local fields remain 100% valid.
 */
export const dshSupplierPolicyPersistedFileSchema = dshSupplierPolicyDocumentSchema
  .extend({
    optimisticEntries: z.array(dshSupplierPolicyEntrySchema).max(DSH_SUPPLIER_LOCAL_OPTIMISTIC_LIMIT).optional(),
    recentFailures: z.array(dshSupplierFailureEventSchema).max(DSH_SUPPLIER_RECENT_FAILURE_LIMIT).optional(),
    recentAgChildren: z.array(dshRecentAgChildSchema).max(DSH_SUPPLIER_RECENT_AG_LIMIT).optional(),
  })
  .strict();
export type DshSupplierPolicyPersistedFile = z.output<typeof dshSupplierPolicyPersistedFileSchema>;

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

/** Dedicated read-only target facts RPC; never touches the strict v0.12.6 host-resources shape. */
export const dshSupplierFactsSchema = z
  .object({
    dshPolicyRevision: z.number().int().min(0),
    dshRecentFailures: z.array(dshSupplierFailureEventSchema).max(DSH_SUPPLIER_RECENT_FAILURE_LIMIT),
    dshRecentAgChildren: z.array(dshRecentAgChildSchema).max(DSH_SUPPLIER_RECENT_AG_LIMIT),
  })
  .strict();
export type DshSupplierFacts = z.output<typeof dshSupplierFactsSchema>;

export const getDshSupplierFactsRpc = defineRpc({
  name: DSH_SUPPLIER_FACTS_RPC_NAME,
  input: z.object({}).strict(),
  output: dshSupplierFactsSchema,
});

/** Dedicated controller policy view; old get-orchestrator-view stays strictly v0.12.6-shaped. */
export const dshSupplierPolicyViewSchema = z
  .object({
    dshSuppliers: z.array(dshSupplierViewSchema),
  })
  .strict();
export type DshSupplierPolicyView = z.output<typeof dshSupplierPolicyViewSchema>;

export const getDshSupplierPolicyViewRpc = defineRpc({
  name: DSH_SUPPLIER_POLICY_VIEW_RPC_NAME,
  input: z.object({}).strict(),
  output: dshSupplierPolicyViewSchema,
});

export const restoreDshSupplierInputSchema = z
  .object({
    supplier: z.string().trim().min(1).max(200),
  })
  .strict();
export type RestoreDshSupplierInput = z.output<typeof restoreDshSupplierInputSchema>;

export const restoreDshSupplierRpc = defineRpc({
  name: DSH_SUPPLIER_RESTORE_RPC_NAME,
  input: restoreDshSupplierInputSchema,
  output: dshSupplierPolicyViewSchema,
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

/* --------------------------------------------------------------------------------------------- */
/* Authoritative failure classification — ported from dsh-orchestrator 0.9.17 server/errors.ts    */
/* and mapped onto the R200 three-state vocabulary.                                               */
/* --------------------------------------------------------------------------------------------- */

type AuthorityFailureKind = "none" | "rate_limit_burst" | "quota_exhausted" | "supplier_unavailable";

const DSH_QUOTA_EXHAUSTED_CODE = "dsh_quota_exhausted";
const DSH_RATE_LIMIT_BURST_CODE = "dsh_rate_limit_burst";
const DSH_SUPPLIER_UNAVAILABLE_CODE = "dsh_supplier_unavailable";
const DSH_NON_QUOTA_ERROR_CODE = "dsh_non_quota_error";

const NON_QUOTA_CODES = new Set([
  DSH_NON_QUOTA_ERROR_CODE, "invalid_upstream_config", "context_length_exceeded", "content_filter", "datainspectionfailed",
  "aborted", "canceled",
]);
const HARD_QUOTA_CODES = new Set([
  DSH_QUOTA_EXHAUSTED_CODE, "402", "quota_exceeded", "quota_exhausted", "insufficient_quota",
  "insufficient_balance", "billing_hard_limit_reached", "billing_not_active", "account_quota",
  "usage_limit_exceeded", "arrearage", "allocation_quota", "allocationquota", "allocationquota.freetieronly",
  "throttling_allocationquota", "throttling.allocationquota", "freetieronly",
]);
const SUPPLIER_UNAVAILABLE_CODES = new Set([
  DSH_SUPPLIER_UNAVAILABLE_CODE, "upstream_proxy_error", "502", "503", "504", "529",
  "overloaded", "overloaded_error", "service_unavailable",
  "econnrefused", "econnreset", "etimedout", "enotfound", "epipe",
  "invalid_api_key", "incorrect_api_key", "unauthorized", "authentication_error", "permission_denied", "model_not_found",
  // R200: bare single-model 403 is a supplier-level refusal, never permanent retirement by itself.
  "403",
]);
const BURST_LIMIT_CODES = new Set([DSH_RATE_LIMIT_BURST_CODE, "throttling", "throttling_ratequota", "throttling.ratequota", "rate_limit"]);
const RESOURCE_EXHAUSTED_CODE = "resource_exhausted";
const EXPLICIT_429_CODES = new Set(["429", "rate_limit_exceeded"]);
const FALLBACK_429_CODES = new Set(["429", "rate_limit_exceeded", "limit_exceeded"]);
const DEFINITIVE_NON_SOURCE_STATUSES = new Set([400, 405, 408, 409, 413, 422]);

const EXPLICIT_NON_QUOTA_NEGATIONS: readonly RegExp[] = [
  /\b(?:not\s+(?:an?\s+)?quota\s+(?:error|issue|limit|problem)|quota\s+(?:is\s+)?not\s+(?:exhausted|exceeded|depleted|reached|the\s+(?:cause|issue|problem)))\b/i,
  /(?:并非|不是|非)[^。；;，,\n]{0,8}(?:额度|配额|欠费|余额)(?:耗尽|不足|问题|错误)?/iu,
  /(?:额度|配额|余额|quota)[^。；;，,\n]{0,8}(?:没有|未|没)(?:耗尽|用尽|用完|不足|超限|超出)/iu,
];
const RETRY_LIMIT_WRAPPER_PATTERN = /\b(?:retries|retry|max[_ -]?retries)\s+limit(?:[_ -]?(?:exceeded|reached))?\b/i;
const NON_SOURCE_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:context[_ ]length(?:_exceeded)?|maximum context length|prompt is too long|token limit of the model)\b/i,
  /\b(?:recursion|turns?|steps?|iterations?|depth|output|max[_ -]?(?:turns?|steps?|iterations?|recursion|depth|tokens?))\s+limit(?:[_ -]?(?:exceeded|reached))?\b/i,
  /\b(?:DataInspectionFailed|content[_ ]filter)\b/i,
];
const SUPPLIER_UNAVAILABLE_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:overloaded(?:_error)?|service[\s_-]+(?:is\s+)?(?:temporarily\s+|currently\s+)?unavailable|temporarily[\s_-]+unavailable|bad[\s_-]+gateway|gateway[\s_-]+timeout|(?:server|provider|model|service)\s+(?:is\s+)?(?:temporarily\s+)?at capacity)\b/i,
  /\b(?:upstream_proxy_error|econnrefused|etimedout|enotfound|econnreset|epipe|socket hang up|network error|tls handshake|outbound proxy connect)\b/i,
  /\b(?:unauthorized|authentication[_ ]error|permission[_ ]denied|model[_ ]not[_ ]found|model\s+(?:does\s+not\s+exist|not\s+found)|no\s+such\s+model)\b/i,
  /\b(?:invalid|incorrect|bad)[\s_-]+api[\s_-]+key\b/i,
  /\bauthentication\s+(?:failed|failure)\b/i,
  /模型(?:不存在|未找到)|无权限|认证失败|密钥无效|服务不可用/iu,
  // R200: bare timeout / network / 403 / single-model unpurchased refusal is non-quota supplier failure.
  /\b(?:timed?\s*out|timeout)\b/i,
  /\b(?:403|forbidden|accessdenied|unpurchased)\b/i,
  /\b(?:429|502|503|504|529)\b/i,
  /(?:连接中断|服务超时|请求超时|连接超时|网络错误|网络异常|响应超时)/iu,
];
const HARD_QUOTA_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:AllocationQuota|FreeTierOnly|Arrearage|Throttling\.AllocationQuota)\b/i,
  /\b(?:quota[_ -]?exhausted|quota[_ -]?exceeded|insufficient[_ -]?quota|billing[_ -]?hard[_ -]?limit(?:[_ -]?reached)?|usage[_ -]?limit[_ -]?exceeded)\b/i,
  /\b(?:(?:insufficient|zero|empty|depleted|exhausted|no)\s+credit balance|credit balance\s+(?:(?:has|have|is|are|was|been|already)\s+){0,4}(?:too\s+low|zero|empty|exhausted|depleted|insufficient|used up|not\s+enough|run(?:ning)?\s+out))\b/i,
  /\b(?:balance is insufficient|insufficient balance|out of credits|no remaining quota|quota depleted|(?:monthly|daily|weekly)\s+(?:usage\s+)?limit\s+(?:has\s+been\s+)?(?:reached|exceeded|exhausted|hit))\b/i,
  /\b(?:quota|usage limit|usage quota|credit balance|token[\s-]?plan(?:\s+limit)?|free[\s-]?tier(?:\s+limit)?)\s+(?:(?:has|have|is|are|was|been|already)\s+){0,4}(?:exceeded|exhausted|depleted|used up|reached|insufficient|not\s+enough|not\s+sufficient)\b/i,
  /\b(?:exceeded|exhausted|reached|hit|used up)\s+(?:(?:on|for|of|your|the|this|current|account|available|allowed|daily|weekly|monthly|api|token)\s+){0,6}(?:quota|usage limit|usage quota|credit balance|allocation|token[\s-]?plan|free[\s-]?tier)\b/i,
  /\b(?:status(?:\s+code)?\s*[:=]?\s*402|http\s*402|402\s+payment required)\b/i,
  /(?:额度|配额|用量|token\s*包|资源包|套餐|免费额度)(?:已经|已|被|全部)?(?:用尽|耗尽|用完|不足|超限|达到上限)|(?:余额不足|账号欠费|账户欠费|欠费停机)/iu,
  // R200: hard-quota canonical code names are also unambiguous when they appear in flattened prose.
  /\b(?:dsh_quota_exhausted|quota_exceeded|quota_exhausted|insufficient_quota|insufficient_balance|billing_hard_limit_reached|billing_not_active|account_quota|usage_limit_exceeded|allocation_quota|allocationquota|throttling_allocationquota|throttling\.allocationquota|freetieronly)\b/i,
];
const BURST_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:Throttling\.RateQuota|rate[_ ]quota|(?:(?:requests?|tokens?)\s+)?per[\s-]*(?:minute|second)\s*(?:rate\s*)?(?:limit|quota|cap|exceeded|reached|exhausted|throttl(?:e|ed|ing)?)|(?:exceeded|reached|hit|over)\s+(?:the\s+)?(?:requests?|tokens?)\s+per[\s-]*(?:minute|second)|(?:rpm|tpm|qps)\s*(?:limit|quota|exceeded|throttl(?:e|ed|ing)?)|concurren(?:t|cy)\s+(?:limit|quota))\b/i,
  /每(?:分钟|秒)(?:请求|调用|并发|token)?(?:频率|速率|额度|配额)?(?:超限|上限|限流)|并发(?:数)?(?:超限|达到上限|限流)/iu,
];
const FALLBACK_429_TEXT_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s(])429\s*:(?!\d)/i,
  /\b(?:status(?:\s+code)?\s*[:=]?\s*429|http(?:\/\d(?:\.\d)?)?\s+429|http\s*429|429\s+too many requests)\b/i,
  /"(?:status|statusCode|status_code|code)"\s*:\s*(?:"429"|429(?![0-9]))/i,
  /\b(?:api\s+)?error\s*\(?429\)?(?=[:\s]|$)/i,
  /\b(?:(?:rate|api|requests?|tokens?|concurrency|usage|quota)[_ -]?limit[_ -]?exceeded|(?:rate|api|requests?)[_ -]?limit[_ -]?reached|too many requests)\b/i,
  /(?:请求过于频繁|请求频率过高|访问过于频繁|调用过于频繁|调用频率过高|触发限流|已被限流|接口限流|频率超限|速率超限|限流保护)/iu,
];
const SHORT_BURST_RETRY_HINT_PATTERN = /\b(?:try|retry)\s+(?:again\s+)?in\s+\d+\s*(?:s|sec|second)s?\b/i;
const QUOTA_VOCAB_PATTERN = /quota|allocation|billing|credit|balance|usage[_ -]?limit|arrearage|额度|配额|余额|欠费/iu;
const MAX_RETRY_AFTER_PARSED_MS = 86_400_000;
const LEADING_HTTP_FAILURE_TAG_PATTERN = /^\s*\[HTTP\s+(\d{3})([^\]]*)\](?:\s*([\s\S]*))?$/i;
const TAG_RETRY_AFTER_TOKEN_PATTERN = /^retryAfter=(\d+(?:\.\d+)?)s$/i;

function normalizeErrorCode(code: unknown): string {
  return typeof code === "string" ? code.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
}

function hardQuotaText(text: string): boolean {
  return Boolean(text) && HARD_QUOTA_TEXT_PATTERNS.some((pattern) => pattern.test(text));
}

function isExplicitShortBurstText(text: string): boolean {
  if (!text || hardQuotaText(text)) return false;
  if (BURST_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return true;
  return /\bresource[_ -]?exhausted\b/i.test(text) && SHORT_BURST_RETRY_HINT_PATTERN.test(text);
}

function isExplicitNonQuotaText(text: string): boolean {
  const clipped = text.slice(0, 32_768);
  const tag = parsePersistedHttpFailureTag(clipped);
  if (tag) return classifyStructuredAuthorityFailure(tag) === "none";
  return EXPLICIT_NON_QUOTA_NEGATIONS.some((pattern) => pattern.test(clipped))
    || NON_SOURCE_TEXT_PATTERNS.some((pattern) => pattern.test(clipped))
    || RETRY_LIMIT_WRAPPER_PATTERN.test(clipped);
}

interface ParsedHttpFailureTag {
  httpStatus: number;
  rawCode: string | null;
  rawMessage: string;
}

function parsePersistedHttpFailureTag(text: string | null | undefined): ParsedHttpFailureTag | null {
  if (typeof text !== "string" || !text) return null;
  const match = LEADING_HTTP_FAILURE_TAG_PATTERN.exec(text.slice(0, 32_768));
  const httpStatus = Number(match?.[1]);
  if (!match || !Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) return null;
  let rawCode: string | null = null;
  for (const token of (match[2] ?? "").trim().split(/\s+/).filter(Boolean)) {
    if (/^stream$/i.test(token) || TAG_RETRY_AFTER_TOKEN_PATTERN.test(token)) continue;
    if (rawCode === null) rawCode = token;
  }
  return { httpStatus, rawCode, rawMessage: (match[3] ?? "").trim() };
}

function classifyStructuredAuthorityFailure(input: {
  httpStatus: number;
  rawCode?: string | null;
  rawType?: string | null;
  rawMessage?: string | null;
}): AuthorityFailureKind {
  const message = (input.rawMessage ?? "").slice(0, 32_768);
  const codes = [normalizeErrorCode(input.rawCode), normalizeErrorCode(input.rawType)].filter(Boolean);
  if (codes.some((code) => NON_QUOTA_CODES.has(code))) return "none";
  if (message && EXPLICIT_NON_QUOTA_NEGATIONS.some((pattern) => pattern.test(message))) return "none";
  if (codes.some((code) => HARD_QUOTA_CODES.has(code))) return "quota_exhausted";
  if (input.httpStatus === 402) return "quota_exhausted";
  if (codes.includes("upstream_proxy_error")) return "supplier_unavailable";
  const hasHardGuard = hardQuotaText(message);
  if (message && !hasHardGuard && NON_SOURCE_TEXT_PATTERNS.some((pattern) => pattern.test(message))) return "none";
  const hasResource = codes.includes(RESOURCE_EXHAUSTED_CODE);
  const hasBurst = codes.some((code) => BURST_LIMIT_CODES.has(code));
  const has429 = codes.some((code) => EXPLICIT_429_CODES.has(code) || FALLBACK_429_CODES.has(code));
  if (input.httpStatus === 403) return hasHardGuard ? "quota_exhausted" : "supplier_unavailable";
  if (input.httpStatus === 429 || hasResource || hasBurst || has429) {
    if (hasHardGuard) return "quota_exhausted";
    return "rate_limit_burst";
  }
  // Authority ambiguity guard: a 5xx whose prose only talks about quota is noise, never permanent retirement.
  if (input.httpStatus >= 500) return QUOTA_VOCAB_PATTERN.test(message) ? "none" : "supplier_unavailable";
  if (input.httpStatus === 401) return "supplier_unavailable";
  if (input.httpStatus === 404) return /model|模型/i.test(message) || codes.some((code) => code.includes("model")) ? "supplier_unavailable" : "none";
  if (codes.some((code) => SUPPLIER_UNAVAILABLE_CODES.has(code))) return "supplier_unavailable";
  if (DEFINITIVE_NON_SOURCE_STATUSES.has(input.httpStatus)) return "none";
  return classifySupplierFailureAuthority({ code: input.rawCode || input.rawType || undefined, message });
}

function classifySupplierFailureAuthority(error: { message?: string | null; code?: string | null }): AuthorityFailureKind {
  const code = normalizeErrorCode(error.code);
  const text = (error.message ?? "").slice(0, 32_768);
  // R200 canonical code priority: explicit code sets outrank every message word.
  if (code && NON_QUOTA_CODES.has(code)) return "none";
  if (code && HARD_QUOTA_CODES.has(code)) return "quota_exhausted";
  if (code === DSH_RATE_LIMIT_BURST_CODE) return "rate_limit_burst";
  if (code === DSH_SUPPLIER_UNAVAILABLE_CODE) return "supplier_unavailable";
  if (text && EXPLICIT_NON_QUOTA_NEGATIONS.some((pattern) => pattern.test(text))) return "none";
  const tag = text ? parsePersistedHttpFailureTag(text) : null;
  if (tag) return classifyStructuredAuthorityFailure(tag);
  if (code === RESOURCE_EXHAUSTED_CODE) {
    if (text && NON_SOURCE_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return "none";
    return hardQuotaText(text) && !isExplicitShortBurstText(text) ? "quota_exhausted" : "rate_limit_burst";
  }
  if (code && BURST_LIMIT_CODES.has(code)) return "rate_limit_burst";
  if (text && NON_SOURCE_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return "none";
  if (isExplicitShortBurstText(text)) return "rate_limit_burst";
  if (hardQuotaText(text)) return "quota_exhausted";
  if (text && BURST_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return "rate_limit_burst";
  if (text && SUPPLIER_UNAVAILABLE_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return "supplier_unavailable";
  if (code && SUPPLIER_UNAVAILABLE_CODES.has(code)) return "supplier_unavailable";
  if (code && EXPLICIT_429_CODES.has(code)) return "rate_limit_burst";
  if (text && RETRY_LIMIT_WRAPPER_PATTERN.test(text) && !FALLBACK_429_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return "none";
  if (code && FALLBACK_429_CODES.has(code)) return "rate_limit_burst";
  if (text && FALLBACK_429_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return "rate_limit_burst";
  return "none";
}

function mapAuthorityKind(kind: AuthorityFailureKind): DshSupplierFailureClassification {
  if (kind === "quota_exhausted") return "quota_exhausted";
  if (kind === "none") return "none";
  return "non_quota";
}

/**
 * R200 public classifier: canonical code priority + the complete dsh-orchestrator 0.9.17
 * classification rules, mapped to quota_exhausted | non_quota | none.
 */
export function classifyDshSupplierFailure(
  input: { code?: string | number | null; message?: string | null } | null | undefined,
): DshSupplierFailureClassification {
  if (!input) return "none";
  const codeRaw = typeof input.code === "number" && Number.isFinite(input.code)
    ? String(input.code)
    : typeof input.code === "string" ? input.code : "";
  const message = typeof input.message === "string" ? input.message : "";
  return mapAuthorityKind(classifySupplierFailureAuthority({ code: codeRaw, message }));
}

/**
 * True when canonical code/message evidence is explicitly task-level or a hard-negated/non-source
 * error that timeline evidence must never override (including 5xx tag quota prose ambiguity).
 */
export function isExplicitDshNonQuotaFailure(
  input: { code?: string | number | null; message?: string | null } | null | undefined,
): boolean {
  if (!input) return false;
  const codeRaw = typeof input.code === "number" && Number.isFinite(input.code)
    ? String(input.code)
    : typeof input.code === "string" ? input.code : "";
  if (normalizeErrorCode(codeRaw) && NON_QUOTA_CODES.has(normalizeErrorCode(codeRaw))) return true;
  const message = typeof input.message === "string" ? input.message : "";
  if (!message.trim()) return false;
  return isExplicitNonQuotaText(message);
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

/** S2-01: keep only recent, normalized-key numeric restore timestamps within the capacity cap. */
export function pruneDshSupplierRestoredAtBySupplier(
  raw: unknown,
  now: number,
): Record<string, number> {
  const at = finiteTimestamp(now);
  const cutoff = at - DSH_SUPPLIER_RESTORED_AT_RETENTION_MS;
  const best = new Map<string, number>();
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [rawKey, rawValue] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof rawValue !== "number" || !Number.isFinite(rawValue) || rawValue < 0) continue;
      const key = normalizeDshSupplierKey(rawKey);
      if (!key || key.length > 200 || rawValue < cutoff) continue;
      const previous = best.get(key);
      if (previous === undefined || rawValue > previous) best.set(key, rawValue);
    }
  }
  const sorted = [...best.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, DSH_SUPPLIER_RESTORED_AT_LIMIT);
  const out: Record<string, number> = {};
  for (const [key, value] of sorted) out[key] = value;
  return out;
}

export interface ApplyDshSupplierEventInput {
  action: DshSupplierPolicyAction;
  supplier: string;
  errorText?: string;
  reason?: string;
  /** Optional precomputed classification (server classifies the raw full error text before redaction). */
  classification?: DshSupplierFailureClassification;
  now: number;
  /** B2-01 real event/takeover timestamp used to anchor a cooldown deadline (never later than now). */
  eventAt?: number;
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
  const restoredAtBySupplier = pruneDshSupplierRestoredAtBySupplier(document.restoredAtBySupplier, at);
  const clone: DshSupplierPolicyDocument = {
    version: DSH_SUPPLIER_POLICY_VERSION,
    revision: document.revision,
    entries: document.entries.map((entry) => ({ ...entry })),
    updatedAt: document.updatedAt,
    ...(Object.keys(restoredAtBySupplier).length > 0 ? { restoredAtBySupplier } : {}),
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
      clone.restoredAtBySupplier = pruneDshSupplierRestoredAtBySupplier({
        ...(clone.restoredAtBySupplier ?? {}),
        [key]: at,
      }, at);
      return finish(true, "available");
    }
    // S-03: a naturally expired cooldown residue is pruned silently without revision/write/broadcast.
    return finish(false, "available");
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
  const eventAt = Math.min(finiteTimestamp(event.eventAt, at), at);
  const cooldownUntil = eventAt + DSH_SUPPLIER_COOLDOWN_MS;
  // B2-01: if the real takeover window already elapsed before this observation was applied, do not
  // resurrect an active cooldown (and therefore no revision bump, write or broadcast).
  if (at >= cooldownUntil) return finish(false, "available");
  const reason = boundedReason(event.reason) || boundedReason(errorText) || "非额度故障，由 Antigravity 接替后进入 5 分钟冷却";
  const nextEntry: DshSupplierPolicyEntry = {
    supplier: displayName,
    key,
    status: "cooldown",
    cooldownUntil,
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
