import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateElasticSchedule,
  formatElasticScheduleLine,
  recordHostDispatch,
  recordElasticDispatch,
  applyHostFeedback,
  recordHostFeedback,
  createHostFeedbackState,
  buildHostTelemetrySignal,
  getHostRoleProfile,
  HOST_WARMUP_MS,
  HOST_BACKOFF_MAX_MS,
  HOST_STARTUP_SLOW_THRESHOLD_MS,
  TASK_MEMORY_BUFFER_MB,
  DEFAULT_TASK_WEIGHT,
  PREFERRED_LIGHT_LOAD_CPU_MAX,
} from "../server/elastic-scheduler.ts";

/** R123 layer 2: 100% deterministic pure double-loop scheduling engine. */

const T0 = 1_700_000_000_000;

function sig(serverId, overrides = {}) {
  const role = overrides.role ?? "interactive";
  const profile = getHostRoleProfile(role);
  return buildHostTelemetrySignal({
    serverId,
    state: overrides.state ?? "open",
    role,
    cpuCores: overrides.cpuCores ?? 8,
    cpuAvg60s: overrides.cpuAvg60s ?? 0.2,
    availMemMB: overrides.availMemMB ?? 32_768,
    baseReserveMB: overrides.baseReserveMB ?? profile.baseReserveMB,
    sampledAt: overrides.sampledAt ?? T0,
    ttlMs: overrides.ttlMs ?? 90_000,
  });
}

function host(serverId, overrides = {}) {
  return {
    serverId,
    label: overrides.label ?? serverId,
    online: overrides.online ?? true,
    reachable: overrides.reachable ?? true,
    status: overrides.status ?? "ok",
    runningCount: overrides.runningCount ?? 0,
    truncated: overrides.truncated ?? false,
    running: overrides.running,
    telemetry: "telemetry" in overrides ? overrides.telemetry : sig(serverId, overrides.signal ?? {}),
  };
}

function byId(result, serverId) {
  const found = result.hosts.find((h) => h.serverId === serverId);
  assert.ok(found, `host ${serverId} must be evaluated`);
  return found;
}

test("R123 scheduler: pure deterministic evaluation (no I/O, no mutation, stable deep output)", () => {
  const input = {
    now: T0 + 1000,
    preferredServerId: "srv-a",
    taskWeight: "heavy",
    requireLocal: false,
    hosts: [host("srv-a", { runningCount: 1, running: [{ weight: "light" }] }), host("srv-b", { runningCount: 0 })],
  };
  const snapshot = structuredClone(input);
  const first = evaluateElasticSchedule(input);
  const second = evaluateElasticSchedule(input);
  assert.deepEqual(first, second);
  assert.deepEqual(input, snapshot, "the engine must not mutate its inputs");
  assert.equal(first.taskWeight, "heavy");
  assert.equal(first.requireLocal, false);
  assert.equal(typeof first.summary, "string");
  assert.equal(first.summary.includes("\n"), false);
  assert.equal(formatElasticScheduleLine(first), first.summary);
});

