/**
 * R124 — cross-plugin requirement-wake contract shared with session-workbench R126.
 *
 * The metadata top-level keys, schema strings, capability token and time bounds below mirror the
 * session-workbench R126 contract verbatim. Reading is fail-closed: the projection is accepted
 * only after strict plain-JSON graph normalization, an exact 10-key whitelist and per-field type /
 * time validation. Malicious getters, proxies, prototype-inherited values, cycles, symbols, sparse
 * arrays and exotic objects are rejected without invoking any user code. `hasDispatchableWork`
 * must be exactly `true` AND `emptyIds` must be non-empty before any work is considered provable;
 * `false` and `null` (incomplete observation) both mean "never wake".
 */

export const REQUIREMENT_WAKE_PROJECTION_METADATA_KEY = "session-workbench-requirement-wake";
export const REQUIREMENT_WAKE_LEASE_METADATA_KEY = "cross-host-orchestrator-requirement-wake-lease";
export const REQUIREMENT_WAKE_PROJECTION_SCHEMA = "session-workbench-requirement-wake/v1";
export const REQUIREMENT_WAKE_LEASE_SCHEMA = "cross-host-orchestrator-requirement-wake-lease/v1";
export const REQUIREMENT_WAKE_LEASE_PRODUCER = "cross-host-orchestrator";
export const REQUIREMENT_WAKE_SUPPRESS_CAPABILITY = "suppress_empty_requirements";
export const REQUIREMENT_WAKE_PROJECTION_CAPABILITY = "requirement_wake_projection";
export const REQUIREMENT_WAKE_PROJECTION_CAPABILITIES: readonly string[] = Object.freeze([
  REQUIREMENT_WAKE_PROJECTION_CAPABILITY,
  REQUIREMENT_WAKE_SUPPRESS_CAPABILITY,
]);
export const REQUIREMENT_WAKE_PROJECTION_TTL_MS = 15 * 60_000;
export const REQUIREMENT_WAKE_PROJECTION_MAX_FUTURE_SKEW_MS = 5_000;
export const REQUIREMENT_WAKE_LEASE_MAX_TTL_MS = 5 * 60_000;
export const DEFAULT_REQUIREMENT_WAKE_LEASE_TTL_MS = 180_000;
export const REQUIREMENT_WAKE_LEASE_FUTURE_SKEW_MS = 5_000;

export interface RequirementWakeProjection {
  schema: string;
  instanceId: string;
  seq: number;
  publishedAt: number;
  validUntil: number;
  capabilities: string[];
  hasDispatchableWork: boolean | null;
  emptyIds: string[];
  emptyWakeEligible: boolean;
  fingerprint: string | null;
}

export interface RequirementWakeLease {
  schema: string;
  producer: string;
  instanceId: string;
  agentId: string;
  capabilities: string[];
  heartbeatAt: number;
  ttlMs: number;
  leaseUntil: number;
  seq: number;
}

export type RequirementProjectionStatus = "valid" | "missing" | "invalid" | "expired" | "future";

export type RequirementProjectionRead =
  | { status: "valid"; workReady: boolean; projection: RequirementWakeProjection }
  | { status: "missing" | "invalid" | "expired" | "future"; workReady: false; reason: string; projection?: undefined };

export type RequirementWakeLeaseRead =
  | { active: true; lease: RequirementWakeLease }
  | { active: false; reason: string; lease?: undefined };

class StrictJsonShapeRejection extends Error {}

function rejectStrictJson(): never {
  throw new StrictJsonShapeRejection("strict JSON shape rejected");
}

/**
 * Graph validation before JSON normalization. Only null/boolean/string/finite numbers, dense plain
 * arrays without extra own properties and plain objects (Object.prototype or null prototype) with
 * enumerable data properties only are accepted. Own getters/accessors are never invoked. Cycles are
 * rejected via a recursion stack; shared references are allowed (JSON copy semantics).
 */
