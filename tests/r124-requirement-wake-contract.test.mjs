import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REQUIREMENT_WAKE_PROJECTION_METADATA_KEY,
  REQUIREMENT_WAKE_LEASE_METADATA_KEY,
  REQUIREMENT_WAKE_PROJECTION_SCHEMA,
  REQUIREMENT_WAKE_LEASE_SCHEMA,
  REQUIREMENT_WAKE_LEASE_PRODUCER,
  REQUIREMENT_WAKE_SUPPRESS_CAPABILITY,
  REQUIREMENT_WAKE_PROJECTION_CAPABILITIES,
  REQUIREMENT_WAKE_PROJECTION_TTL_MS,
  REQUIREMENT_WAKE_PROJECTION_MAX_FUTURE_SKEW_MS,
  REQUIREMENT_WAKE_LEASE_MAX_TTL_MS,
  DEFAULT_REQUIREMENT_WAKE_LEASE_TTL_MS,
  REQUIREMENT_WAKE_LEASE_FUTURE_SKEW_MS,
  normalizeStrictPlainJsonObject,
  readSafeOwnDataProperty,
  readRequirementWakeProjection,
  parseRequirementWakeProjection,
  isRequirementWakeProjectionWorkReady,
  buildRequirementWakeLease,
  readRequirementWakeLease,
  readRequirementWakeLeaseValue,
} from "../shared/requirement-wake.ts";
import { createRequirementWakeLeaseCoordinator } from "../server/requirement-wake-lease.ts";

const NOW = 1_800_000_000_000;

function projection(overrides = {}) {
  return {
    schema: REQUIREMENT_WAKE_PROJECTION_SCHEMA,
    instanceId: "sw-instance-1",
    seq: 7,
    publishedAt: NOW - 10_000,
    validUntil: NOW + 890_000,
    capabilities: [...REQUIREMENT_WAKE_PROJECTION_CAPABILITIES],
    hasDispatchableWork: true,
    emptyIds: ["R124", "R125"],
    emptyWakeEligible: true,
    fingerprint: "fp-r124",
    ...overrides,
  };
}

