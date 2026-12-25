import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REQUIREMENT_WAKE_PROJECTION_METADATA_KEY,
  REQUIREMENT_WAKE_PROJECTION_SCHEMA,
  REQUIREMENT_WAKE_PROJECTION_CAPABILITIES,
} from "../shared/requirement-wake.ts";
import {
  DEFAULT_SINGLE_STEP_WAKE_LEASE_MS,
  WAKE_IDLE_BACKOFF_SCHEDULE_MS,
  WAKE_IDLE_MAX_CONSECUTIVE_SPINS,
  createElasticWakeState,
  cloneElasticWakeState,
  evaluateWakeController,
  evaluateWakeControllers,
  analyzeWakeTargets,
  planElasticWake,
  grantWakeLease,
  releaseWakeLease,
  recordIdleSpin,
  clearControllerWakeProgress,
} from "../server/elastic-wake.ts";

const NOW = 1_800_000_000_000;

function hostEval(serverId, overrides = {}) {
  return {
    serverId,
    label: overrides.label ?? serverId.toUpperCase(),
    online: true,
    reachable: true,
    runningCount: overrides.runningCount ?? 0,
    truncated: false,
    elasticState: "open",
    telemetryStatus: "valid",
    taskWeight: "heavy",
    admitted: true,
    eligible: true,
    capacityAdmitted: true,
    rank: 1,
    reason: "可承接(净余6.4核/24.0GB)",
    ...overrides,
  };
}

function snapshotOf(evaluations, extra = {}) {
  const admitted = evaluations.filter((h) => h.admitted === true);
  return {
    generatedAt: new Date(NOW).toISOString(),
    source: "live",
    hosts: evaluations,
    recommendedTargets: admitted.map((h) => ({ label: h.label, serverId: h.serverId, runningCount: h.runningCount ?? 0 })),
    recommendedOrder: admitted,
    dispatchOrder: admitted,
    elasticSchedule: { now: NOW, taskWeight: "heavy", requireLocal: false, hosts: evaluations, recommendedOrder: admitted, order: admitted, recommended: admitted, recommendedServerIds: admitted.map((h) => h.serverId), reasonCodes: {}, summary: "[弹性调度]" },
    warnings: [],
    ...extra,
  };
}

function proj(overrides = {}) {
  return {
    schema: REQUIREMENT_WAKE_PROJECTION_SCHEMA,
    instanceId: "sw-1",
    seq: 1,
    publishedAt: NOW - 1000,
    validUntil: NOW + 800_000,
    capabilities: [...REQUIREMENT_WAKE_PROJECTION_CAPABILITIES],
    hasDispatchableWork: true,
    emptyIds: ["R124"],
    emptyWakeEligible: true,
    fingerprint: "fp-r124",
    ...overrides,
  };
}