function assertStrictJsonGraph(value: unknown, stack: Set<object>): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) rejectStrictJson();
    return;
  }
  if (typeof value !== "object") rejectStrictJson(); // undefined / bigint / function / symbol
  const object = value as object;
  if (stack.has(object)) rejectStrictJson();
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(object);
  } catch {
    rejectStrictJson();
  }
  if (Array.isArray(object)) {
    if (proto !== Array.prototype) rejectStrictJson();
    stack.add(object);
    const keys = Reflect.ownKeys(object);
    let length = -1;
    for (const key of keys) {
      if (typeof key !== "string") rejectStrictJson();
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (!descriptor || !("value" in descriptor)) rejectStrictJson();
      if (key === "length") {
        if (typeof descriptor.value !== "number" || !Number.isSafeInteger(descriptor.value) || descriptor.value < 0) rejectStrictJson();
        length = descriptor.value;
        continue;
      }
      if (!/^(0|[1-9]\d*)$/.test(key)) rejectStrictJson();
      const index = Number(key);
      if (!Number.isSafeInteger(index) || index < 0 || descriptor.enumerable !== true) rejectStrictJson();
      assertStrictJsonGraph(descriptor.value, stack);
    }
    if (length < 0) rejectStrictJson();
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(object, String(index));
      if (!descriptor || !("value" in descriptor)) rejectStrictJson();
    }
    stack.delete(object);
    return;
  }
  if (proto !== Object.prototype && proto !== null) rejectStrictJson();
  stack.add(object);
  for (const key of Reflect.ownKeys(object)) {
    if (typeof key !== "string") rejectStrictJson();
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !("value" in descriptor)) rejectStrictJson();
    if (descriptor.enumerable !== true) rejectStrictJson();
    assertStrictJsonGraph(descriptor.value, stack);
  }
  stack.delete(object);
}

/**
 * The single strict plain-object validation + JSON normalization entry point. It rejects proxies
 * that throw from any trap, getters/accessors, non-enumerable/Symbol keys, class instances and
 * exotic prototypes, cycles, sparse arrays and non-JSON values. Never throws.
 */