const meta = (value, extra = {}) => ({ [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: value, ...extra });

test("R124 contract: metadata keys, schema strings, capability and TTL constants align with session-workbench R126", () => {
  assert.equal(REQUIREMENT_WAKE_PROJECTION_METADATA_KEY, "session-workbench-requirement-wake");
  assert.equal(REQUIREMENT_WAKE_LEASE_METADATA_KEY, "cross-host-orchestrator-requirement-wake-lease");
  assert.equal(REQUIREMENT_WAKE_PROJECTION_SCHEMA, "session-workbench-requirement-wake/v1");
  assert.equal(REQUIREMENT_WAKE_LEASE_SCHEMA, "cross-host-orchestrator-requirement-wake-lease/v1");
  assert.equal(REQUIREMENT_WAKE_LEASE_PRODUCER, "cross-host-orchestrator");
  assert.equal(REQUIREMENT_WAKE_SUPPRESS_CAPABILITY, "suppress_empty_requirements");
  assert.deepEqual([...REQUIREMENT_WAKE_PROJECTION_CAPABILITIES], ["requirement_wake_projection", "suppress_empty_requirements"]);
  assert.equal(REQUIREMENT_WAKE_PROJECTION_TTL_MS, 900_000);
  assert.equal(REQUIREMENT_WAKE_PROJECTION_MAX_FUTURE_SKEW_MS, 5_000);
  assert.equal(REQUIREMENT_WAKE_LEASE_MAX_TTL_MS, 300_000);
  assert.ok(DEFAULT_REQUIREMENT_WAKE_LEASE_TTL_MS > 0 && DEFAULT_REQUIREMENT_WAKE_LEASE_TTL_MS <= 300_000, "default lease TTL must be <= 300000ms");
  assert.equal(REQUIREMENT_WAKE_LEASE_FUTURE_SKEW_MS, 5_000);
});

test("R124 contract: valid projection is strictly parsed and only true + non-empty emptyIds means real dispatchable work", () => {
  const read = readRequirementWakeProjection(meta(projection()), NOW);
  assert.equal(read.status, "valid");
  assert.equal(read.workReady, true);
  assert.equal(read.projection.hasDispatchableWork, true);
  assert.deepEqual(read.projection.emptyIds, ["R124", "R125"]);
  assert.equal(isRequirementWakeProjectionWorkReady(read.projection), true);
  // Parsed output is a defensive copy detached from the input.
  read.projection.emptyIds.push("MUTATED");
  assert.deepEqual(projection().emptyIds, ["R124", "R125"]);

  const falseRead = readRequirementWakeProjection(meta(projection({ hasDispatchableWork: false })), NOW);
  assert.equal(falseRead.status, "valid");
  assert.equal(falseRead.workReady, false, "hasDispatchableWork=false never wakes");
  assert.equal(isRequirementWakeProjectionWorkReady(falseRead.projection), false);

  const nullRead = readRequirementWakeProjection(meta(projection({ hasDispatchableWork: null })), NOW);
  assert.equal(nullRead.status, "valid");
  assert.equal(nullRead.workReady, false, "null means incomplete observation, never work");

  const emptyTrue = readRequirementWakeProjection(meta(projection({ hasDispatchableWork: true, emptyIds: [] })), NOW);
  assert.equal(emptyTrue.status, "valid");
  assert.equal(emptyTrue.workReady, false, "true with empty emptyIds is contradictory and never wakes");
  assert.equal(isRequirementWakeProjectionWorkReady(emptyTrue.projection), false);
});

test("R124 contract: expiry, future skew and oversized validity windows fail closed at exact boundaries", () => {
  const validUntil = NOW + 1000;
  const base = projection({ publishedAt: NOW - 1000, validUntil, hasDispatchableWork: true });
  assert.equal(readRequirementWakeProjection(meta(base), validUntil).status, "valid", "now === validUntil is still valid (only now > validUntil is expired)");
  const expired = readRequirementWakeProjection(meta(base), validUntil + 1);
  assert.equal(expired.status, "expired");
  assert.equal(expired.workReady, false);
  assert.equal(parseRequirementWakeProjection(base, validUntil + 1), null);

  const future = projection({ publishedAt: NOW + REQUIREMENT_WAKE_PROJECTION_MAX_FUTURE_SKEW_MS + 1, validUntil: NOW + REQUIREMENT_WAKE_PROJECTION_MAX_FUTURE_SKEW_MS + 900_001 });
  assert.equal(readRequirementWakeProjection(meta(future), NOW).status, "future");
  const slightFuture = projection({ publishedAt: NOW + REQUIREMENT_WAKE_PROJECTION_MAX_FUTURE_SKEW_MS, validUntil: NOW + REQUIREMENT_WAKE_PROJECTION_MAX_FUTURE_SKEW_MS + 1000 });
  assert.equal(readRequirementWakeProjection(meta(slightFuture), NOW).status, "valid", "future skew within tolerance is accepted");

  const oversized = projection({ publishedAt: NOW, validUntil: NOW + REQUIREMENT_WAKE_PROJECTION_TTL_MS + 1 });
  assert.equal(readRequirementWakeProjection(meta(oversized), NOW).status, "invalid", "validUntil beyond publishedAt + TTL is forged");
  const reverse = projection({ publishedAt: NOW, validUntil: NOW });
  assert.equal(readRequirementWakeProjection(meta(reverse), NOW).status, "invalid", "validUntil must be strictly after publishedAt");
  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, -Infinity, "123", null, undefined]) {
    assert.equal(readRequirementWakeProjection(meta(projection()), badNow).status, "invalid", `non-finite now must fail closed: ${String(badNow)}`);
  }
});

