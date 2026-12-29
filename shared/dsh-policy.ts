import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * R200 stage 2 — cross-host DSH supplier policy contract (v0.13.0).
 *
 * The control plane owns ONLY cross-machine policy. Every physical DSH fact comes from the
 * dsh-orchestrator v0.9.18 RPCs below; this module never classifies provider errors, never reads
 * credentials and never parses timelines. The schemas `dshSupplierFailureFactsSchema` and
 * `dshSupplierHealthProbeResultSchema` are faithful copies of the stage-1 wire contract
 * (`dsh-orchestrator` shared/contracts.ts, tag v0.9.18) used to validate every fact crossing in.
 */

export const DSH_POLICY_VERSION = 1 as const;
export const DSH_POLICY_COOLDOWN_MS = 5 * 60_000;
export const DSH_POLICY_PROBE_INTERVAL_MS = 5 * 60_000;
export const DSH_POLICY_REMINDER_DELAY_MS = 90_000;
export const DSH_POLICY_MANUAL_PROBE_THROTTLE_MS = 10_000;
export const DSH_POLICY_BACKGROUND_REFRESH_MS = 15_000;
/** R202: never-successful hosts that explicitly lack dsh-orchestrator are re-probed at most once per 10 minutes. */
export const DSH_POLICY_PLUGIN_ABSENT_BACKOFF_MS = 10 * 60_000;
export const DSH_POLICY_FACTS_TIMEOUT_MS = 4_000;
export const DSH_POLICY_PROBE_RPC_TIMEOUT_MS = 22_000;
export const DSH_POLICY_PROBE_TIMEOUT_MS = 12_000;
export const DSH_POLICY_SYNC_TIMEOUT_MS = 4_000;
export const DSH_POLICY_MAX_EVENT_HOSTS = 3;
export const DSH_POLICY_MAX_SUPPLIERS = 64;

export const DSH_FACTS_PLUGIN_ID = "dsh-orchestrator";
export const DSH_FACTS_RPC_NAME = "dsh-orchestrator.get-supplier-failure-facts";
export const DSH_PROBE_RPC_NAME = "dsh-orchestrator.probe-supplier-health";
export const DSH_CLEAR_BREAKER_RPC_NAME = "dsh-orchestrator.clear-breaker";
export const DSH_GET_CAPABILITIES_RPC_NAME = "dsh-orchestrator.get-capabilities";

export const DSH_POLICY_VIEW_RPC_NAME = "cross-host-orchestrator.get-dsh-policy-view";
export const DSH_POLICY_SYNC_RPC_NAME = "cross-host-orchestrator.sync-dsh-policy";
export const DSH_POLICY_ACTION_RPC_NAME = "cross-host-orchestrator.dsh-policy-action";

/* ------------------------------------------------------------------------------------------------- */
/* Stage-1 dsh-orchestrator v0.9.18 wire contracts (strict, copied verbatim in shape).                */
/* ------------------------------------------------------------------------------------------------- */

export const dshSupplierFailureKindSchema = z.enum(["quota_exhausted", "supplier_unavailable", "rate_limit_burst"]);
export type DshSupplierFailureKind = z.output<typeof dshSupplierFailureKindSchema>;

export const dshSupplierFailureFactSchema = z
  .object({
    eventId: z.string().min(1),
    kind: dshSupplierFailureKindSchema,
    occurredAt: z.number(),
    httpStatus: z.number().int().nullable(),
    code: z.string().nullable(),
    sanitizedError: z.string().max(300),
  })
  .strict();
export type DshSupplierFailureFact = z.output<typeof dshSupplierFailureFactSchema>;