export function normalizeStrictPlainJsonObject(raw: unknown): Record<string, unknown> | null {
  try {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    assertStrictJsonGraph(raw, new Set<object>());
    const serialized = JSON.stringify(raw);
    if (typeof serialized !== "string") return null;
    const normalized: unknown = JSON.parse(serialized);
    if (typeof normalized !== "object" || normalized === null || Array.isArray(normalized)) return null;
    if (Object.getPrototypeOf(normalized) !== Object.prototype) return null;
    return normalized as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Safe own data-property read from a plain container object. Inherited properties, accessors and
 * throwing proxies are treated as missing; no getter is ever invoked.
 */
export function readSafeOwnDataProperty(container: unknown, key: string): unknown {
  try {
    if (container === null || typeof container !== "object") return undefined;
    const proto = Object.getPrototypeOf(container);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(container, key);
    if (!descriptor || !("value" in descriptor)) return undefined;
    return descriptor.value;
  } catch {
    return undefined;
  }
}

function hasExactlyAllowedKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  try {
    const keys = Reflect.ownKeys(record);
    if (keys.length !== allowed.length) return false;
    const allowedSet = new Set<string>(allowed);
    for (const key of keys) {
      if (typeof key !== "string" || !allowedSet.has(key)) return false;
    }
    return allowed.every((key) => Object.prototype.hasOwnProperty.call(record, key));
  } catch {
    return false;
  }
}

const PROJECTION_FIELDS = [
  "schema", "instanceId", "seq", "publishedAt", "validUntil", "capabilities",
  "hasDispatchableWork", "emptyIds", "emptyWakeEligible", "fingerprint",
] as const;
const LEASE_FIELDS = [
  "schema", "producer", "instanceId", "agentId", "capabilities",
  "heartbeatAt", "ttlMs", "leaseUntil", "seq",
] as const;

function isNonEmptyBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

function isStringArray(value: unknown, maxItems: number, maxItemLength: number): value is string[] {
  return Array.isArray(value) && value.length <= maxItems && value.every((item) => typeof item === "string" && item.length <= maxItemLength);
}

function invalidProjection(reason: string): RequirementProjectionRead {
  return { status: "invalid", workReady: false, reason };
}

/**
 * Pure fail-closed projection reader. `validUntil` expiry is strict: `now > validUntil` is expired
 * (at `now === validUntil` the projection is still valid). Timestamps slightly in the future within
 * the centralized 5s skew are tolerated; larger future publishedAt is rejected. `validUntil` may
 * not exceed publishedAt by more than the centralized 15-minute TTL window.
 */
export function readRequirementWakeProjection(metadata: unknown, now: number): RequirementProjectionRead {
  try {
    if (typeof now !== "number" || !Number.isFinite(now)) return invalidProjection("invalid_now");
    const raw = readSafeOwnDataProperty(metadata, REQUIREMENT_WAKE_PROJECTION_METADATA_KEY);
    if (raw === undefined || raw === null) return { status: "missing", workReady: false, reason: "missing_projection" };
    const normalized = normalizeStrictPlainJsonObject(raw);
    if (!normalized || !hasExactlyAllowedKeys(normalized, PROJECTION_FIELDS)) return invalidProjection("malformed_projection");
    const value = normalized;
    if (value.schema !== REQUIREMENT_WAKE_PROJECTION_SCHEMA) return invalidProjection("schema_mismatch");
    if (!isNonEmptyBoundedString(value.instanceId, 240)) return invalidProjection("invalid_instance_id");
    if (typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq < 1) return invalidProjection("invalid_seq");
    if (typeof value.publishedAt !== "number" || !Number.isFinite(value.publishedAt) || value.publishedAt < 0) return invalidProjection("invalid_published_at");
    if (typeof value.validUntil !== "number" || !Number.isFinite(value.validUntil) || value.validUntil <= value.publishedAt) return invalidProjection("invalid_valid_until");
    if (value.validUntil - value.publishedAt > REQUIREMENT_WAKE_PROJECTION_TTL_MS) return invalidProjection("validity_window_too_long");
    if (!Array.isArray(value.capabilities) || value.capabilities.length === 0 || value.capabilities.length > 64 || !value.capabilities.every((item) => typeof item === "string" && item.length > 0 && item.length <= 160)) {
      return invalidProjection("invalid_capabilities");
    }
    if (value.hasDispatchableWork !== null && typeof value.hasDispatchableWork !== "boolean") return invalidProjection("invalid_has_dispatchable_work");
    if (!Array.isArray(value.emptyIds) || value.emptyIds.length > 512 || !value.emptyIds.every((item) => typeof item === "string" && item.length > 0 && item.length <= 200)) {
      return invalidProjection("invalid_empty_ids");
    }
    if (typeof value.emptyWakeEligible !== "boolean") return invalidProjection("invalid_empty_wake_eligible");
    if (value.fingerprint !== null && (typeof value.fingerprint !== "string" || value.fingerprint.length > 512)) return invalidProjection("invalid_fingerprint");
    if (value.publishedAt > now + REQUIREMENT_WAKE_PROJECTION_MAX_FUTURE_SKEW_MS) return { status: "future", workReady: false, reason: "projection_published_in_future" };
    if (now > value.validUntil) return { status: "expired", workReady: false, reason: "projection_expired" };
    const projection: RequirementWakeProjection = {
      schema: value.schema,
      instanceId: value.instanceId,
      seq: value.seq,
      publishedAt: value.publishedAt,
      validUntil: value.validUntil,
      capabilities: [...(value.capabilities as string[])],
      hasDispatchableWork: value.hasDispatchableWork,
      emptyIds: [...(value.emptyIds as string[])],
      emptyWakeEligible: value.emptyWakeEligible,
      fingerprint: value.fingerprint,
    };
    return { status: "valid", workReady: isRequirementWakeProjectionWorkReady(projection), projection };
  } catch {
    return invalidProjection("malformed_projection");
  }
}

/** Convenience parser: returns the normalized projection only when valid and fresh at `now`. */
export function parseRequirementWakeProjection(raw: unknown, now: number): RequirementWakeProjection | null {
  try {
    const wrapper: Record<string, unknown> = {};
    Object.defineProperty(wrapper, REQUIREMENT_WAKE_PROJECTION_METADATA_KEY, { value: raw, enumerable: true, writable: true, configurable: true });
    const read = readRequirementWakeProjection(wrapper, now);
    return read.status === "valid" ? read.projection : null;
  } catch {
    return null;
  }
}

/**
 * Work exists only when the projection is valid AND `hasDispatchableWork === true` AND there is at
 * least one empty requirement id. `false`, `null` (incomplete observation) and contradictory
 * `true` with an empty list are all "no provable work".
 */
export function isRequirementWakeProjectionWorkReady(projection: RequirementWakeProjection | null | undefined): boolean {
  try {
    return projection !== null && projection !== undefined && projection.hasDispatchableWork === true && Array.isArray(projection.emptyIds) && projection.emptyIds.length > 0;
  } catch {
    return false;
  }
}

export function projectionSupportsEmptyWakeSuppression(projection: RequirementWakeProjection | null | undefined): boolean {
  try {
    return Boolean(projection && Array.isArray(projection.capabilities) && projection.capabilities.includes(REQUIREMENT_WAKE_SUPPRESS_CAPABILITY));
  } catch {
    return false;
  }
}

export interface BuildRequirementWakeLeaseInput {
  instanceId: string;
  agentId: string;
  /** Explicit heartbeat timestamp (ms). `now` is accepted as an alias. */
  heartbeatAt?: number;
  now?: number;
  seq: number;
  ttlMs?: number;
}

/**
 * Pure lease builder. Defaults to a 180s TTL (<= the centralized 300s cap) and always publishes
 * `leaseUntil = heartbeatAt + ttlMs`. Invalid arguments throw a plain typed error; callers never
 * write a malformed lease.
 */
export function buildRequirementWakeLease(input: BuildRequirementWakeLeaseInput): RequirementWakeLease {
  const instanceId = input?.instanceId;
  const agentId = input?.agentId;
  const heartbeatRaw = input?.heartbeatAt !== undefined ? input.heartbeatAt : input?.now;
  const seq = input?.seq;
  const ttlMs = input?.ttlMs === undefined ? DEFAULT_REQUIREMENT_WAKE_LEASE_TTL_MS : input.ttlMs;
  if (typeof instanceId !== "string" || instanceId.trim().length === 0 || instanceId.length > 240) throw new RangeError("invalid lease instanceId");
  if (typeof agentId !== "string" || agentId.trim().length === 0 || agentId.length > 256) throw new RangeError("invalid lease agentId");
  if (typeof heartbeatRaw !== "number" || !Number.isFinite(heartbeatRaw) || heartbeatRaw < 0) throw new RangeError("invalid lease heartbeat time");
  if (typeof ttlMs !== "number" || !Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > REQUIREMENT_WAKE_LEASE_MAX_TTL_MS) throw new RangeError("invalid lease ttlMs");
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) throw new RangeError("invalid lease seq");
  const heartbeatAt = heartbeatRaw;
  const leaseUntil = heartbeatAt + ttlMs;
  if (!Number.isFinite(leaseUntil)) throw new RangeError("invalid lease leaseUntil");
  return {
    schema: REQUIREMENT_WAKE_LEASE_SCHEMA,
    producer: REQUIREMENT_WAKE_LEASE_PRODUCER,
    instanceId,
    agentId,
    capabilities: [REQUIREMENT_WAKE_SUPPRESS_CAPABILITY],
    heartbeatAt,
    ttlMs,
    leaseUntil,
    seq,
  };
}