test("R124 contract: strict whitelist rejects wrong schema, missing/extra fields and every wrong field type", () => {
  const badValues = [
    ["not-object", "projection"],
    ["array", []],
    ["null", null],
    ["string", "{}"],
    ["wrong schema", projection({ schema: "session-workbench-requirement-wake/v2" })],
    ["missing schema", (() => { const p = projection(); delete p.schema; return p; })()],
    ["extra field", projection({ extra: 1 })],
    ["empty instanceId", projection({ instanceId: "   " })],
    ["non-string instanceId", projection({ instanceId: 7 })],
    ["zero seq", projection({ seq: 0 })],
    ["negative seq", projection({ seq: -1 })],
    ["fractional seq", projection({ seq: 1.5 })],
    ["unsafe seq", projection({ seq: Number.MAX_SAFE_INTEGER + 1 })],
    ["string seq", projection({ seq: "7" })],
    ["negative publishedAt", projection({ publishedAt: -1 })],
    ["NaN publishedAt", projection({ publishedAt: Number.NaN })],
    ["infinite validUntil", projection({ validUntil: Number.POSITIVE_INFINITY })],
    ["empty capabilities", projection({ capabilities: [] })],
    ["non-string capability", projection({ capabilities: [1] })],
    ["hasDispatchableWork string", projection({ hasDispatchableWork: "true" })],
    ["hasDispatchableWork number", projection({ hasDispatchableWork: 1 })],
    ["emptyIds not array", projection({ emptyIds: "R1" })],
    ["emptyIds non-string", projection({ emptyIds: ["R1", 1] })],
    ["emptyIds nested", projection({ emptyIds: [["R1"]] })],
    ["emptyWakeEligible string", projection({ emptyWakeEligible: "true" })],
    ["fingerprint number", projection({ fingerprint: 9 })],
    ["fingerprint object", projection({ fingerprint: {} })],
  ];
  for (const [name, value] of badValues) {
    const read = readRequirementWakeProjection(meta(value), NOW);
    assert.notEqual(read.status, "valid", `${name} must be rejected`);
    assert.equal(read.workReady, false, name);
    assert.equal(parseRequirementWakeProjection(value, NOW), null, name);
  }
  // Missing metadata / wrong own key / inherited only are all unavailable.
  assert.equal(readRequirementWakeProjection(null, NOW).status, "missing");
  assert.equal(readRequirementWakeProjection(undefined, NOW).status, "missing");
  assert.equal(readRequirementWakeProjection({}, NOW).status, "missing");
  const inherited = Object.create(meta(projection()));
  assert.equal(readRequirementWakeProjection(inherited, NOW).status, "missing", "inherited projection key is never read");
});