function controller(agentId, overrides = {}) {
  const value = overrides.projection === undefined ? proj(overrides.projectionOverrides ?? {}) : overrides.projection;
  return {
    agentId,
    verified: true,
    tracked: true,
    running: false,
    settled: true,
    paused: false,
    hasPendingUserMessage: false,
    metadata: overrides.metadata !== undefined ? overrides.metadata : { [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: value },
    ...overrides,
  };
}

function planInput(overrides = {}) {
  const controllers = overrides.controllers ?? [controller("ctrl-a"), controller("ctrl-b")];
  return {
    now: overrides.now ?? NOW,
    snapshot: "snapshot" in overrides ? overrides.snapshot : snapshotOf([hostEval("srv-home")]),
    controllers,
    rotation: overrides.rotation ?? controllers.map((c) => c.agentId),
    state: overrides.state ?? createElasticWakeState(),
    leaseTtlMs: overrides.leaseTtlMs,
  };
}

test("R124 wake pure: single-step lease default is in the required 45s~60s range and state is deterministic/immutable", () => {
  assert.ok(DEFAULT_SINGLE_STEP_WAKE_LEASE_MS >= 45_000 && DEFAULT_SINGLE_STEP_WAKE_LEASE_MS <= 60_000, `lease ttl ${DEFAULT_SINGLE_STEP_WAKE_LEASE_MS} must be 45s~60s`);
  const input = planInput({ controllers: [controller("ctrl-a"), controller("ctrl-b"), controller("ctrl-c")] });
  const frozen = JSON.stringify(input);
  const first = planElasticWake(input);
  const second = planElasticWake(input);
  assert.deepEqual(first, second, "pure planner must be deterministic");
  assert.equal(JSON.stringify(input), frozen, "planner must never mutate its input");
  assert.notEqual(first.state, input.state);
  const clone = cloneElasticWakeState(first.state);
  assert.deepEqual(clone, first.state);
  clone.grantSeq = 999;
  assert.notEqual(first.state.grantSeq, 999, "clone is detached");
  assert.deepEqual(createElasticWakeState(), { lease: null, grantSeq: 0, lastGrantedSeq: {}, idle: {}, probeGate: null });
});

test("R124 wake pure: target analysis trusts only real admitted===true engine verdicts, not runningCount or legacy fields", () => {
  const open = hostEval("srv-open");
  const degraded = hostEval("srv-degraded", { elasticState: "degraded", telemetryStatus: "unavailable", reason: "未装采集降级(0在跑可接1路)" });
  const paused = hostEval("srv-paused", { elasticState: "paused", admitted: false, eligible: false, rank: null, reason: "勿扰中" });
  const backoff = hostEval("srv-backoff", { elasticState: "backing_off", admitted: false, eligible: false, rank: null, backoffUntil: NOW + 45_000, reason: "退避中(429,剩45s)" });
  const half = hostEval("srv-half", { elasticState: "half_open", backoffUntil: NOW, reason: "半开试探(净余6.4核/24.0GB)" });
  const summary = analyzeWakeTargets(snapshotOf([paused, backoff, open, degraded, half]), NOW);
  assert.deepEqual(summary.admitted.map((h) => h.serverId), ["srv-open", "srv-degraded", "srv-half"]);
  assert.deepEqual(summary.normal.map((h) => h.serverId), ["srv-open", "srv-degraded"]);
  assert.deepEqual(summary.halfOpen.map((h) => h.serverId), ["srv-half"]);
  assert.deepEqual(summary.paused.map((h) => h.serverId), ["srv-paused"]);
  assert.deepEqual(summary.backingOff.map((h) => h.serverId), ["srv-backoff"]);
  assert.equal(summary.nextBackoffAt, NOW + 45_000);
  assert.equal(summary.allCandidatesBlockedByPauseOrBackoff, false);

  // A host that only looks idle by runningCount but the engine says full/cruise/warming is not admitted.
  const fullIdle = hostEval("srv-full-idle", { elasticState: "full", admitted: false, eligible: false, runningCount: 0, reason: "饱和中(CPU 90%)" });
  const warm = hostEval("srv-warm", { elasticState: "warming", admitted: false, eligible: false, runningCount: 0, reason: "观察中(剩45s)" });
  const none = analyzeWakeTargets(snapshotOf([fullIdle, warm, paused]), NOW);
  assert.equal(none.admitted.length, 0);
  assert.equal(none.allCandidatesBlockedByPauseOrBackoff, false, "full/warming are not paused/backing_off");
  const onlyPaused = analyzeWakeTargets(snapshotOf([paused]), NOW);
  assert.equal(onlyPaused.allCandidatesBlockedByPauseOrBackoff, true);
  const onlyBackoff = analyzeWakeTargets(snapshotOf([backoff]), NOW);
  assert.equal(onlyBackoff.allCandidatesBlockedByPauseOrBackoff, true);
  // Error snapshots never admit stale hosts.
  assert.equal(analyzeWakeTargets(snapshotOf([open], { error: "读取失败" }), NOW).admitted.length, 0);
  assert.equal(analyzeWakeTargets(null, NOW).admitted.length, 0);
});

test("R124 wake pure: controller gate requires verified settled non-paused controller without pending user message, valid projection, true work and SW empty-wake eligibility", () => {
  const eligible = evaluateWakeController(controller("ctrl-ok"), NOW);
  assert.equal(eligible.eligible, true);
  assert.equal(eligible.work, true);
  assert.equal(eligible.workKey, "fp-r124");
  assert.equal(eligible.projectionStatus, "valid");
  assert.equal(eligible.reason, "eligible");

  const cases = [
    ["not_tracked", controller("c", { tracked: false })],
    ["not_verified", controller("c", { verified: false })],
    ["running", controller("c", { running: true })],
    ["not_settled", controller("c", { settled: false })],
    ["paused", controller("c", { paused: true })],
    ["pending_user_message", controller("c", { hasPendingUserMessage: true })],
    ["archived", controller("c", { archived: true })],
    ["metadata_unavailable", controller("c", { metadataUnavailable: true, metadata: undefined })],
    ["projection_missing", controller("c", { metadata: {} })],
    ["projection_missing", controller("c", { metadata: null })],
    ["projection_invalid", controller("c", { metadata: { [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: proj({ schema: "v2" }) } })],
    ["projection_expired", controller("c", { projection: proj({ publishedAt: NOW - 900_001, validUntil: NOW - 1 }) })],
    ["projection_future", controller("c", { projection: proj({ publishedAt: NOW + 6000, validUntil: NOW + 906_000 }) })],
    ["work_unknown", controller("c", { projection: proj({ hasDispatchableWork: null }) })],
    ["no_dispatchable_work", controller("c", { projection: proj({ hasDispatchableWork: false }) })],
    ["empty_ids_missing", controller("c", { projection: proj({ emptyIds: [] }) })],
    ["sw_wake_not_eligible", controller("c", { projection: proj({ emptyWakeEligible: false }) })],
  ];
  for (const [reason, input] of cases) {
    const result = evaluateWakeController(input, NOW);
    assert.equal(result.eligible, false, `${reason}: ${JSON.stringify(input).slice(0, 120)}`);
    assert.equal(result.reason, reason);
    assert.notEqual(reason === "eligible", true);
  }
  // Work can be factually true even while SW's own wake gates say not eligible; it just must not wake.
  const workButNotEligible = evaluateWakeController(controller("c", { projection: proj({ emptyWakeEligible: false }) }), NOW);
  assert.equal(workButNotEligible.work, true);
  assert.equal(workButNotEligible.eligible, false);
  // Malicious metadata never throws during classification.
  const throwingMeta = {};
  Object.defineProperty(throwingMeta, REQUIREMENT_WAKE_PROJECTION_METADATA_KEY, { enumerable: true, get() { throw new Error("boom"); } });
  assert.doesNotThrow(() => evaluateWakeController(controller("c", { metadata: throwingMeta }), NOW));
  assert.equal(evaluateWakeController(controller("c", { metadata: throwingMeta }), NOW).reason, "projection_missing");
  // Work key stays stable across SW renewals (seq/publishedAt change) and changes when facts change.
  const renewed = evaluateWakeController(controller("c", { projection: proj({ seq: 9, publishedAt: NOW + 10, validUntil: NOW + 900_010 }) }), NOW + 10);
  assert.equal(renewed.workKey, "fp-r124");
  const changed = evaluateWakeController(controller("c", { projection: proj({ fingerprint: "fp-r125", emptyIds: ["R125"] }) }), NOW);
  assert.notEqual(changed.workKey, renewed.workKey);
  assert.equal(evaluateWakeControllers([controller("a"), controller("b", { running: true })], NOW).map((c) => c.eligible).join(","), "true,false");
});

test("R124 wake pure: silent when no real admitted target; all paused/backing_off never wakes and schedules the exact 429 backoff expiry", () => {
  const controllers = [controller("ctrl-a"), controller("ctrl-b"), controller("ctrl-c")];
  const paused = hostEval("srv-p", { elasticState: "paused", admitted: false, eligible: false, rank: null });
  const onlyPaused = planElasticWake(planInput({ snapshot: snapshotOf([paused]), controllers }));
  assert.equal(onlyPaused.action, "silent");
  assert.equal(onlyPaused.candidate, null);
  assert.equal(onlyPaused.nextWakeAt, null);
  assert.match(onlyPaused.reason, /paused/);

  // Legacy session-count skew that the elastic engine rejected must never trigger the old reminder.
  const skewButRejected = [hostEval("srv-a", { elasticState: "full", admitted: false, runningCount: 0 }), hostEval("srv-b", { elasticState: "open", admitted: false, runningCount: 3, reason: "仅观测不可派" })];
  const rejected = planElasticWake(planInput({ snapshot: snapshotOf(skewButRejected), controllers }));
  assert.equal(rejected.action, "silent");
  assert.equal(rejected.candidate, null);

  const backoffAt = NOW + 45_000;
  const backoff = hostEval("srv-b", { elasticState: "backing_off", admitted: false, eligible: false, rank: null, backoffUntil: backoffAt });
  const paused2 = hostEval("srv-p2", { elasticState: "paused", admitted: false, eligible: false, rank: null });
  const allBackoff = planElasticWake(planInput({ snapshot: snapshotOf([backoff, paused2]), controllers }));
  assert.equal(allBackoff.action, "wait");
  assert.equal(allBackoff.candidate, null);
  assert.equal(allBackoff.nextWakeAt, backoffAt, "wake engine must sleep until the exact 429 backoff expiry");
  assert.match(allBackoff.reason, /paused_or_backing_off|backing_off/);

  // If a real open/degraded target is admitted alongside, wake is allowed.
  const mixed = planElasticWake(planInput({ snapshot: snapshotOf([backoff, paused2, hostEval("srv-open")]), controllers }));
  assert.equal(mixed.action, "wake");
  assert.equal(mixed.candidate.target.serverId, "srv-open");
  assert.equal(mixed.candidate.kind, "normal");
});

test("R124 wake pure: round-robin selects exactly one least-recently-granted controller and single-step lease blocks everyone until expiry", () => {
  const controllers = [controller("ctrl-a"), controller("ctrl-b"), controller("ctrl-c")];
  let state = createElasticWakeState();
  const wakeOrder = [];
  // A lease is granted after each successful wake, then advances in time only when it expires.
  for (let round = 0; round < 4; round++) {
    const plan = planElasticWake(planInput({ now: NOW + round * 61_000, controllers, state }));
    assert.equal(plan.action, "wake");
    assert.equal(plan.candidate.kind, "normal");
    wakeOrder.push(plan.candidate.agentId);
    state = grantWakeLease(plan.state, {
      agentId: plan.candidate.agentId,
      now: NOW + round * 61_000,
      ttlMs: DEFAULT_SINGLE_STEP_WAKE_LEASE_MS,
      kind: "normal",
      targetServerId: plan.candidate.target.serverId,
      baselineOwnSignature: "",
      factKey: plan.candidate.workKey,
    });
    // While the single-step lease is live, every further event/check wakes nobody.
    for (const delta of [0, 1_000, 30_000, DEFAULT_SINGLE_STEP_WAKE_LEASE_MS - 1]) {
      const blocked = planElasticWake(planInput({ now: NOW + round * 61_000 + delta, controllers, state }));
      assert.equal(blocked.action, "wait");
      assert.equal(blocked.candidate, null);
      assert.equal(blocked.reason, "single_step_lease_active");
      assert.equal(blocked.nextWakeAt, NOW + round * 61_000 + DEFAULT_SINGLE_STEP_WAKE_LEASE_MS);
    }
    // Exactly at expiry the lease is pruned by the pure planner and the next turn comes around.
    const atExpiry = planElasticWake(planInput({ now: NOW + round * 61_000 + DEFAULT_SINGLE_STEP_WAKE_LEASE_MS, controllers, state }));
    assert.equal(atExpiry.state.lease, null);
    if (round < 3) {
      assert.equal(atExpiry.action, "wake");
      // The next controller is granted via a fresh loop iteration at a time after expiry.
      // Fast-forward the loop clock to the expiry instant by rotating directly:
      wakeOrder.push("→" + atExpiry.candidate.agentId);
    }
  }
  assert.deepEqual(wakeOrder, ["ctrl-a", "→ctrl-b", "ctrl-b", "→ctrl-c", "ctrl-c", "→ctrl-a", "ctrl-a"], "strict round-robin A→B→C→A with never-granted priority");

  // Grant seq is monotonic and per-controller lastGrantedSeq updates only the chosen controller.
  let s = createElasticWakeState();
  const planA = planElasticWake(planInput({ state: s, controllers }));
  s = grantWakeLease(planA.state, { agentId: "ctrl-a", now: NOW, kind: "normal", targetServerId: "srv-home", baselineOwnSignature: "", factKey: planA.candidate.workKey });
  assert.equal(s.grantSeq, 1);
  assert.equal(s.lease.agentId, "ctrl-a");
  assert.equal(s.lease.expiresAt, NOW + DEFAULT_SINGLE_STEP_WAKE_LEASE_MS);
  assert.deepEqual(s.lastGrantedSeq, { "ctrl-a": 1 });
  // B has work false -> C is next even though B is un-granted.
  const bNoWork = controller("ctrl-b", { projection: proj({ hasDispatchableWork: false }) });
  const afterA = planElasticWake(planInput({ now: NOW + DEFAULT_SINGLE_STEP_WAKE_LEASE_MS, state: s, controllers: [controllers[0], bNoWork, controllers[2]] }));
  assert.equal(afterA.action, "wake");
  assert.equal(afterA.candidate.agentId, "ctrl-c");
  // A newly appearing never-granted controller jumps ahead of previously granted ones.
  const late = controller("ctrl-late");
  const bothGranted = { ...s, lastGrantedSeq: { "ctrl-a": 1, "ctrl-c": 2 } };
  const withLate = planElasticWake(planInput({ now: NOW + DEFAULT_SINGLE_STEP_WAKE_LEASE_MS, state: bothGranted, controllers: [controllers[0], bNoWork, controllers[2], late], rotation: ["ctrl-a", "ctrl-b", "ctrl-c", "ctrl-late"] }));
  assert.equal(withLate.candidate.agentId, "ctrl-late");
  // releaseWakeLease is pure and clears only the lease.
  const released = releaseWakeLease(s);
  assert.equal(released.lease, null);
  assert.deepEqual(released.lastGrantedSeq, s.lastGrantedSeq);
  assert.equal(s.lease.agentId, "ctrl-a", "input state not mutated");
});

test("R124 wake pure: idle spin records bounded escalating backoff, releases early, rotates to the next controller and dedupes same facts after max spins", () => {
  assert.ok(WAKE_IDLE_BACKOFF_SCHEDULE_MS.length >= 3);
  for (let i = 1; i < WAKE_IDLE_BACKOFF_SCHEDULE_MS.length; i++) assert.ok(WAKE_IDLE_BACKOFF_SCHEDULE_MS[i] >= WAKE_IDLE_BACKOFF_SCHEDULE_MS[i - 1]);
  assert.ok(WAKE_IDLE_BACKOFF_SCHEDULE_MS.every((ms) => ms > 0 && ms <= 300_000), "backoff is positive and capped");
  assert.ok(WAKE_IDLE_MAX_CONSECUTIVE_SPINS >= 2 && WAKE_IDLE_MAX_CONSECUTIVE_SPINS <= 5);
  let state = createElasticWakeState();
  let now = NOW;
  const controllers = [controller("ctrl-a"), controller("ctrl-b")];
  // Wake A.
  let plan = planElasticWake(planInput({ now, state, controllers }));
  assert.equal(plan.candidate.agentId, "ctrl-a");
  state = grantWakeLease(plan.state, { agentId: "ctrl-a", now, kind: "normal", targetServerId: "srv-home", baselineOwnSignature: "", factKey: plan.candidate.workKey });
  // A completes empty: record idle spin and release early (no waiting for the 60s lease).
  state = recordIdleSpin(state, { agentId: "ctrl-a", now: now + 1_000, factKey: plan.candidate.workKey });
  assert.equal(state.lease.agentId, "ctrl-a", "recordIdleSpin itself is pure bookkeeping; caller releases explicitly");
  state = releaseWakeLease(state);
  assert.equal(state.lease, null);
  assert.equal(state.idle["ctrl-a"].count, 1);
  assert.equal(state.idle["ctrl-a"].backoffUntil, now + 1_000 + WAKE_IDLE_BACKOFF_SCHEDULE_MS[0]);
  assert.equal(state.idle["ctrl-a"].suppressed, false);
  // Immediately at the same timestamp B is chosen; A is in backoff.
  now += 1_000;
  plan = planElasticWake(planInput({ now, state, controllers }));
  assert.equal(plan.candidate.agentId, "ctrl-b", "next waiting controller is woken immediately without waiting for lease TTL");
  state = grantWakeLease(plan.state, { agentId: "ctrl-b", now, kind: "normal", targetServerId: "srv-home", baselineOwnSignature: "", factKey: plan.candidate.workKey });
  // B also idle spins; now both are in backoff -> wait until earliest backoff.
  state = releaseWakeLease(recordIdleSpin(state, { agentId: "ctrl-b", now: now + 500, factKey: plan.candidate.workKey }));
  const waiting = planElasticWake(planInput({ now: now + 500, state, controllers }));
  assert.notEqual(waiting.action, "wake");
  assert.equal(waiting.nextWakeAt, Math.min(state.idle["ctrl-a"].backoffUntil, state.idle["ctrl-b"].backoffUntil));
  // Once A's backoff expires while B is still backing off, A is selected again.
  const atA = state.idle["ctrl-a"].backoffUntil;
  assert.ok(atA < state.idle["ctrl-b"].backoffUntil);
  plan = planElasticWake(planInput({ now: atA, state, controllers }));
  assert.equal(plan.action, "wake");
  assert.equal(plan.candidate.agentId, "ctrl-a");

  // Repeated same-fact idle spins escalate and eventually suppress until the fact changes or progress is cleared.
  let s = createElasticWakeState();
  const fact = "fp-r124";
  for (let count = 1; count <= WAKE_IDLE_MAX_CONSECUTIVE_SPINS; count++) {
    s = recordIdleSpin(s, { agentId: "ctrl-a", now: NOW + count * 1000, factKey: fact });
    assert.equal(s.idle["ctrl-a"].count, count);
    assert.equal(s.idle["ctrl-a"].suppressed, count >= WAKE_IDLE_MAX_CONSECUTIVE_SPINS);
    const expectedBackoff = WAKE_IDLE_BACKOFF_SCHEDULE_MS[Math.min(count - 1, WAKE_IDLE_BACKOFF_SCHEDULE_MS.length - 1)];
    assert.equal(s.idle["ctrl-a"].backoffUntil, NOW + count * 1000 + expectedBackoff);
  }
  const suppressed = planElasticWake(planInput({ now: s.idle["ctrl-a"].backoffUntil + 10_000_000, state: s, controllers: [controller("ctrl-a")] }));
  assert.equal(suppressed.action, "silent", "same fact stays deduped after max idle spins even long after backoff");
  // Different fact gives a fresh bounded chance.
  const freshFact = planElasticWake(planInput({ now: NOW + 3_000, state: s, controllers: [controller("ctrl-a", { projection: proj({ fingerprint: "fp-new", emptyIds: ["R125"] }) })] }));
  assert.equal(freshFact.action, "wake");
  assert.equal(freshFact.candidate.workKey, "fp-new");
  assert.equal(freshFact.state.idle["ctrl-a"], undefined, "stale idle record for a changed fact is pruned");
  // Real non-reminder progress clears the backoff immediately.
  const cleared = clearControllerWakeProgress(s, "ctrl-a");
  assert.equal(cleared.idle["ctrl-a"], undefined);
  assert.equal(planElasticWake(planInput({ now: NOW + 1_000, state: cleared, controllers: [controller("ctrl-a")] })).action, "wake");
  // Send-failure block is respected but does not consume idle strikes.
  const blocked = planElasticWake(planInput({ now: NOW, controllers: [controller("ctrl-a", { blockedUntil: NOW + 5_000 })] }));
  assert.notEqual(blocked.action, "wake");
  assert.equal(blocked.nextWakeAt, NOW + 5_000);
  assert.equal(planElasticWake(planInput({ now: NOW + 5_000, controllers: [controller("ctrl-a", { blockedUntil: NOW + 5_000 })] })).action, "wake");
});

test("R124 wake pure: half-open probe allows exactly one controller wake per backoff cycle, never two even with more waiting", () => {
  const controllers = [controller("ctrl-a"), controller("ctrl-b"), controller("ctrl-c")];
  const half = hostEval("srv-half", { elasticState: "half_open", backoffUntil: NOW, reason: "半开试探(净余6.4核/24.0GB)" });
  let plan = planElasticWake(planInput({ snapshot: snapshotOf([half]), controllers }));
  assert.equal(plan.action, "wake");
  assert.equal(plan.candidate.kind, "half_open_probe");
  assert.equal(plan.candidate.agentId, "ctrl-a");
  assert.equal(plan.candidate.probeCycleKey, String(NOW));
  let state = grantWakeLease(plan.state, { agentId: "ctrl-a", now: NOW, kind: "half_open_probe", targetServerId: "srv-half", baselineOwnSignature: "", factKey: plan.candidate.workKey, probeCycleKey: plan.candidate.probeCycleKey });
  assert.deepEqual(state.probeGate, { serverId: "srv-half", cycleKey: String(NOW), grantedAt: NOW });
  // Even if A's lease were released early (e.g. idle spin quickly), the probe gate suppresses any second controller.
  const releasedEarly = releaseWakeLease(recordIdleSpin(state, { agentId: "ctrl-a", now: NOW + 1000, factKey: plan.candidate.workKey }));
  const second = planElasticWake(planInput({ now: NOW + 1000, snapshot: snapshotOf([half]), state: releasedEarly, controllers }));
  assert.equal(second.action, "silent");
  assert.equal(second.candidate, null);
  assert.equal(second.reason, "half_open_probe_already_woken");
  // Also blocked while the probe lease is active.
  const leased = planElasticWake(planInput({ now: NOW + 1000, snapshot: snapshotOf([half]), state, controllers }));
  assert.equal(leased.action, "wait");
  // Re-entering a NEW backoff epoch (new backoffUntil) clears the old gate and allows one fresh probe.
  const newHalf = hostEval("srv-half", { elasticState: "half_open", backoffUntil: NOW + 90_000 });
  const nextCycle = planElasticWake(planInput({ now: NOW + 90_000, snapshot: snapshotOf([newHalf]), state: releasedEarly, controllers }));
  assert.equal(nextCycle.action, "wake");
  assert.equal(nextCycle.candidate.kind, "half_open_probe");
  assert.equal(nextCycle.candidate.agentId, "ctrl-b", "rotation continues; gate cleared because it was a new half-open epoch");
  // Leaving half_open for healthy open clears the gate and normal wakes resume.
  const recovered = planElasticWake(planInput({ now: NOW + 20_000, snapshot: snapshotOf([hostEval("srv-half", { elasticState: "open" })]), state: releasedEarly, controllers }));
  assert.equal(recovered.action, "wake");
  assert.equal(recovered.candidate.kind, "normal");
  assert.equal(recovered.state.probeGate, null);
  // With a healthy open target present, normal wake is preferred and no probe gate is consumed.
  const mixed = planElasticWake(planInput({ snapshot: snapshotOf([half, hostEval("srv-open")]), controllers }));
  assert.equal(mixed.candidate.kind, "normal");
  assert.equal(mixed.candidate.target.serverId, "srv-open");
  assert.equal(mixed.state.probeGate, null);
  // All paused -> silent, no probe opportunity.
  const paused = planElasticWake(planInput({ snapshot: snapshotOf([hostEval("srv-p", { elasticState: "paused", admitted: false })]), controllers }));
  assert.equal(paused.action, "silent");
  // 429 backoff not yet expired (backing_off) -> silent, next wake at exact deadline.
  const backing = planElasticWake(planInput({ snapshot: snapshotOf([hostEval("srv-b", { elasticState: "backing_off", admitted: false, backoffUntil: NOW + 45_000 })]), controllers }));
  assert.equal(backing.candidate, null);
  assert.equal(backing.nextWakeAt, NOW + 45_000);
  // Expired snapshot boundary at exact deadline: engine would now say half_open; pure input models that transition.
  const atDeadline = planElasticWake(planInput({ now: NOW + 45_000, snapshot: snapshotOf([hostEval("srv-b", { elasticState: "half_open", backoffUntil: NOW + 45_000 })]), controllers }));
  assert.equal(atDeadline.action, "wake");
  assert.equal(atDeadline.candidate.kind, "half_open_probe");
  assert.equal(atDeadline.candidate.target.serverId, "srv-b");
});

test("R124 wake pure: no work / no eligible controller never sends and pure planner is total over hostile inputs", () => {
  const controllers = [
    controller("ctrl-false", { projection: proj({ hasDispatchableWork: false }) }),
    controller("ctrl-null", { projection: proj({ hasDispatchableWork: null }) }),
    controller("ctrl-expired", { projection: proj({ publishedAt: NOW - 900_001, validUntil: NOW - 1 }) }),
    controller("ctrl-running", { running: true }),
    controller("ctrl-user", { hasPendingUserMessage: true }),
  ];
  const plan = planElasticWake(planInput({ controllers }));
  assert.equal(plan.action, "silent");
  assert.equal(plan.candidate, null);
  assert.equal(plan.nextWakeAt, null, "no infinite polling for controllers that cannot be woken");
  assert.equal(plan.controllers.length, controllers.length);
  // Hostile / degenerate inputs never throw.
  for (const snapshot of [undefined, null, {}, { error: "x" }, { elasticSchedule: { hosts: null } }]) {
    assert.doesNotThrow(() => planElasticWake(planInput({ snapshot, controllers: [controller("ctrl-a")] })));
    assert.notEqual(planElasticWake(planInput({ snapshot, controllers: [controller("ctrl-a")] })).action, "wake");
  }
  for (const nowValue of [Number.NaN, Infinity, -Infinity]) {
    const bad = planElasticWake(planInput({ now: nowValue, controllers: [controller("ctrl-a")] }));
    assert.equal(bad.action, "silent");
    assert.equal(bad.candidate, null);
  }
  // Hostile metadata deep in a controller is fail-closed but other valid controller still wakes.
  const throwingMeta = new Proxy({}, { get() { throw new Error("boom"); }, getPrototypeOf() { throw new Error("boom"); } });
  const mixed = planElasticWake(planInput({ controllers: [controller("ctrl-evil", { metadata: throwingMeta }), controller("ctrl-good")] }));
  assert.equal(mixed.action, "wake");
  assert.equal(mixed.candidate.agentId, "ctrl-good");
  // Plan never mutates a nested hostile controller input.
  assert.equal(mixed.controllers.find((c) => c.agentId === "ctrl-evil").reason, "projection_missing");
});