/**
 * Strict validator for a raw lease value, mirroring session-workbench R126's acceptance rules.
 * Only an unexpired, consistent, exact-shape lease for `expectedAgentId` is active.
 */
export function readRequirementWakeLeaseValue(raw: unknown, expectedAgentId: string, now: number): RequirementWakeLeaseRead {
  try {
    if (typeof now !== "number" || !Number.isFinite(now)) return { active: false, reason: "invalid_now" };
    if (raw === undefined || raw === null) return { active: false, reason: "missing" };
    const normalized = normalizeStrictPlainJsonObject(raw);
    if (!normalized || !hasExactlyAllowedKeys(normalized, LEASE_FIELDS)) return { active: false, reason: "malformed" };
    const value = normalized;
    if (value.schema !== REQUIREMENT_WAKE_LEASE_SCHEMA) return { active: false, reason: "schema" };
    if (value.producer !== REQUIREMENT_WAKE_LEASE_PRODUCER) return { active: false, reason: "producer" };
    if (!isNonEmptyBoundedString(value.instanceId, 240)) return { active: false, reason: "instance_id" };
    if (!isNonEmptyBoundedString(expectedAgentId, 256) || typeof value.agentId !== "string" || value.agentId !== expectedAgentId) return { active: false, reason: "agent_id" };
    if (!Array.isArray(value.capabilities) || value.capabilities.length > 64 || !value.capabilities.every((item) => typeof item === "string" && item.length > 0 && item.length <= 160) || !value.capabilities.includes(REQUIREMENT_WAKE_SUPPRESS_CAPABILITY)) {
      return { active: false, reason: "capabilities" };
    }
    if (typeof value.heartbeatAt !== "number" || !Number.isFinite(value.heartbeatAt) || value.heartbeatAt < 0) return { active: false, reason: "heartbeat_at" };
    if (typeof value.ttlMs !== "number" || !Number.isInteger(value.ttlMs) || value.ttlMs <= 0 || value.ttlMs > REQUIREMENT_WAKE_LEASE_MAX_TTL_MS) return { active: false, reason: "ttl_ms" };
    if (typeof value.leaseUntil !== "number" || !Number.isFinite(value.leaseUntil) || value.leaseUntil <= 0) return { active: false, reason: "lease_until" };
    if (typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq < 0) return { active: false, reason: "seq" };
    const heartbeatAt = value.heartbeatAt;
    const ttlMs = value.ttlMs;
    const leaseUntil = value.leaseUntil;
    if (leaseUntil <= heartbeatAt) return { active: false, reason: "lease_until" };
    if (leaseUntil > heartbeatAt + ttlMs) return { active: false, reason: "lease_until" };
    if (heartbeatAt > now + REQUIREMENT_WAKE_LEASE_FUTURE_SKEW_MS) return { active: false, reason: "future" };
    if (now >= leaseUntil) return { active: false, reason: "expired" };
    return {
      active: true,
      lease: {
        schema: value.schema as string,
        producer: value.producer as string,
        instanceId: value.instanceId as string,
        agentId: value.agentId,
        capabilities: [...(value.capabilities as string[])],
        heartbeatAt,
        ttlMs,
        leaseUntil,
        seq: value.seq,
      },
    };
  } catch {
    return { active: false, reason: "malformed" };
  }
}

/** Metadata-container reader for the lease top-level key (safe own data property only). */
export function readRequirementWakeLease(metadata: unknown, expectedAgentId: string, now: number): RequirementWakeLeaseRead {
  try {
    const raw = readSafeOwnDataProperty(metadata, REQUIREMENT_WAKE_LEASE_METADATA_KEY);
    if (raw === undefined || raw === null) return { active: false, reason: "missing" };
    return readRequirementWakeLeaseValue(raw, expectedAgentId, now);
  } catch {
    return { active: false, reason: "malformed" };
  }
}