test("R124 contract: malicious getters, proxies, prototypes, cycles, symbols, sparse arrays and exotic values never throw or leak through", () => {
  let getterCalls = 0;
  const throwingGetter = {};
  Object.defineProperty(throwingGetter, REQUIREMENT_WAKE_PROJECTION_METADATA_KEY, {
    enumerable: true,
    get() { getterCalls += 1; throw new Error("secret path C:\\Users\\alice\\token"); },
  });
  assert.doesNotThrow(() => readRequirementWakeProjection(throwingGetter, NOW));
  assert.equal(getterCalls, 0, "the metadata key is read via an own data descriptor, never invoking a getter");
  assert.equal(readRequirementWakeProjection(throwingGetter, NOW).status, "missing");

  const valueGetter = {};
  Object.defineProperty(valueGetter, "instanceId", { enumerable: true, get() { getterCalls += 1; return "sw-instance-1"; } });
  assert.equal(readRequirementWakeProjection(meta(valueGetter), NOW).status, "invalid");
  assert.equal(getterCalls, 0, "nested getters are rejected before invocation");

  const throwingProxy = new Proxy({}, {
    getPrototypeOf() { throw new Error("boom-proto"); },
    ownKeys() { throw new Error("boom-keys"); },
    getOwnPropertyDescriptor() { throw new Error("boom-desc"); },
    get() { throw new Error("boom-get"); },
  });
  assert.doesNotThrow(() => readRequirementWakeProjection(meta(throwingProxy), NOW));
  assert.equal(readRequirementWakeProjection(meta(throwingProxy), NOW).status, "invalid");
  assert.doesNotThrow(() => readRequirementWakeProjection(throwingProxy, NOW));
  assert.equal(readRequirementWakeProjection(throwingProxy, NOW).status, "missing");

  class EvilProjection { constructor() { Object.assign(this, projection()); } }
  assert.equal(readRequirementWakeProjection(meta(new EvilProjection()), NOW).status, "invalid", "class instance prototype rejected");
  assert.equal(readRequirementWakeProjection(meta(new Date()), NOW).status, "invalid");
  assert.equal(readRequirementWakeProjection(meta(new Map()), NOW).status, "invalid");
  assert.equal(readRequirementWakeProjection(meta(new Set()), NOW).status, "invalid");
  assert.equal(readRequirementWakeProjection(meta(/re/), NOW).status, "invalid");

  const cycle = projection();
  cycle.self = cycle;
  assert.equal(readRequirementWakeProjection(meta(cycle), NOW).status, "invalid", "extra cyclic key is rejected without recursion overflow");
  const arrayCycle = projection({ emptyIds: [] });
  arrayCycle.emptyIds.push(arrayCycle.emptyIds);
  assert.equal(readRequirementWakeProjection(meta(arrayCycle), NOW).status, "invalid");

  const sym = projection();
  sym[Symbol("hidden")] = 1;
  assert.equal(readRequirementWakeProjection(meta(sym), NOW).status, "invalid", "symbol keys rejected");
  const nonEnum = projection();
  Object.defineProperty(nonEnum, "hidden", { value: 1, enumerable: false });
  assert.equal(readRequirementWakeProjection(meta(nonEnum), NOW).status, "invalid", "non-enumerable own property rejected");

  const sparse = [];
  sparse.length = 1;
  assert.equal(readRequirementWakeProjection(meta(projection({ emptyIds: sparse })), NOW).status, "invalid", "sparse array hole rejected");
  const extraArray = [];
  extraArray.extra = "x";
  assert.equal(readRequirementWakeProjection(meta(projection({ emptyIds: extraArray })), NOW).status, "invalid", "array with extra own property rejected");
  const wrongProtoArray = [];
  Object.setPrototypeOf(wrongProtoArray, {});
  assert.equal(readRequirementWakeProjection(meta(projection({ emptyIds: wrongProtoArray })), NOW).status, "invalid");

  const withProtoKey = JSON.parse(`{"schema":"${REQUIREMENT_WAKE_PROJECTION_SCHEMA}","instanceId":"sw-instance-1","seq":7,"publishedAt":${NOW - 10_000},"validUntil":${NOW + 1000},"capabilities":["requirement_wake_projection"],"hasDispatchableWork":true,"emptyIds":["R1"],"emptyWakeEligible":true,"fingerprint":"fp","__proto__":{"polluted":true}}`);
  assert.equal(readRequirementWakeProjection(meta(withProtoKey), NOW).status, "invalid", "own __proto__ key is an extra forged field");
  assert.equal({}.polluted, undefined);

  const exotic = [
    projection({ instanceId: undefined }), projection({ capabilities: [undefined] }), projection({ emptyIds: [1n] }),
    projection({ seq: BigInt(1) }), projection({ publishedAt: () => NOW }), projection({ emptyIds: [Number.NaN] }),
    projection({ emptyIds: [Number.POSITIVE_INFINITY] }),
  ];
  for (const value of exotic) {
    assert.equal(readRequirementWakeProjection(meta(value), NOW).status, "invalid");
  }
  // toJSON is an own function => rejected before JSON serialization could invoke it.
  let toJsonCalls = 0;
  const toJson = projection({ toJSON() { toJsonCalls += 1; return projection(); } });
  assert.equal(readRequirementWakeProjection(meta(toJson), NOW).status, "invalid");
  assert.equal(toJsonCalls, 0);

  // Null-prototype containers are valid plain object containers; normalized output is a normal object.
  const nullProtoMeta = Object.assign(Object.create(null), meta(projection()));
  assert.equal(readSafeOwnDataProperty(nullProtoMeta, REQUIREMENT_WAKE_PROJECTION_METADATA_KEY).schema, REQUIREMENT_WAKE_PROJECTION_SCHEMA);
  assert.equal(readRequirementWakeProjection(nullProtoMeta, NOW).status, "valid");
  const normalized = normalizeStrictPlainJsonObject(nullProtoMeta);
  assert.equal(Object.getPrototypeOf(normalized), Object.prototype);
  assert.equal(normalizeStrictPlainJsonObject(new Date()), null);
  assert.equal(normalizeStrictPlainJsonObject(JSON.parse('{"a":1,"b":{"c":[true,null]}}')).b.c[0], true);
});