export const dshSupplierFailureFactsSchema = z
  .object({
    generatedAt: z.number(),
    suppliers: z.array(
      z
        .object({
          canonicalSupplierId: z.string().min(1),
          supplierId: z.string().min(1),
          lastSuccessAt: z.number().nullable(),
          activeFailure: dshSupplierFailureFactSchema.nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type DshSupplierFailureFacts = z.output<typeof dshSupplierFailureFactsSchema>;
export type DshSupplierFailureFactRow = DshSupplierFailureFacts["suppliers"][number];

export const dshSupplierHealthProbeClassificationSchema = z.enum([
  "available",
  "non_quota",
  "quota_exhausted",
  "config_error",
  "probe_protocol_error",
]);
export type DshSupplierHealthProbeClassification = z.output<typeof dshSupplierHealthProbeClassificationSchema>;

export const dshSupplierHealthProbeResultSchema = z
  .object({
    ok: z.boolean(),
    canonicalSupplierId: z.string(),
    supplierId: z.string(),
    testedModel: z.string().nullable(),
    classification: dshSupplierHealthProbeClassificationSchema,
    httpStatus: z.number().int().nullable(),
    code: z.string().nullable(),
    sanitizedReason: z.string().max(300).nullable(),
    latencyMs: z.number().nonnegative(),
    probedAt: z.number(),
    throttled: z.boolean().optional(),
  })
  .strict();
export type DshSupplierHealthProbeResult = z.output<typeof dshSupplierHealthProbeResultSchema>;

/* ------------------------------------------------------------------------------------------------- */
/* Policy records: persisted authority document / byte-identical read-only worker mirror.            */
/* ------------------------------------------------------------------------------------------------- */

const nonNegativeTimestamp = z.number().finite().nonnegative();
const nullableTimestamp = nonNegativeTimestamp.nullable();

export const dshPolicyStateSchema = z.enum(["available", "cooldown", "retired"]);
export type DshPolicyState = z.output<typeof dshPolicyStateSchema>;

/**
 * One supplier's minimal watermark + policy state. `available` records exist only to remember
 * restoredAt / last failure watermarks; absence of a key is equally `available`.
 */
export const dshPolicySupplierRecordSchema = z
  .object({
    supplierId: z.string().trim().min(1).max(128),
    state: dshPolicyStateSchema,
    reason: z.string().max(300).nullable(),
    startedAt: nullableTimestamp,
    until: nullableTimestamp,
    nextProbeAt: nullableTimestamp,
    retiredAt: nullableTimestamp,
    /** R200 A2: probe hold lease deadline. Null when no probe lease is held. */
    holdUntil: nullableTimestamp,
    restoredAt: nullableTimestamp,
    lastEventIdsByHost: z
      .record(z.string().min(1).max(200), z.string().min(1).max(300))
      .refine((value) => Object.keys(value).length <= DSH_POLICY_MAX_EVENT_HOSTS, "最多保留 3 台主机的最近事件"),
    lastProbeAt: nullableTimestamp,
    lastProbeClassification: dshSupplierHealthProbeClassificationSchema.nullable(),
  })
  .strict();
export type DshPolicySupplierRecord = z.output<typeof dshPolicySupplierRecordSchema>;

export const dshPolicyDocumentSchema = z
  .object({
    version: z.literal(DSH_POLICY_VERSION),
    authorityServerId: z.string().trim().min(1).max(200),
    authorityEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    updatedAt: nonNegativeTimestamp,
    suppliers: z
      .record(z.string().min(1).max(128), dshPolicySupplierRecordSchema)
      .refine((value) => Object.keys(value).length <= DSH_POLICY_MAX_SUPPLIERS, "供应商数量超出上限"),
  })
  .strict();
export type DshPolicyDocument = z.output<typeof dshPolicyDocumentSchema>;

export function clonePolicyDocument(document: DshPolicyDocument): DshPolicyDocument {
  return JSON.parse(JSON.stringify(document)) as DshPolicyDocument;
}

/** Canonical identity across every host: trim + lowercase. */
export function canonicalSupplierId(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * R200 S7: never trust a probe verdict at face value. `ok` must agree with the classification
 * (`available` iff ok), and both the canonical id and reported supplier id must identify the
 * supplier that was actually probed (trim/case-insensitive canonicalisation only).
 */
export function isDshProbeResultConsistent(
  result: Pick<DshSupplierHealthProbeResult, "ok" | "canonicalSupplierId" | "supplierId" | "classification">,
  requestedCanonicalSupplierId: string,
): boolean {
  const expected = canonicalSupplierId(requestedCanonicalSupplierId);
  if (!expected) return false;
  if (canonicalSupplierId(result.canonicalSupplierId) !== expected) return false;
  if (canonicalSupplierId(result.supplierId) !== expected) return false;
  return result.ok === (result.classification === "available");
}

export function createAvailableSupplierRecord(supplierId: string): DshPolicySupplierRecord {
  return {
    supplierId: supplierId.trim() || "unknown",
    state: "available",
    reason: null,
    startedAt: null,
    until: null,
    nextProbeAt: null,
    retiredAt: null,
    holdUntil: null,
    restoredAt: null,
    lastEventIdsByHost: {},
    lastProbeAt: null,
    lastProbeClassification: null,
  };
}

/* ------------------------------------------------------------------------------------------------- */
/* Stage-2 RPC contracts.                                                                            */
/* ------------------------------------------------------------------------------------------------- */

export const dshPolicySupplierViewSchema = z
  .object({
    canonicalSupplierId: z.string().min(1).max(128),
    supplierId: z.string().min(1).max(128),
    state: dshPolicyStateSchema,
    /** In-memory single-flight lock owned by the authority; never persisted as a state of its own. */
    probing: z.boolean(),
    reason: z.string().max(300).nullable(),
    startedAt: nullableTimestamp,
    until: nullableTimestamp,
    nextProbeAt: nullableTimestamp,
    retiredAt: nullableTimestamp,
    /** True while a probing lease (`now < holdUntil`) is active; bounded, never permanent. */
    holding: z.boolean(),
    holdUntil: nullableTimestamp,
    remainingMs: z.number().int().min(0),
    remainingSeconds: z.number().int().min(0),
    lastSuccessAt: nullableTimestamp,
    lastProbeAt: nullableTimestamp,
    lastProbeClassification: dshSupplierHealthProbeClassificationSchema.nullable(),
  })
  .strict();
export type DshPolicySupplierView = z.output<typeof dshPolicySupplierViewSchema>;

export const dshPolicyFactsHostStatusSchema = z
  .object({
    serverId: z.string().min(1).max(200),
    label: z.string().max(120),
    status: z.enum(["ok", "unavailable"]),
    lastOkAt: nullableTimestamp,
    /** True once this host reported DSH facts at least once; never-installed/legacy hosts stay false. */
    everReported: z.boolean(),
  })
  .strict();
export type DshPolicyFactsHostStatus = z.output<typeof dshPolicyFactsHostStatusSchema>;

/** R200 A3: read-only capability handshake before any breaker clear; old servers lack the RPC. */
export const dshClearBreakerCapabilitiesSchema = z.object({ clearBreakerBySupplier: z.boolean() }).strict();
export type DshClearBreakerCapabilities = z.output<typeof dshClearBreakerCapabilitiesSchema>;

/** Controller-only diagnostic: hosts whose old dsh-orchestrator cannot clear breakers by supplier. */
export const dshManualClearHostSchema = z
  .object({
    serverId: z.string().min(1).max(200),
    label: z.string().max(120),
    suppliers: z.array(z.string().min(1).max(128)).max(DSH_POLICY_MAX_SUPPLIERS),
    // R3-S1: present on entries whose supported targeted clear failed and is scheduled for bounded
    // background retries. Legacy/unsupported entries omit these fields.
    failedAt: z.number().int().nonnegative().optional(),
    /** Total targeted placements made: 1 after the initial failure, up to 4 (initial + 3 retries). */
    attempts: z.number().int().min(1).max(4).optional(),
    /** Next bounded retry deadline, or null when retries are exhausted (manual clearing remains). */
    nextRetryAt: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();
export type DshManualClearHost = z.output<typeof dshManualClearHostSchema>;

export interface DshFactsHealthSummary {
  /** Hosts that either currently answer or answered at least once (never-installed hosts excluded). */
  reportedCount: number;
  healthyCount: number;
  abnormalHosts: DshPolicyFactsHostStatus[];
}

/**
 * R200 v2: a host that never reported DSH facts (cage without dsh-orchestrator, old node) is simply
 * not counted. Only a host that DID report facts before and now fails is an abnormal condition.
 */
export function summarizeDshFactsHosts(hosts: readonly DshPolicyFactsHostStatus[]): DshFactsHealthSummary {
  const reported = hosts.filter((host) => host.status === "ok" || host.everReported === true);
  return {
    reportedCount: reported.length,
    healthyCount: reported.filter((host) => host.status === "ok").length,
    abnormalHosts: reported.filter((host) => host.status !== "ok"),
  };
}

export const dshPolicyRecoverySummarySchema = z
  .object({
    supplierId: z.string().min(1).max(128),
    at: nonNegativeTimestamp,
    source: z.enum(["probe", "manual", "natural"]),
    woken: z.number().int().min(0),
    reminderScheduled: z.boolean(),
  })
  .strict();
export type DshPolicyRecoverySummary = z.output<typeof dshPolicyRecoverySummarySchema>;

export const dshAgTierHaltedAgentSchema = z
  .object({
    agentId: z.string().min(1).max(200),
    haltedAt: nonNegativeTimestamp,
    until: nonNegativeTimestamp,
  })
  .strict();
export type DshAgTierHaltedAgent = z.output<typeof dshAgTierHaltedAgentSchema>;

/** R200 A4: local host auto-correction counter and sessions whose loop breaker is open. */
export const dshPolicyAgTierCorrectionsSchema = z
  .object({
    count: z.number().int().min(0).max(1_000_000),
    lastAt: nullableTimestamp,
    haltedAgents: z.array(dshAgTierHaltedAgentSchema).max(1_000),
  })
  .strict();
export type DshPolicyAgTierCorrections = z.output<typeof dshPolicyAgTierCorrectionsSchema>;

export const dshPolicyViewSchema = z
  .object({
    version: z.literal(DSH_POLICY_VERSION),
    role: z.enum(["controller", "worker"]),
    generatedAt: nonNegativeTimestamp,
    authorityServerId: z.string().max(200),
    authorityEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    suppliers: z.array(dshPolicySupplierViewSchema).max(DSH_POLICY_MAX_SUPPLIERS),
    facts: z
      .object({
        lastRefreshedAt: nullableTimestamp,
        hosts: z.array(dshPolicyFactsHostStatusSchema).max(32),
      })
      .strict(),
    /** Latest real-time all-machine scan; null until a scan completed at least once. */
    degradedAgCount: z.number().int().min(0).max(1_000_000).nullable(),
    pendingReminders: z.number().int().min(0).max(1_000),
    lastRecovery: dshPolicyRecoverySummarySchema.nullable(),
    /** A3: online hosts that reported a supplier but whose old dsh cannot clear by supplierId. */
    manualClearHosts: z.array(dshManualClearHostSchema).max(32).optional(),
    /** A4: correction count and loop-breaker markers for this host's dispatched Antigravity sessions. */
    agTierCorrections: dshPolicyAgTierCorrectionsSchema.optional(),
  })
  .strict();
export type DshPolicyView = z.output<typeof dshPolicyViewSchema>;

export const getDshPolicyViewRpc = defineRpc({
  name: DSH_POLICY_VIEW_RPC_NAME,
  permissions: ["daemon.manage"],
  // R202: optional additive hint. Omitted/true keeps the original on-demand refresh semantics
  // (manual settings-page refresh bypasses the long absent-plugin cooldown); explicit false is
  // the 15s background poll, which respects the cooldown.
  input: z.object({ forceRefresh: z.boolean().optional() }).strict().default({}),
  output: dshPolicyViewSchema,
});

export const dshPolicySyncOutputSchema = z
  .object({
    accepted: z.boolean(),
    /** Tuple of the worker's current persisted mirror after applying/rejecting. Empty tuple = no mirror. */
    authorityServerId: z.string().max(200),
    authorityEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type DshPolicySyncOutput = z.output<typeof dshPolicySyncOutputSchema>;

/** Authority → worker: the worker only validates the tuple and atomically stores the mirror. */
export const syncDshPolicyRpc = defineRpc({
  name: DSH_POLICY_SYNC_RPC_NAME,
  permissions: ["daemon.manage"],
  input: dshPolicyDocumentSchema,
  output: dshPolicySyncOutputSchema,
});

export const dshPolicyActionInputSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("restore"),
      supplier: z.string().trim().min(1).max(128),
    })
    .strict(),
  z
    .object({
      action: z.literal("probe"),
      supplier: z.string().trim().min(1).max(128),
    })
    .strict(),
]);
export type DshPolicyActionInput = z.output<typeof dshPolicyActionInputSchema>;

export const dshPolicyActionRpc = defineRpc({
  name: DSH_POLICY_ACTION_RPC_NAME,
  permissions: ["daemon.manage"],
  input: dshPolicyActionInputSchema,
  output: dshPolicyViewSchema,
});

/* ------------------------------------------------------------------------------------------------- */
/* Pure state helpers.                                                                               */
/* ------------------------------------------------------------------------------------------------- */

/** True while the persisted cooldown still restricts: natural window or explicit probing hold. */
export function isCooldownRestricted(record: DshPolicySupplierRecord | null | undefined, now: number): boolean {
  if (!record || record.state !== "cooldown") return false;
  return now < (record.until ?? 0) || (record.holdUntil !== null && now < record.holdUntil);
}

export function effectiveSupplierState(
  record: DshPolicySupplierRecord | null | undefined,
  now: number,
  probing: boolean,
): DshPolicyState {
  if (!record || record.state === "available") return "available";
  if (record.state === "retired") return "retired";
  if (probing || isCooldownRestricted(record, now)) return "cooldown";
  return "available";
}

/**
 * Compare the authority tuple. Epoch is primary (a newer authority installation always wins),
 * then revision within an epoch, then authorityServerId as a deterministic tie-break. The worker
 * accepts only a strict advance; equal or older tuples never rewrite the persisted mirror.
 */
export function shouldAcceptMirror(current: DshPolicyDocument | null, incoming: DshPolicyDocument): boolean {
  if (!current) return true;
  if (incoming.authorityEpoch !== current.authorityEpoch) return incoming.authorityEpoch > current.authorityEpoch;
  if (incoming.revision !== current.revision) return incoming.revision > current.revision;
  return incoming.authorityServerId > current.authorityServerId;
}

function boundedReason(raw: string | null | undefined, fallback: string): string {
  const text = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  return (text || fallback).slice(0, 300);
}

function withEventIdForHost(
  existing: Readonly<Record<string, string>>,
  hostKey: string,
  eventId: string,
): Record<string, string> {
  const entries = Object.entries(existing).filter(([key]) => key !== hostKey);
  entries.push([hostKey, eventId]);
  while (entries.length > DSH_POLICY_MAX_EVENT_HOSTS) entries.shift();
  return Object.fromEntries(entries);
}

export interface SupplierFactsObservation {
  hostKey: string;
  canonicalSupplierId: string;
  supplierId: string;
  lastSuccessAt: number | null;
  activeFailure: DshSupplierFailureFact | null;
}

export interface SupplierFactsReduction {
  record: DshPolicySupplierRecord;
  /** Watermark or policy state changed: authority must persist. */
  dirty: boolean;
  /** Policy state/restriction changed: revision bumps and the mirror is broadcast. */
  policyChanged: boolean;
}

/**
 * Deterministic I3 reducer. Only the stage-1 `kind` decides quota retirement; free-form error text
 * is never pattern-matched, so transport/network failures cannot be misread as quota exhaustion.
 */
export function reduceSupplierFactsObservation(
  existing: DshPolicySupplierRecord | undefined,
  observation: SupplierFactsObservation,
  now: number,
): SupplierFactsReduction {
  const record = existing ? (JSON.parse(JSON.stringify(existing)) as DshPolicySupplierRecord) : createAvailableSupplierRecord(observation.supplierId);
  const display = observation.supplierId.trim();
  if (display) record.supplierId = display;
  const failure = observation.activeFailure;
  if (!failure) return { record, dirty: false, policyChanged: false };

  // M3: dedup is strictly per (host, eventId); there is no global watermark that could let one
  // host's soft failure swallow another host's hard quota verdict.
  if (record.restoredAt !== null && failure.occurredAt <= record.restoredAt) return { record, dirty: false, policyChanged: false };
  if (record.lastEventIdsByHost[observation.hostKey] === failure.eventId) return { record, dirty: false, policyChanged: false };
  if (record.state === "retired") return { record, dirty: false, policyChanged: false };

  record.lastEventIdsByHost = withEventIdForHost(record.lastEventIdsByHost, observation.hostKey, failure.eventId);
  const fallbackReason = failure.code ?? (failure.httpStatus !== null ? `HTTP ${failure.httpStatus}` : failure.kind);
  const reason = boundedReason(failure.sanitizedError, fallbackReason);

  // A hard quota verdict outranks every soft state: available or cooling both retire immediately.
  if (failure.kind === "quota_exhausted") {
    record.state = "retired";
    record.reason = reason;
    record.startedAt = null;
    record.until = null;
    record.nextProbeAt = null;
    record.retiredAt = now;
    record.holdUntil = null;
    return { record, dirty: true, policyChanged: true };
  }

  const restrictedCooldown = isCooldownRestricted(record, now);
  // Active cooldown never renews on further soft failures; only the watermark advanced.
  if (restrictedCooldown) return { record, dirty: true, policyChanged: false };

  record.state = "cooldown";
  record.reason = reason;
  record.startedAt = now;
  record.until = now + DSH_POLICY_COOLDOWN_MS;
  record.nextProbeAt = record.until;
  record.retiredAt = null;
  record.holdUntil = null;
  return { record, dirty: true, policyChanged: true };
}

/** Marks the probing hold at/after the natural deadline (or after an inconclusive probe). */
export function applyProbeInconclusive(
  existing: DshPolicySupplierRecord,
  result: Pick<DshSupplierHealthProbeResult, "classification" | "sanitizedReason" | "probedAt">,
  now: number,
  probeIntervalMs: number = DSH_POLICY_PROBE_INTERVAL_MS,
): { record: DshPolicySupplierRecord; changed: boolean } {
  const record = JSON.parse(JSON.stringify(existing)) as DshPolicySupplierRecord;
  const before = JSON.stringify(record);
  if (record.state === "cooldown") {
    // An inconclusive manual probe inside the original window never extends/renews it.
    if (now >= (record.until ?? 0)) {
      // A failed probe after expiry re-arms a bounded cooldown and clears the probing lease.
      record.startedAt = now;
      record.until = now + probeIntervalMs;
      record.nextProbeAt = record.until;
      record.holdUntil = null;
    } else {
      // Early manual probe inside the original cooldown: release its lease, keep the original window.
      record.holdUntil = null;
    }
    record.lastProbeAt = Number.isFinite(result.probedAt) ? result.probedAt : now;
    record.lastProbeClassification = result.classification;
  }
  return { record, changed: JSON.stringify(record) !== before };
}

export function applyProbeQuotaRetired(
  existing: DshPolicySupplierRecord,
  result: Pick<DshSupplierHealthProbeResult, "classification" | "sanitizedReason" | "probedAt" | "code" | "httpStatus">,
  now: number,
): { record: DshPolicySupplierRecord; changed: boolean } {
  const record = JSON.parse(JSON.stringify(existing)) as DshPolicySupplierRecord;
  const before = JSON.stringify(record);
  record.state = "retired";
  record.reason = boundedReason(result.sanitizedReason, result.code ?? (result.httpStatus !== null ? `HTTP ${result.httpStatus}` : "quota_exhausted"));
  record.startedAt = null;
  record.until = null;
  record.nextProbeAt = null;
  record.holdUntil = null;
  record.retiredAt = now;
  record.lastProbeAt = Number.isFinite(result.probedAt) ? result.probedAt : now;
  record.lastProbeClassification = result.classification;
  return { record, changed: JSON.stringify(record) !== before };
}

/** Unique transition into available: clears every restriction field and advances the restore barrier. */
export function markSupplierAvailable(existing: DshPolicySupplierRecord | undefined, supplierId: string, now: number): DshPolicySupplierRecord {
  const record = existing ? (JSON.parse(JSON.stringify(existing)) as DshPolicySupplierRecord) : createAvailableSupplierRecord(supplierId);
  record.state = "available";
  record.reason = null;
  record.startedAt = null;
  record.until = null;
  record.nextProbeAt = null;
  record.retiredAt = null;
  record.holdUntil = null;
  record.restoredAt = Math.max(record.restoredAt ?? 0, now);
  return record;
}

/* ------------------------------------------------------------------------------------------------- */
/* AG tier guard + dispatch labels (pure; used by the independent guard module).                     */
/* ------------------------------------------------------------------------------------------------- */

export const AG_HIGHER_THAN_HIGH_THINKING_OPTIONS: ReadonlySet<string> = new Set([
  "xhigh",
  "x-high",
  "x_high",
  "extra",
  "extrahigh",
  "extra-high",
  "extra_high",
  "max",
  "maximum",
  "ultra",
  "highest",
  "veryhigh",
  "very-high",
  "very_high",
  "extreme",
]);

/** R200 A4 whitelist: the only explicitly safe Antigravity thinking levels (omitted is also allowed). */
export const AG_SAFE_THINKING_OPTIONS: ReadonlySet<string> = new Set(["none", "minimal", "low", "medium", "high"]);

export function normalizeThinkingOptionId(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase().replace(/\s+/g, "") : "";
}

/**
 * R200 A4: whitelist only; any explicit level outside none/minimal/low/medium/high is treated as
 * over the ceiling (fail-closed), including future/unknown ids such as turbo or xhigh/max.
 * Absent (undefined/null) is allowed. An explicit empty/non-string value is unknown and rejected.
 */
export function isAntigravityThinkingRejected(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  const normalized = normalizeThinkingOptionId(value);
  if (!normalized) return true;
  return !AG_SAFE_THINKING_OPTIONS.has(normalized);
}

export function isAntigravityProvider(provider: unknown): boolean {
  if (typeof provider !== "string") return false;
  const lower = provider.trim().toLowerCase();
  return lower === "antigravity" || lower.startsWith("antigravity/");
}

export const PARENT_AGENT_LABEL = "paseo.parent-agent-id";
export const REQUIREMENT_LABEL = "requirement";
export const AG_REASON_LABEL = "ag_reason";

export interface DispatchLabelSource {
  readonly labels?: Readonly<Record<string, unknown>> | null;
}

/** I1: dispatch-labelled means either the parent label or requirement is non-empty. */
export function hasDispatchLabel(labels: Readonly<Record<string, unknown>> | null | undefined): boolean {
  if (!labels) return false;
  for (const key of [PARENT_AGENT_LABEL, REQUIREMENT_LABEL]) {
    const value = labels[key];
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

/** I5: explicit / escalation AG sessions are deliberately exempt from automatic switchback. */
export function isAgExemptByLabel(labels: Readonly<Record<string, unknown>> | null | undefined): boolean {
  const value = labels?.[AG_REASON_LABEL];
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "explicit" || normalized === "escalation";
}

export interface AntigravitySessionLike {
  provider?: unknown;
  labels?: Readonly<Record<string, unknown>> | null;
  status?: unknown;
}

/** I5 zero-tracking-list predicate: real-time running dispatched AG child without exemption. */
export function isDegradedAntigravitySession(agent: AntigravitySessionLike): boolean {
  return (
    agent.status === "running" &&
    isAntigravityProvider(agent.provider) &&
    hasDispatchLabel(agent.labels) &&
    !isAgExemptByLabel(agent.labels)
  );
}

export interface ParsedDshManagedProvider {
  supplier: string;
  supplierKey: string;
  model: string | null;
}

/** Parse the real Paseo provider string `dsh-managed/["<supplier>","<model>"]` (never credentials). */
export function parseDshManagedProvider(provider: unknown): ParsedDshManagedProvider | null {
  if (typeof provider !== "string") return null;
  const raw = provider.trim();
  if (!/^dsh-managed(?:\/|$)/i.test(raw)) return null;
  let rest = raw.slice("dsh-managed".length).trim();
  if (rest.startsWith("/")) rest = rest.slice(1).trim();
  if (!rest) return null;
  if (rest.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(rest);
      if (!Array.isArray(parsed) || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") return null;
      const supplier = parsed[0].trim();
      const model = parsed[1].trim();
      if (!supplier || !model) return null;
      return { supplier, supplierKey: canonicalSupplierId(supplier), model };
    } catch {
      return null;
    }
  }
  const supplier = rest.trim();
  if (!supplier || /\s/.test(supplier)) return null;
  return { supplier, supplierKey: canonicalSupplierId(supplier), model: null };
}

/** Human-readable countdown used by both the block error and prompt-free diagnostics. */
export function formatRemainingSeconds(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
}