test("R123 scheduler: hard gate 1/2/3 - health, paused/cruise/full, missing/stale conservative degradation and TTL boundary", () => {
  const now = T0 + 90_001;
  const hosts = [
    host("srv-offline", { online: false, runningCount: 0, telemetry: null }),
    host("srv-error", { reachable: false, status: "error", runningCount: null, telemetry: null }),
    host("srv-truncated", { truncated: true, runningCount: 0, telemetry: null }),
    host("srv-paused", { signal: { state: "paused", cpuAvg60s: 0.1, sampledAt: now } }),
    host("srv-cruise", { signal: { state: "cruise", cpuAvg60s: 0.58, sampledAt: now } }),
    host("srv-full", { signal: { state: "full", cpuAvg60s: 0.82, sampledAt: now } }),
    host("srv-stale-zero", { runningCount: 0, signal: { sampledAt: T0 } }),
    host("srv-stale-busy", { runningCount: 2, running: [{ weight: "light" }, { weight: "light" }], signal: { sampledAt: T0 } }),
    host("srv-missing-zero", { runningCount: 0, telemetry: undefined }),
    host("srv-missing-busy", { runningCount: 1, telemetry: null }),
    host("srv-boundary", { runningCount: 0, signal: { sampledAt: T0 + 90_001 - 90_000 } }),
    host("srv-tampered", { runningCount: 0, telemetry: { ...sig("srv-tampered"), state: "open", extra: "evil" } }),
    host("srv-wrong-host", { runningCount: 0, telemetry: sig("srv-other") }),
  ];
  const result = evaluateElasticSchedule({ hosts, now });

  const offline = byId(result, "srv-offline");
  assert.equal(offline.admitted, false);
  assert.equal(offline.elasticState, "offline");
  assert.equal(offline.telemetryStatus, "unavailable");
  assert.equal(offline.reason, "离线");

  const error = byId(result, "srv-error");
  assert.equal(error.admitted, false);
  assert.equal(error.elasticState, "error");
  assert.match(error.reason, /不可用/);

  const truncated = byId(result, "srv-truncated");
  assert.equal(truncated.admitted, false);
  assert.equal(truncated.elasticState, "truncated");
  assert.match(truncated.reason, /截断/);

  const paused = byId(result, "srv-paused");
  assert.equal(paused.admitted, false);
  assert.equal(paused.elasticState, "paused");
  assert.equal(paused.telemetryStatus, "valid");
  assert.equal(paused.reason, "勿扰中");

  const cruise = byId(result, "srv-cruise");
  assert.equal(cruise.admitted, false);
  assert.equal(cruise.elasticState, "cruise");
  assert.equal(cruise.telemetryStatus, "valid");
  assert.equal(cruise.reason, "巡航中(CPU 58%)");

  const full = byId(result, "srv-full");
  assert.equal(full.admitted, false);
  assert.equal(full.elasticState, "full");
  assert.equal(full.telemetryStatus, "valid");
  assert.match(full.reason, /饱和/);
  assert.match(full.reason, /82%/);

  const staleZero = byId(result, "srv-stale-zero");
  assert.equal(staleZero.telemetryStatus, "stale");
  assert.equal(staleZero.elasticState, "degraded");
  assert.equal(staleZero.admitted, true, "missing/stale may admit exactly one task only when runningCount===0");
  assert.equal(staleZero.reason, "指标过时降级(0在跑可接1路)");
  assert.equal(staleZero.cpuCores, 8, "stale telemetry values remain visible for explanation but are not trusted for scoring");

  const staleBusy = byId(result, "srv-stale-busy");
  assert.equal(staleBusy.telemetryStatus, "stale");
  assert.equal(staleBusy.admitted, false);
  assert.equal(staleBusy.reason, "指标过时降级(2在跑暂缓)");

  const missingZero = byId(result, "srv-missing-zero");
  assert.equal(missingZero.telemetryStatus, "unavailable");
  assert.equal(missingZero.elasticState, "degraded");
  assert.equal(missingZero.admitted, true);
  assert.equal(missingZero.reason, "未装采集降级(0在跑可接1路)");

  const missingBusy = byId(result, "srv-missing-busy");
  assert.equal(missingBusy.telemetryStatus, "unavailable");
  assert.equal(missingBusy.admitted, false);
  assert.equal(missingBusy.reason, "未装采集降级(1在跑暂缓)");

  assert.equal(byId(result, "srv-boundary").telemetryStatus, "valid", "now-sampledAt === ttlMs is still valid");
  assert.equal(byId(result, "srv-tampered").telemetryStatus, "unavailable", "strict schema rejects forged fields");
  assert.equal(byId(result, "srv-wrong-host").telemetryStatus, "unavailable", "a signal for another serverId is not trusted");

  for (const evaluation of result.hosts) {
    assert.equal(typeof evaluation.reason, "string");
    assert.ok(evaluation.reason.length > 0, `${evaluation.serverId} must always have a reason`);
    assert.equal(evaluation.reason.includes("\n"), false, "reason is a single line");
  }
});