function referenceSwLeaseActive(raw, expectedAgentId, now) {
  // Mirrors session-workbench R126 readRequirementWakeLease acceptance rules (independent oracle).
  if (!raw || typeof raw !== "object") return { active: false, reason: "missing" };
  const keys = Object.keys(raw).sort();
  const expected = ["agentId", "capabilities", "heartbeatAt", "instanceId", "leaseUntil", "producer", "schema", "seq", "ttlMs"].sort();
  if (JSON.stringify(keys) !== JSON.stringify(expected)) return { active: false, reason: "fields" };
  if (raw.schema !== REQUIREMENT_WAKE_LEASE_SCHEMA) return { active: false, reason: "schema" };
  if (raw.producer !== REQUIREMENT_WAKE_LEASE_PRODUCER) return { active: false, reason: "producer" };
  if (raw.agentId !== expectedAgentId) return { active: false, reason: "agent_id" };
  if (!Array.isArray(raw.capabilities) || !raw.capabilities.includes("suppress_empty_requirements")) return { active: false, reason: "capabilities" };
  if (!Number.isInteger(raw.ttlMs) || raw.ttlMs <= 0 || raw.ttlMs > 300000) return { active: false, reason: "ttl_ms" };
  if (!Number.isFinite(raw.heartbeatAt) || raw.heartbeatAt < 0) return { active: false, reason: "heartbeat_at" };
  if (!Number.isFinite(raw.leaseUntil) || raw.leaseUntil <= raw.heartbeatAt || raw.leaseUntil > raw.heartbeatAt + raw.ttlMs) return { active: false, reason: "lease_until" };
  if (raw.heartbeatAt > now + 5000) return { active: false, reason: "future" };
  if (now >= raw.leaseUntil) return { active: false, reason: "expired" };
  if (!Number.isSafeInteger(raw.seq) || raw.seq < 0) return { active: false, reason: "seq" };
  return { active: true, lease: raw };
}

test("R124 lease: builder emits exactly the R126-aligned object, ttl <= 300000, leaseUntil = heartbeatAt + ttlMs and monotonic seq", () => {
  const lease = buildRequirementWakeLease({ instanceId: "cho-instance-1", agentId: "ctrl-a", heartbeatAt: NOW, seq: 1 });
  assert.deepEqual(Object.keys(lease).sort(), ["agentId", "capabilities", "heartbeatAt", "instanceId", "leaseUntil", "producer", "schema", "seq", "ttlMs"].sort());
  assert.equal(lease.schema, REQUIREMENT_WAKE_LEASE_SCHEMA);
  assert.equal(lease.producer, "cross-host-orchestrator");
  assert.equal(lease.instanceId, "cho-instance-1");
  assert.equal(lease.agentId, "ctrl-a");
  assert.deepEqual(lease.capabilities, ["suppress_empty_requirements"]);
  assert.equal(lease.heartbeatAt, NOW);
  assert.equal(lease.ttlMs, DEFAULT_REQUIREMENT_WAKE_LEASE_TTL_MS);
  assert.ok(lease.ttlMs <= 300_000);
  assert.equal(lease.leaseUntil, lease.heartbeatAt + lease.ttlMs);
  assert.equal(lease.seq, 1);
  assert.equal(referenceSwLeaseActive(lease, "ctrl-a", NOW).active, true);
  assert.equal(referenceSwLeaseActive(lease, "ctrl-a", lease.leaseUntil - 1).active, true);
  assert.equal(referenceSwLeaseActive(lease, "ctrl-a", lease.leaseUntil).active, false, "SW treats now >= leaseUntil as expired");
  const json = JSON.parse(JSON.stringify(lease));
  assert.deepEqual(json, lease, "lease must be pure JSON");

  const max = buildRequirementWakeLease({ instanceId: "cho-instance-1", agentId: "ctrl-a", now: NOW, seq: 2, ttlMs: 300_000 });
  assert.equal(max.heartbeatAt, NOW);
  assert.equal(max.ttlMs, 300_000);
  assert.equal(max.leaseUntil, NOW + 300_000);
  assert.equal(referenceSwLeaseActive(max, "ctrl-a", NOW).active, true);

  assert.throws(() => buildRequirementWakeLease({ instanceId: "i", agentId: "a", heartbeatAt: NOW, seq: 1, ttlMs: 300_001 }), /ttl/i);
  assert.throws(() => buildRequirementWakeLease({ instanceId: "i", agentId: "a", heartbeatAt: NOW, seq: 1, ttlMs: 0 }), /ttl/i);
  assert.throws(() => buildRequirementWakeLease({ instanceId: "i", agentId: "a", heartbeatAt: NOW, seq: 1, ttlMs: 1.5 }), /ttl/i);
  assert.throws(() => buildRequirementWakeLease({ instanceId: "", agentId: "a", heartbeatAt: NOW, seq: 1 }), /instance/i);
  assert.throws(() => buildRequirementWakeLease({ instanceId: "i", agentId: "", heartbeatAt: NOW, seq: 1 }), /agent/i);
  assert.throws(() => buildRequirementWakeLease({ instanceId: "i", agentId: "a", heartbeatAt: NOW, seq: 0 }), /seq/i);
  assert.throws(() => buildRequirementWakeLease({ instanceId: "i", agentId: "a", heartbeatAt: Number.NaN, seq: 1 }), /heartbeat|time|now/i);
});