test("R123 scheduler: dynamic light/heavy memory floor (light=512MB, heavy=2048MB, unlabeled=heavy) with strict > comparison", () => {
  assert.equal(TASK_MEMORY_BUFFER_MB.light, 512);
  assert.equal(TASK_MEMORY_BUFFER_MB.heavy, 2048);
  // interactive base 6144. runningCount=2 all unlabeled heavy -> buffer 4096; avail=6144+4096 equals the floor -> reject.
  const atFloor = evaluateElasticSchedule({
    now: T0,
    hosts: [host("srv-equal", { runningCount: 2, running: [{}, { weight: "heavy" }], signal: { availMemMB: 6144 + 4096 } })],
  });
  const equal = byId(atFloor, "srv-equal");
  assert.equal(equal.admitted, false);
  assert.equal(equal.reason, "内存留底线(余4.0GB<4.0GB)");
  assert.equal(equal.runningBufferMB, 4096);
  assert.equal(equal.memHeadroomMB, 4096);

  // Same headroom but one light + one heavy -> buffer 2560 -> admits with net memory 1.5GB and 6.4 net cores.
  const mixed = evaluateElasticSchedule({
    now: T0,
    hosts: [host("srv-mixed", { runningCount: 2, running: [{ weight: "light" }, { weight: "heavy" }], signal: { availMemMB: 6144 + 4096, cpuCores: 8, cpuAvg60s: 0.2 } })],
  });
  const ok = byId(mixed, "srv-mixed");
  assert.equal(ok.admitted, true);
  assert.equal(ok.elasticState, "open");
  assert.equal(ok.runningBufferMB, 2560);
  assert.equal(ok.memHeadroomMB, 4096);
  assert.equal(ok.netFreeCores, 6.4);
  assert.equal(ok.netFreeMemGB, 1.5);
  assert.equal(ok.reason, "可承接(净余6.4核/1.5GB)");

  // Light-only on a single running task fits where heavy does not.
  const lightOnly = evaluateElasticSchedule({
    now: T0,
    hosts: [host("srv-light", { runningCount: 1, running: [{ weight: "light" }], signal: { availMemMB: 6144 + 512 + 1 } })],
  });
  assert.equal(byId(lightOnly, "srv-light").admitted, true);
  const heavyOnly = evaluateElasticSchedule({
    now: T0,
    hosts: [host("srv-heavy", { runningCount: 1, running: [{ weight: "heavy" }], signal: { availMemMB: 6144 + 512 + 1 } })],
  });
  const heavyEval = byId(heavyOnly, "srv-heavy");
  assert.equal(heavyEval.admitted, false);
  assert.match(heavyEval.reason, /^内存留底线\(余0\.5GB<2\.0GB\)$/);

  // Unlabeled running list / shorter list defaults every unknown task to heavy.
  const unlabeled = evaluateElasticSchedule({
    now: T0,
    hosts: [
      host("srv-unlabeled", { runningCount: 2, running: [{}, {}], signal: { availMemMB: 6144 + 4096 } }),
      host("srv-short-list", { runningCount: 2, running: [{ weight: "light" }], signal: { availMemMB: 6144 + 2560 } }),
      host("srv-no-list", { runningCount: 2, signal: { availMemMB: 6144 + 4096 } }),
      host("srv-unknown-weight", { runningCount: 1, running: [{ weight: "medium" }], signal: { availMemMB: 6144 + 2048 } }),
    ],
  });
  assert.equal(byId(unlabeled, "srv-unlabeled").runningBufferMB, 4096);
  assert.equal(byId(unlabeled, "srv-unlabeled").admitted, false);
  assert.equal(byId(unlabeled, "srv-short-list").runningBufferMB, 512 + 2048, "remaining unlabeled running count defaults to heavy");
  assert.equal(byId(unlabeled, "srv-short-list").admitted, false);
  assert.equal(byId(unlabeled, "srv-no-list").runningBufferMB, 4096);
  assert.equal(byId(unlabeled, "srv-no-list").admitted, false);
  assert.equal(byId(unlabeled, "srv-unknown-weight").runningBufferMB, 2048);
  assert.equal(byId(unlabeled, "srv-unknown-weight").admitted, false);

  // Worker role uses its 4096MB base reserve: 4096+2048+1 admits a heavy task at 0 running buffer? (one running heavy)
  const worker = evaluateElasticSchedule({
    now: T0,
    hosts: [host("srv-worker", { role: "worker", runningCount: 1, running: [{ weight: "heavy" }], signal: { role: "worker", availMemMB: 4096 + 2048 + 1 } })],
  });
  assert.equal(byId(worker, "srv-worker").admitted, true);
  assert.equal(byId(worker, "srv-worker").baseReserveMB, 4096);

  // No valid telemetry -> memory formula is NOT applied; only the degraded zero-running rule matters.
  const degraded = evaluateElasticSchedule({
    now: T0,
    hosts: [
      host("srv-deg-zero", { runningCount: 0, telemetry: null }),
      host("srv-deg-light", { runningCount: 1, running: [{ weight: "light" }], telemetry: null }),
    ],
  });
  assert.equal(byId(degraded, "srv-deg-zero").admitted, true);
  assert.equal(byId(degraded, "srv-deg-light").admitted, false);
});

test("R123 scheduler: 45s single-host startup pacing lock marks warming with ceil remaining seconds and only blocks that host", () => {
  const now = T0 + 17_000; // last dispatch at T0 -> 28s remain
  const result = evaluateElasticSchedule({
    now,
    hosts: [host("srv-a"), host("srv-b")],
    pacingLocks: { "srv-a": T0 },
  });
  const a = byId(result, "srv-a");
  assert.equal(a.admitted, false);
  assert.equal(a.elasticState, "warming");
  assert.equal(a.reason, "观察中(剩28s)");
  const b = byId(result, "srv-b");
  assert.equal(b.admitted, true);
  assert.deepEqual(result.recommendedOrder.map((h) => h.serverId), ["srv-b"]);

  const boundary = evaluateElasticSchedule({ now: T0 + HOST_WARMUP_MS - 1, hosts: [host("srv-a")], pacingLocks: { "srv-a": T0 } });
  assert.equal(byId(boundary, "srv-a").admitted, false);
  assert.equal(byId(boundary, "srv-a").reason, "观察中(剩1s)");
  const released = evaluateElasticSchedule({ now: T0 + HOST_WARMUP_MS, hosts: [host("srv-a")], pacingLocks: { "srv-a": T0 } });
  assert.equal(byId(released, "srv-a").admitted, true, "exactly 45s releases the pacing lock");

  assert.deepEqual(recordHostDispatch({}, "srv-x", T0), { "srv-x": T0 });
  const next = recordHostDispatch({ "srv-x": T0 - 100 }, "srv-x", T0 + 5);
  assert.equal(next["srv-x"], T0 + 5);
});