test("R124 lease: reader validates schema/producer/agent/capabilities/ttl/until/future/expired/seq strictly", () => {
  const lease = buildRequirementWakeLease({ instanceId: "cho-instance-1", agentId: "ctrl-a", heartbeatAt: NOW, seq: 3 });
  assert.equal(readRequirementWakeLeaseValue(lease, "ctrl-a", NOW).active, true);
  assert.equal(readRequirementWakeLeaseValue(lease, "ctrl-b", NOW).active, false);
  assert.equal(readRequirementWakeLeaseValue({ ...lease, schema: "x/v2" }, "ctrl-a", NOW).active, false);
  assert.equal(readRequirementWakeLeaseValue({ ...lease, producer: "evil" }, "ctrl-a", NOW).active, false);
  assert.equal(readRequirementWakeLeaseValue({ ...lease, capabilities: ["other"] }, "ctrl-a", NOW).active, false);
  assert.equal(readRequirementWakeLeaseValue({ ...lease, ttlMs: 300_001 }, "ctrl-a", NOW).active, false);
  assert.equal(readRequirementWakeLeaseValue({ ...lease, leaseUntil: lease.leaseUntil + 1 }, "ctrl-a", NOW).active, false);
  assert.equal(readRequirementWakeLeaseValue({ ...lease, heartbeatAt: NOW + 5001, leaseUntil: NOW + 5001 + lease.ttlMs }, "ctrl-a", NOW).active, false);
  assert.equal(readRequirementWakeLeaseValue(lease, "ctrl-a", lease.leaseUntil).active, false);
  assert.equal(readRequirementWakeLeaseValue({ ...lease, seq: -1 }, "ctrl-a", NOW).active, false);
  assert.equal(readRequirementWakeLeaseValue({ ...lease, extra: true }, "ctrl-a", NOW).active, false);
  const wrapped = { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: lease, other: { keep: 1 } };
  assert.equal(readRequirementWakeLease(wrapped, "ctrl-a", NOW).active, true);
  assert.equal(readRequirementWakeLease({}, "ctrl-a", NOW).active, false);
  const getterMeta = {};
  Object.defineProperty(getterMeta, REQUIREMENT_WAKE_LEASE_METADATA_KEY, { enumerable: true, get() { throw new Error("boom"); } });
  assert.equal(readRequirementWakeLease(getterMeta, "ctrl-a", NOW).active, false);
});