test("R123 scheduler: feedback backoff 45s→90s→180s→cap 300s, remaining-time reason, and expired lock enters half_open", () => {
  assert.equal(HOST_BACKOFF_MAX_MS, 300_000);
  assert.equal(HOST_STARTUP_SLOW_THRESHOLD_MS, 15_000);
  let table = {};
  const durations = [];
  for (let i = 0; i < 5; i++) {
    table = applyHostFeedback(table, "srv-a", { kind: "startup", durationMs: 19_000 }, T0 + i);
    durations.push(table["srv-a"].backoffMs);
  }
  assert.deepEqual(durations, [45_000, 90_000, 180_000, 300_000, 300_000], "exponential backoff capped at 300s, never 360s");

  // Exact wording while inside the lock: after the second degradation at T0+1 the 90s window gives "剩90s".
  let second = applyHostFeedback({}, "srv-a", { kind: "startup", durationMs: 19_000 }, T0);
  second = applyHostFeedback(second, "srv-a", { kind: "startup", durationMs: 19_000 }, T0 + 1);
  const backing = evaluateElasticSchedule({ now: T0 + 1, hosts: [host("srv-a")], feedback: second });
  const backEval = byId(evaluateElasticSchedule({ now: T0 + 1, hosts: [host("srv-a")], feedback: second }), "srv-a");
  assert.equal(backEval.admitted, false);
  assert.equal(backEval.elasticState, "backing_off");
  assert.equal(backEval.reason, "退避中(上次启动19s,剩90s)");
  assert.equal(backing.recommendedOrder.length, 0);

  // 429 gives the rate-limit reason; generic dispatch failure still blocks with a reason.
  const rateLimited = recordHostFeedback({}, "srv-429", { kind: "error", statusCode: 429 }, T0);
  const rlEval = byId(evaluateElasticSchedule({ now: T0, hosts: [host("srv-429")], feedback: rateLimited }), "srv-429");
  assert.equal(rlEval.elasticState, "backing_off");
  assert.equal(rlEval.reason, "退避中(429,剩45s)");
  const failed = recordHostFeedback({}, "srv-fail", { kind: "dispatch_failed" }, T0);
  const failEval = byId(evaluateElasticSchedule({ now: T0, hosts: [host("srv-fail")], feedback: failed }), "srv-fail");
  assert.equal(failEval.elasticState, "backing_off");
  assert.match(failEval.reason, /^退避中\(.+剩45s\)$/);

  // Remaining seconds are rounded up; exactly at expiry it is half_open and may release exactly one probe.
  const one = recordHostFeedback({}, "srv-a", { kind: "startup", durationMs: 19_000 }, T0);
  const at1msLeft = byId(evaluateElasticSchedule({ now: T0 + 44_999, hosts: [host("srv-a")], feedback: one }), "srv-a");
  assert.equal(at1msLeft.elasticState, "backing_off");
  assert.equal(at1msLeft.reason, "退避中(上次启动19s,剩1s)");
  const expired = byId(evaluateElasticSchedule({ now: T0 + 45_000, hosts: [host("srv-a")], feedback: one }), "srv-a");
  assert.equal(expired.elasticState, "half_open");
  assert.equal(expired.telemetryStatus, "valid");
  assert.equal(expired.admitted, true, "half-open admits one probe");
  assert.match(expired.reason, /^半开试探\(净余/);

  // Slow duration exactly 15s does not degrade; >15s does. Failed startup feedback with small duration also degrades.
  const borderline = recordHostFeedback({}, "srv-b", { kind: "startup_complete", durationMs: 15_000 }, T0);
  const bEval = byId(evaluateElasticSchedule({ now: T0, hosts: [host("srv-b")], feedback: borderline }), "srv-b");
  assert.equal(bEval.admitted, true);
  assert.equal(bEval.elasticState, "open");
});

test("R123 scheduler: half-open probe is limited to one in flight, success resets to full health, a failed probe escalates again", () => {
  let table = recordHostFeedback({}, "srv-a", { kind: "startup", durationMs: 19_000 }, T0);
  // A normal completion while the backoff is still active must not clear the penalty.
  const during = applyHostFeedback(table, "srv-a", { kind: "completed", durationMs: 1000 }, T0 + 10_000);
  assert.equal(during["srv-a"].backoffUntil, T0 + 45_000, "success during an active backoff is ignored");
  assert.equal(during["srv-a"].consecutiveDegradations, 1);

  // At expiry the host is half_open. Recording the dispatched probe marks it in flight -> no second probe.
  const dispatch = recordElasticDispatch({ feedback: table, pacingLocks: {} }, "srv-a", T0 + 45_000);
  assert.equal(dispatch.feedback["srv-a"].probeInFlight, true);
  assert.equal(dispatch.pacingLocks["srv-a"], T0 + 45_000);
  const warming = byId(evaluateElasticSchedule({ now: T0 + 45_001, hosts: [host("srv-a")], feedback: dispatch.feedback, pacingLocks: dispatch.pacingLocks }), "srv-a");
  assert.equal(warming.admitted, false);
  assert.equal(warming.elasticState, "warming", "the pacing lock also guards the probe");
  const probing = byId(evaluateElasticSchedule({ now: T0 + 90_000, hosts: [host("srv-a")], feedback: dispatch.feedback, pacingLocks: dispatch.pacingLocks }), "srv-a");
  assert.equal(probing.admitted, false, "after warming, the in-flight probe still blocks a second probe");
  assert.equal(probing.elasticState, "half_open");
  assert.match(probing.reason, /试探/);

  // Probe success -> immediately full health, zero backoff.
  const recoveredTable = applyHostFeedback(dispatch.feedback, "srv-a", { kind: "completed", durationMs: 9000 }, T0 + 90_001);
  const recovered = byId(
    evaluateElasticSchedule({ now: T0 + 90_001, hosts: [host("srv-a", { signal: { sampledAt: T0 + 90_001 } })], feedback: recoveredTable }),
    "srv-a",
  );
  assert.equal(recovered.admitted, true);
  assert.equal(recovered.elasticState, "open");
  assert.equal(recovered.reason, "可承接(净余6.4核/26.0GB)");
  assert.equal(recoveredTable["srv-a"].consecutiveDegradations, 0);
  assert.equal(recoveredTable["srv-a"].backoffUntil, null);

  // A fresh degradation after recovery starts again at 45s.
  const again = applyHostFeedback(recoveredTable, "srv-a", { kind: "startup", durationMs: 16_000 }, T0 + 100_000);
  assert.equal(again["srv-a"].backoffMs, 45_000);
  assert.equal(again["srv-a"].consecutiveDegradations, 1);

  // A failed probe from half-open continues the exponential schedule and caps at 300s.
  let escal = recordHostFeedback({}, "srv-b", { kind: "startup", durationMs: 19_000 }, T0);
  escal = applyHostFeedback(escal, "srv-b", { kind: "dispatch_failed" }, T0 + 45_000); // probe at expiry failed -> 2nd degradation
  assert.equal(escal["srv-b"].backoffMs, 90_000);
  assert.equal(escal["srv-b"].probeInFlight, false);
  escal = applyHostFeedback(escal, "srv-b", { kind: "error", statusCode: 429 }, T0 + 200_000);
  assert.equal(escal["srv-b"].backoffMs, 180_000);
  escal = applyHostFeedback(escal, "srv-b", { kind: "dispatch_failed" }, T0 + 400_000);
  assert.equal(escal["srv-b"].backoffMs, 300_000);
  escal = applyHostFeedback(escal, "srv-b", { kind: "dispatch_failed" }, T0 + 800_000);
  assert.equal(escal["srv-b"].backoffMs, 300_000);
  assert.equal(createHostFeedbackState().consecutiveDegradations, 0);
});

test("R123 scheduler: net-free-cores + net-free-memory score ranks a high-spec PC first; both absolute cores and post-buffer memory GB matter", () => {
  // High-spec desktop: 16 cores at 10% busy -> 14.4 net cores; 30000MB avail, interactive reserve 6144 -> 23.3GB net mem.
  const high = host("srv-high", { signal: { cpuCores: 16, cpuAvg60s: 0.1, availMemMB: 30_000 } });
  // Weak laptop: 4 cores at 10% -> 3.6 net cores; 10000MB avail -> 3.8GB net mem.
  const low = host("srv-low", { signal: { cpuCores: 4, cpuAvg60s: 0.1, availMemMB: 10_000 } });
  // More cores but tight memory: 16 cores at 50% -> 8 net cores; 12000MB avail -> 5.7GB net mem -> score 13.7.
  const moreCoresLessMem = host("srv-cores", { signal: { cpuCores: 16, cpuAvg60s: 0.5, availMemMB: 12_000 } });
  // Fewer cores but lots of memory: 8 cores at 50% -> 4 net cores; 30000MB -> 23.3GB -> score 27.3, ranks ahead.
  const moreMem = host("srv-mem", { signal: { cpuCores: 8, cpuAvg60s: 0.5, availMemMB: 30_000 } });
  const result = evaluateElasticSchedule({ now: T0, hosts: [low, moreCoresLessMem, high, moreMem] });
  assert.deepEqual(result.recommendedOrder.map((h) => h.serverId), ["srv-high", "srv-mem", "srv-cores", "srv-low"]);
  const highEval = byId(result, "srv-high");
  assert.equal(highEval.netFreeCores, 14.4);
  assert.ok(Math.abs(highEval.netFreeMemGB - 23.296875) < 1e-9);
  assert.ok(Math.abs(highEval.score - 37.697) < 1e-9, `score is rounded to 3 decimals, got ${highEval.score}`);
  assert.equal(highEval.reason, "可承接(净余14.4核/23.3GB)");
  assert.equal(highEval.rank, 1);
  assert.equal(byId(result, "srv-cores").rank, 3);
  assert.equal(byId(result, "srv-low").rank, 4);
  assert.equal(byId(result, "srv-cores").score < byId(result, "srv-mem").score, true, "memory net of the dynamic floor participates in the score");
  assert.equal(highEval.score + byId(result, "srv-low").score > 0, true);

  // Equal score/running -> serverId lexicographic ascending, deterministic regardless of input order.
  const twins = [host("srv-z"), host("srv-a"), host("srv-m")];
  assert.deepEqual(evaluateElasticSchedule({ now: T0, hosts: twins }).recommendedOrder.map((h) => h.serverId), ["srv-a", "srv-m", "srv-z"]);
  assert.deepEqual(evaluateElasticSchedule({ now: T0, hosts: [...twins].reverse() }).recommendedOrder.map((h) => h.serverId), ["srv-a", "srv-m", "srv-z"]);

  // half_open sorts after every healthy open even with a much higher score.
  const beastSignal = sig("srv-beast", { cpuCores: 64, cpuAvg60s: 0.01, availMemMB: 200_000 });
  const degradedFast = recordHostFeedback({}, "srv-beast", { kind: "startup", durationMs: 20_000 }, T0 - 45_000);
  const mixed = evaluateElasticSchedule({
    now: T0,
    hosts: [host("srv-beast", { telemetry: beastSignal }), host("srv-slow", { signal: { cpuCores: 2, cpuAvg60s: 0.4, availMemMB: 8000 } })],
    feedback: degradedFast,
  });
  assert.deepEqual(mixed.recommendedOrder.map((h) => h.serverId), ["srv-slow", "srv-beast"]);
  assert.equal(byId(mixed, "srv-beast").elasticState, "half_open");
  assert.equal(byId(mixed, "srv-beast").rank, 2);
  assert.equal(byId(mixed, "srv-slow").rank, 1);
});

test("R123 scheduler: preferred host wins inside the light-load zone, spills over once over threshold, and requireLocal locks only the preferred host", () => {
  assert.equal(PREFERRED_LIGHT_LOAD_CPU_MAX, 0.45);
  assert.equal(DEFAULT_TASK_WEIGHT, "heavy");
  const preferred = host("srv-pref", { label: "首选", runningCount: 1, running: [{ weight: "heavy" }], signal: { cpuCores: 8, cpuAvg60s: 0.3, availMemMB: 20_000 } });
  const beast = host("srv-beast", { label: "高配", runningCount: 0, signal: { cpuCores: 32, cpuAvg60s: 0.05, availMemMB: 64_000 } });

  const lightLoad = evaluateElasticSchedule({ now: T0, hosts: [beast, preferred], preferredServerId: "srv-pref" });
  assert.deepEqual(lightLoad.recommendedOrder.map((h) => h.serverId), ["srv-pref", "srv-beast"], "preferred light-load host ranks first even though beast scores higher");
  assert.equal(byId(lightLoad, "srv-pref").rank, 1);
  assert.equal(byId(lightLoad, "srv-beast").rank, 2);

  // CPU exactly at 0.45 is NOT in the light-load zone (strict <) -> spillover to the higher-scoring host.
  const atCpuLine = host("srv-pref", { runningCount: 1, running: [{ weight: "heavy" }], signal: { cpuCores: 8, cpuAvg60s: 0.45, availMemMB: 20_000 } });
  assert.deepEqual(
    evaluateElasticSchedule({ now: T0, hosts: [beast, atCpuLine], preferredServerId: "srv-pref" }).recommendedOrder.map((h) => h.serverId),
    ["srv-beast", "srv-pref"],
  );
  // runningCount 2 is over the <=1 line even with low CPU -> spillover.
  const twoRunning = host("srv-pref", { runningCount: 2, running: [{ weight: "light" }, { weight: "light" }], signal: { cpuCores: 8, cpuAvg60s: 0.2, availMemMB: 20_000 } });
  assert.deepEqual(
    evaluateElasticSchedule({ now: T0, hosts: [beast, twoRunning], preferredServerId: "srv-pref" }).recommendedOrder.map((h) => h.serverId),
    ["srv-beast", "srv-pref"],
  );
  // half_open is explicitly excluded from the light-load affinity.
  const halfOpenPref = recordHostFeedback({}, "srv-pref", { kind: "startup", durationMs: 20_000 }, T0 - 45_000);
  const prefHost = host("srv-pref", { label: "首选", runningCount: 0, signal: { cpuCores: 8, cpuAvg60s: 0.2, availMemMB: 20_000 } });
  const withHalf = evaluateElasticSchedule({ now: T0, hosts: [beast, prefHost], preferredServerId: "srv-pref", feedback: halfOpenPref });
  assert.deepEqual(withHalf.recommendedOrder.map((h) => h.serverId), ["srv-beast", "srv-pref"]);
  assert.equal(byId(withHalf, "srv-pref").elasticState, "half_open");

  // Degraded preferred has no known cpuAvg60s, so it never claims light-load affinity and ranks after healthy scored hosts.
  const degradedPref = host("srv-pref", { runningCount: 0, telemetry: null });
  const withDegraded = evaluateElasticSchedule({ now: T0, hosts: [beast, degradedPref], preferredServerId: "srv-pref" });
  assert.deepEqual(withDegraded.recommendedOrder.map((h) => h.serverId), ["srv-beast", "srv-pref"]);
  assert.equal(byId(withDegraded, "srv-pref").telemetryStatus, "unavailable");

  // requireLocal locks the preferred host when admissible; other hosts are not recommended.
  const local = evaluateElasticSchedule({ now: T0, hosts: [beast, preferred], preferredServerId: "srv-pref", requireLocal: true });
  assert.deepEqual(local.recommendedOrder.map((h) => h.serverId), ["srv-pref"]);
  assert.equal(byId(local, "srv-beast").admitted, false);
  assert.match(byId(local, "srv-beast").reason, /本地限制|仅限|非首选/);
  assert.equal(local.requireLocal, true);

  // requireLocal with preferred unavailable -> no recommendation; never silently spills to another host.
  const localCruise = host("srv-pref", { signal: { state: "cruise", cpuAvg60s: 0.58 } });
  const localBlocked = evaluateElasticSchedule({ now: T0, hosts: [beast, localCruise], preferredServerId: "srv-pref", requireLocal: true });
  assert.deepEqual(localBlocked.recommendedOrder, []);
  assert.equal(byId(localBlocked, "srv-beast").admitted, false);
  assert.equal(byId(localBlocked, "srv-pref").elasticState, "cruise");

  // requireLocal with no preferred configured -> nothing can be locked.
  const localUnset = evaluateElasticSchedule({ now: T0, hosts: [preferred], requireLocal: true });
  assert.deepEqual(localUnset.recommendedOrder, []);
});

test("R123 scheduler: human-readable one-line summary and per-host reason codes cover every machine", () => {
  const result = evaluateElasticSchedule({
    now: T0 + 17_000,
    preferredServerId: "srv-pref",
    pacingLocks: { "srv-warm": T0 },
    feedback: recordHostFeedback({}, "srv-back", { kind: "error", statusCode: 429 }, T0),
    hosts: [
      host("srv-pref", { label: "公司-笔记本", runningCount: 1, running: [{ weight: "heavy" }], signal: { cpuCores: 8, cpuAvg60s: 0.3, availMemMB: 20_000 } }),
      host("srv-high", { label: "家-pc", signal: { cpuCores: 16, cpuAvg60s: 0.1, availMemMB: 30_000 } }),
      host("srv-warm", { label: "公司-pc", signal: { cpuCores: 8, cpuAvg60s: 0.2, availMemMB: 20_000 } }),
      host("srv-back", { label: "备用机", signal: { cpuCores: 8, cpuAvg60s: 0.2, availMemMB: 20_000 } }),
      host("srv-cruise", { label: "巡航机", signal: { state: "cruise", cpuAvg60s: 0.58 } }),
      host("srv-missing", { label: "旧主机", telemetry: null }),
      host("srv-off", { label: "离线机", online: false, telemetry: null }),
    ],
  });
  assert.equal(result.summary.includes("\n"), false);
  assert.match(result.summary, /^\[弹性调度\]/);
  assert.match(result.summary, /推荐/);
  for (const label of ["公司-笔记本", "家-pc", "公司-pc", "备用机", "巡航机", "旧主机", "离线机"]) {
    assert.ok(result.summary.includes(label), `summary names every host: ${label}`);
  }
  assert.equal(result.reasonCodes["srv-pref"], "可承接(净余5.6核/11.5GB)");
  assert.equal(result.reasonCodes["srv-high"], "可承接(净余14.4核/23.3GB)");
  assert.equal(result.reasonCodes["srv-warm"], "观察中(剩28s)");
  assert.equal(result.reasonCodes["srv-back"], "退避中(429,剩28s)");
  assert.equal(result.reasonCodes["srv-cruise"], "巡航中(CPU 58%)");
  assert.equal(result.reasonCodes["srv-missing"], "未装采集降级(0在跑可接1路)");
  assert.equal(result.reasonCodes["srv-off"], "离线");
  assert.deepEqual(result.recommendedOrder.map((h) => h.serverId), ["srv-pref", "srv-high", "srv-missing"]);
  // srv-warm has lastDispatch T0 at now T0+17000 -> remaining 28s. srv-back 429 at T0 -> 45s total, elapsed17s -> 28s remaining.
  assert.equal(byId(result, "srv-back").elasticState, "backing_off");
  assert.equal(result.reasonCodes["srv-back"], "退避中(429,剩28s)");
});