function createFakeMetadataStore() {
  const store = new Map();
  const writes = [];
  return {
    seed(agentId, metadata) { store.set(agentId, structuredClone(metadata)); },
    get(agentId) { return store.get(agentId); },
    writes,
    async write(agentId, patch) {
      writes.push({ agentId, patch: structuredClone(patch), at: writes.length });
      const current = store.get(agentId) ?? {};
      const next = { ...current };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete next[key];
        else next[key] = structuredClone(value);
      }
      store.set(agentId, next);
    },
  };
}

test("R124 SW lease coordinator: top-level-key-only writes, half-TTL renewal cadence, monotonic seq, cleanup and failure backoff", async () => {
  const store = createFakeMetadataStore();
  const otherKeys = {
    "session-workbench-goal": { version: 3, status: "active" },
    "session-workbench-choices": { cards: [{ id: "card-1" }] },
    "session-workbench-requirement-wake": projection(),
    "some.other.plugin": { keep: true },
  };
  store.seed("ctrl-a", otherKeys);
  let now = NOW;
  const coordinator = createRequirementWakeLeaseCoordinator({
    instanceId: "cho-instance-fixed",
    now: () => now,
    writeMetadata: (agentId, patch) => store.write(agentId, patch),
    log: () => {},
    logError: () => {},
  });

  await coordinator.sync([{ agentId: "ctrl-a", status: "active" }]);
  assert.equal(store.writes.length, 1);
  assert.deepEqual(Object.keys(store.writes[0].patch), [REQUIREMENT_WAKE_LEASE_METADATA_KEY], "only the exclusive lease top-level key is patched");
  const first = store.get("ctrl-a")[REQUIREMENT_WAKE_LEASE_METADATA_KEY];
  assert.equal(first.schema, REQUIREMENT_WAKE_LEASE_SCHEMA);
  assert.equal(first.producer, "cross-host-orchestrator");
  assert.equal(first.instanceId, "cho-instance-fixed");
  assert.equal(first.agentId, "ctrl-a");
  assert.equal(first.heartbeatAt, NOW);
  assert.equal(first.ttlMs, 180_000);
  assert.equal(first.leaseUntil, NOW + 180_000);
  assert.equal(first.seq, 1);
  assert.equal(referenceSwLeaseActive(first, "ctrl-a", now).active, true);
  for (const [key, value] of Object.entries(otherKeys)) {
    assert.deepEqual(store.get("ctrl-a")[key], value, `${key} must stay byte-identical`);
  }
  assert.equal(coordinator.nextDueAt(), NOW + 90_000, "next renewal is due only after half TTL");

  // Before half TTL: repeated evaluations/turns never rewrite metadata.
  for (const at of [NOW + 1_000, NOW + 30_000, NOW + 89_999]) {
    now = at;
    await coordinator.sync([{ agentId: "ctrl-a", status: "active" }]);
    assert.equal(store.writes.length, 1, `no write before half TTL at +${at - NOW}ms`);
  }
  // Exactly at half TTL: one renewal, seq monotonic +1, heartbeat = now, leaseUntil = now + ttlMs.
  now = NOW + 90_000;
  await coordinator.sync([{ agentId: "ctrl-a", status: "active" }]);
  assert.equal(store.writes.length, 2);
  const second = store.get("ctrl-a")[REQUIREMENT_WAKE_LEASE_METADATA_KEY];
  assert.equal(second.seq, 2);
  assert.equal(second.heartbeatAt, NOW + 90_000);
  assert.equal(second.leaseUntil, NOW + 90_000 + 180_000);
  assert.equal(second.ttlMs, 180_000);
  assert.ok(second.leaseUntil <= second.heartbeatAt + second.ttlMs);
  assert.equal(coordinator.nextDueAt(), NOW + 180_000);
  // No write immediately after renewal.
  now += 1_000;
  await coordinator.sync([{ agentId: "ctrl-a", status: "active" }]);
  assert.equal(store.writes.length, 2);

  // Unknown (transient refresh failure) keeps the lease and does not write/cleanup.
  now += 10_000;
  await coordinator.sync([{ agentId: "ctrl-a", status: "unknown" }]);
  assert.equal(store.writes.length, 2);
  assert.ok(store.get("ctrl-a")[REQUIREMENT_WAKE_LEASE_METADATA_KEY]);

  // Ineligible -> active cleanup deleting only this key; other keys survive.
  await coordinator.sync([{ agentId: "ctrl-a", status: "inactive" }]);
  assert.equal(store.writes.length, 3);
  assert.deepEqual(store.writes[2].patch, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: null });
  assert.equal(Object.prototype.hasOwnProperty.call(store.get("ctrl-a"), REQUIREMENT_WAKE_LEASE_METADATA_KEY), false);
  for (const [key, value] of Object.entries(otherKeys)) {
    assert.deepEqual(store.get("ctrl-a")[key], value, `${key} survives cleanup`);
  }
  // Repeated sync while inactive never writes null again.
  await coordinator.sync([{ agentId: "ctrl-a", status: "inactive" }]);
  assert.equal(store.writes.length, 3);

  // Re-eligible later: seq stays monotonic across cleanup cycles.
  await coordinator.sync([{ agentId: "ctrl-a", status: "active" }]);
  const third = store.get("ctrl-a")[REQUIREMENT_WAKE_LEASE_METADATA_KEY];
  assert.equal(third.seq, 3);
  assert.equal(third.heartbeatAt, now);

  // Failure is bounded/sanitized and retried only after retry delay, never hot-looping.
  let failNext = 1;
  const logs = { log: [], error: [] };
  const failing = createRequirementWakeLeaseCoordinator({
    instanceId: "cho-instance-fail",
    now: () => now,
    writeMetadata: async () => { if (failNext > 0) { failNext -= 1; throw new Error("metadata write denied at C:\\Users\\alice\\private\\token.txt"); } },
    log: (line) => logs.log.push(line),
    logError: (line) => logs.error.push(line),
    retryDelayMs: 20_000,
  });
  await failing.sync([{ agentId: "ctrl-b", status: "active" }]);
  assert.equal(logs.error.length, 1);
  assert.doesNotMatch(logs.error[0], /alice|private|token\.txt/);
  assert.equal(failing.getLeaseRecord("ctrl-b"), undefined);
  assert.ok(failing.nextDueAt() !== null && failing.nextDueAt() <= now + 20_000, "failed write is retried at bounded retry delay");
  now += 5_000;
  await failing.sync([{ agentId: "ctrl-b", status: "active" }]);
  assert.equal(logs.error.length, 1, "no retry before retryDelay");
  now += 15_000;
  await failing.sync([{ agentId: "ctrl-b", status: "active" }]);
  assert.equal(logs.error.length, 1, "second attempt succeeds");
  assert.equal(failing.getLeaseRecord("ctrl-b").seq, 2, "seq increments per attempt, remaining monotonic");

  // releaseAll and dispose cleanup all active leases.
  const store2 = createFakeMetadataStore();
  store2.seed("ctrl-c", { keep: 1 });
  store2.seed("ctrl-d", { keep: 2 });
  const multi = createRequirementWakeLeaseCoordinator({
    instanceId: "cho-instance-multi", now: () => now, writeMetadata: (id, patch) => store2.write(id, patch), log: () => {}, logError: () => {},
  });
  await multi.sync([{ agentId: "ctrl-c", status: "active" }, { agentId: "ctrl-d", status: "active" }]);
  assert.equal(store2.writes.length, 2);
  multi.dispose();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store2.writes.length, 4, "dispose schedules cleanup for every active lease");
  assert.equal(Object.prototype.hasOwnProperty.call(store2.get("ctrl-c"), REQUIREMENT_WAKE_LEASE_METADATA_KEY), false);
  assert.equal(Object.prototype.hasOwnProperty.call(store2.get("ctrl-d"), REQUIREMENT_WAKE_LEASE_METADATA_KEY), false);
  assert.deepEqual(store2.get("ctrl-c"), { keep: 1 });
  assert.deepEqual(store2.get("ctrl-d"), { keep: 2 });
});
