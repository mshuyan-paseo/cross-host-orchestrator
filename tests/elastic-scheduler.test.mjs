import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildHostTelemetrySignal,
  createCpuRollingAverager,
  HOST_ROLE_PROFILES,
} from "../server/capacity-signal.ts";
import {
  classifyObservedErrorReason,
  computeRunningBufferMB,
  DEFAULT_TASK_WEIGHT,
  deriveObservedHostFeedback,
  evaluateElasticSchedule,
  formatElasticScheduleLine,
  HOST_BACKOFF_SCHEDULE_MS,
  HOST_BACKOFF_MAX_MS,
  HOST_WARMUP_MS,
  inferTaskWeightFromLabels,
  PREFERRED_LIGHT_LOAD_CPU_MAX,
  PREFERRED_LIGHT_LOAD_MAX_RUNNING,
  TASK_MEMORY_BUFFER_MB,
} from "../server/elastic-scheduler.ts";

const T0 = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();

function sig(serverId, overrides = {}) {
  return buildHostTelemetrySignal({
    serverId,
    state: overrides.state ?? "open",
    role: overrides.role ?? "interactive",
    cpuCores: overrides.cpuCores ?? 8,
    cpuAvg60s: overrides.cpuAvg60s ?? 0.2,
    availMemMB: overrides.availMemMB ?? 32_768,
    sampledAt: overrides.sampledAt ?? T0,
    ...(overrides.memoryBasis !== undefined ? { memoryBasis: overrides.memoryBasis } : {}),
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
    sessions: overrides.sessions,
    telemetry: "telemetry" in overrides ? overrides.telemetry : sig(serverId, overrides.signal ?? {}),
  };
}

function session(id, status, createdAt, extra = {}) {
  return { id, status, createdAt: iso(createdAt), updatedAt: iso(extra.updatedAtMs ?? createdAt), ...(extra.lastError ? { lastError: extra.lastError } : {}), labels: {} };
}

test("R123 scheduler: pure deterministic evaluation (no I/O, no mutation, stable deep output)", () => {
  const input = {
    now: T0,
    preferredServerId: "srv-b",
    hosts: [
      host("srv-a", { signal: { cpuCores: 16, cpuAvg60s: 0.1 } }),
      host("srv-b", { signal: { cpuCores: 8, cpuAvg60s: 0.2 } }),
    ],
  };
  const snapshot = structuredClone(input);
  const first = evaluateElasticSchedule(input);
  const second = evaluateElasticSchedule(input);
  assert.deepEqual(first, second);
  assert.deepEqual(input, snapshot, "input must never be mutated");
  assert.equal(first.hosts.length, 2);
  assert.deepEqual(first.hosts.flatMap((h) => Object.keys(h).filter((key) => key === "reason" && typeof h[key] !== "string")), []);
  assert.ok(first.recommendedOrder.length > 0);
  void DEFAULT_TASK_WEIGHT;
  void HOST_WARMUP_MS;
  void HOST_BACKOFF_SCHEDULE_MS;
  void HOST_BACKOFF_MAX_MS;
  void TASK_MEMORY_BUFFER_MB;
  void PREFERRED_LIGHT_LOAD_CPU_MAX;
  void PREFERRED_LIGHT_LOAD_MAX_RUNNING;
  void createCpuRollingAverager;
});

test("R123 scheduler: hard gate 1/2/3 - health, paused/cruise/full, missing/stale conservative degradation and TTL boundary", () => {
  const now = T0 + 10_000;
  const cases = [
    [host("h1", { online: false, telemetry: null }), "offline", "离线", false],
    [host("h2", { status: "error", telemetry: null }), "error", "不可用(查询失败)", false],
    [host("h3", { truncated: true }), "truncated", "计数截断", false],
    [host("h4", { telemetry: sig("h4", { state: "paused", sampledAt: now }) }), "paused", "勿扰中", false],
    [host("h5", { telemetry: sig("h5", { state: "cruise", cpuAvg60s: 0.5, sampledAt: now }) }), "cruise", "巡航中(CPU 50%)", false],
    [host("h6", { telemetry: sig("h6", { state: "full", cpuAvg60s: 0.93, sampledAt: now }) }), "full", "饱和中(CPU 93%)", false],
    [host("h7", { telemetry: null }), "degraded", "未装采集降级(0在跑可接1路)", true],
    [host("h8", { runningCount: 2, running: [{ weight: "light" }, { weight: "heavy" }], telemetry: null }), "degraded", "未装采集降级(2在跑暂缓)", false],
    [host("h11", { telemetry: { ...sig("h11", { sampledAt: now }), forged: true } }), "degraded", "未装采集降级(0在跑可接1路)", true],
    [host("h12", { telemetry: sig("other-host", { sampledAt: now }) }), "degraded", "未装采集降级(0在跑可接1路)", true],
  ];
  const result = evaluateElasticSchedule({ now, hosts: cases.map(([h]) => h) });
  for (let i = 0; i < cases.length; i += 1) {
    const [expectedHost, state, reason, admitted] = cases[i];
    const ev = result.hosts.find((h) => h.serverId === expectedHost.serverId);
    assert.equal(ev.elasticState, state, expectedHost.serverId);
    assert.equal(ev.reason, reason, expectedHost.serverId);
    assert.equal(ev.admitted, admitted, expectedHost.serverId);
  }
  const fresh = evaluateElasticSchedule({ now, hosts: [host("fresh", { telemetry: sig("fresh", { sampledAt: now }) })] }).hosts[0];
  assert.equal(fresh.telemetryStatus, "valid");
  assert.equal(fresh.elasticState, "open");
  assert.equal(fresh.admitted, true);
  const stale = evaluateElasticSchedule({ now, hosts: [host("stale", { telemetry: sig("stale", { sampledAt: now - 90_001 }) })] }).hosts[0];
  assert.equal(stale.telemetryStatus, "stale");
  assert.equal(stale.elasticState, "degraded");
  const boundary = evaluateElasticSchedule({ now, hosts: [host("edge", { telemetry: sig("edge", { sampledAt: now - 90_000 }) })] }).hosts[0];
  assert.equal(boundary.telemetryStatus, "valid", "age exactly ttlMs remains valid");
  // Running>0 missing/stale never enters the degraded one-slot allowance.
  for (const status of ["stale", "unavailable"]) {
    const busy = evaluateElasticSchedule({
      now,
      hosts: [host(`busy-${status}`, { runningCount: 1, running: [{ weight: "light" }], telemetry: status === "stale" ? sig(`busy-${status}`, { sampledAt: now - 90_001 }) : null })],
    }).hosts[0];
    assert.equal(busy.admitted, false);
    assert.equal(busy.elasticState, "degraded");
    assert.match(busy.reason, /1在跑暂缓/);
  }
});

test("R123/R151 scheduler: dynamic light/normal/heavy memory floor (light=256MB, normal=512MB, heavy=1024MB, unlabeled=heavy) with strict > comparison", () => {
  const now = T0 + 1000;
  assert.deepEqual(TASK_MEMORY_BUFFER_MB, { light: 256, normal: 512, heavy: 1024 });
  assert.equal(inferTaskWeightFromLabels({}), "heavy");
  assert.equal(inferTaskWeightFromLabels({ "cross-host-orchestrator.task-weight": "light" }), "light");
  assert.equal(inferTaskWeightFromLabels({ "cross-host-orchestrator.task-weight": "normal" }), "normal");
  assert.equal(computeRunningBufferMB({ runningCount: 1, running: [{ weight: "normal" }] }), 512);
  assert.equal(computeRunningBufferMB({ runningCount: 2, running: [{ weight: "light" }, { weight: "heavy" }] }), 1280);
  assert.equal(computeRunningBufferMB({ runningCount: 3, running: [{ weight: "light" }] }), 256 + 1024 + 1024, "short list remainder counts as heavy");
  assert.equal(computeRunningBufferMB({ runningCount: 0, running: [{ weight: "heavy" }] }), 0);

  // Static legacy running inputs without observation timestamps stay on the conservative startup path.
  const base = HOST_ROLE_PROFILES.interactive.baseReserveMB;
  assert.equal(base, 3072);
  const running = [{ weight: "light" }, { weight: "heavy" }]; // startup buffer 256 + 1024 = 1280
  const pendingHeavy = 1024;
  const exact = base + 1280 + pendingHeavy;
  const equal = evaluateElasticSchedule({ now, hosts: [host("edge", { runningCount: 2, running, signal: { sampledAt: now, availMemMB: exact } })], taskWeight: "heavy" }).hosts[0];
  assert.equal(equal.requiredMemMB, exact);
  assert.equal(equal.runningBufferMB, 1280);
  assert.equal(equal.pendingTaskBufferMB, 1024);
  assert.equal(equal.admitted, false, "strict > rejects equality");
  assert.equal(equal.reason, "内存留底线(可用5.3GB/需要5.3GB，含基础保留3.0GB)");
  assert.equal(equal.elasticState, "full");
  // R178 Part 3: one byte above the hard floor is in the interactive alert-memory band
  // (base 3072 + alert buffer 2048 = 5120MB), so it is dynamic cooling rather than hard full.
  const above = evaluateElasticSchedule({ now, hosts: [host("edge", { runningCount: 2, running, signal: { sampledAt: now, availMemMB: exact + 1 } })], taskWeight: "heavy" }).hosts[0];
  assert.equal(above.elasticState, "warming");
  assert.equal(above.admitted, false);
  assert.equal(above.requiredMemMB, exact);
  assert.equal(above.projectedMemAvailMB, base + 1);
  assert.equal(above.inAlertZone, true);
  // Strictly above the alert band memory is abundant and the same ledger admits immediately.
  const abundantMem = base + HOST_ROLE_PROFILES.interactive.alertMemBufferMB + 1280 + pendingHeavy + 1;
  const abundant = evaluateElasticSchedule({ now, hosts: [host("edge", { runningCount: 2, running, signal: { sampledAt: now, availMemMB: abundantMem } })], taskWeight: "heavy" }).hosts[0];
  assert.equal(abundant.admitted, true);
  assert.equal(abundant.elasticState, "open");
  assert.equal(abundant.requiredMemMB, exact);
  assert.equal(abundant.projectedMemAvailMB, base + HOST_ROLE_PROFILES.interactive.alertMemBufferMB + 1);
  assert.ok(Math.abs(abundant.netFreeMemGB - (HOST_ROLE_PROFILES.interactive.alertMemBufferMB + 1) / 1024) < 1e-9);
  // A light pending task needs 256MB rather than 1024MB, so the same boundary opens earlier.
  const lightAtOldExact = evaluateElasticSchedule({ now, hosts: [host("light", { runningCount: 2, running, signal: { sampledAt: now, availMemMB: base + 1280 + 256 } })], taskWeight: "light" }).hosts[0];
  assert.equal(lightAtOldExact.pendingTaskBufferMB, 256);
  assert.equal(lightAtOldExact.admitted, false, "light at exact equality still rejected");
  const lightAbove = evaluateElasticSchedule({ now, hosts: [host("light", { runningCount: 2, running, signal: { sampledAt: now, availMemMB: base + 1280 + 256 + 1 } })], taskWeight: "light" }).hosts[0];
  assert.equal(lightAbove.admitted, false, "inside the alert memory band: warming instead of immediate admission");
  assert.equal(lightAbove.elasticState, "warming");
  // role-specific base reserve is used from the signed signal.
  const worker = evaluateElasticSchedule({ now, hosts: [host("worker", { signal: { role: "worker", sampledAt: now, availMemMB: 2048 + 2048 + 1024 + 1 } })], taskWeight: "heavy" }).hosts[0];
  assert.equal(worker.baseReserveMB, 2048);
  assert.equal(worker.projectedMemAvailMB, 4097);
  assert.equal(worker.admitted, true);
});

test("R123/R178P3 scheduler: abundant zone skips residual 20s warmup pacing and admits at zero seconds; projection score still prefers the uncharged host", () => {
  const now = T0 + 20_000;
  const freshSession = session("new", "running", now - 17_000);
  const locked = evaluateElasticSchedule({
    now,
    hosts: [
      host("srv-locked", { runningCount: 1, running: [{ weight: "heavy" }], sessions: [freshSession], signal: { sampledAt: now } }),
      host("srv-free", { signal: { sampledAt: now } }),
    ],
  });
  const lockedEv = locked.hosts.find((h) => h.serverId === "srv-locked");
  const freeEv = locked.hosts.find((h) => h.serverId === "srv-free");
  assert.equal(lockedEv.elasticState, "open", "R178P3: residual warmup pacing never blocks the abundant zone");
  assert.match(lockedEv.reason, /^可承接/);
  assert.equal(lockedEv.admitted, true);
  assert.equal(lockedEv.needCooldown, false);
  assert.equal(freeEv.admitted, true);
  assert.deepEqual(locked.recommendedOrder.map((h) => h.serverId), ["srv-free", "srv-locked"]);
  // Exactly HOST_WARMUP_MS after createdAt the lock is released.
  const later = now + 3000;
  const released = evaluateElasticSchedule({
    now: later,
    hosts: [host("srv-locked", { runningCount: 1, running: [{ weight: "heavy" }], sessions: [session("new", "running", now - 17_000)], signal: { sampledAt: later } })],
  }).hosts[0];
  assert.equal(released.elasticState, "open");
  assert.equal(released.admitted, true);
  // Legacy mocked sessions with missing createdAt never lock or back off.
  const legacy = evaluateElasticSchedule({ now, hosts: [host("srv-legacy", { runningCount: 1, running: [{ weight: "heavy" }], sessions: [{ id: "old", status: "running" }], signal: { sampledAt: now } })] }).hosts[0];
  assert.equal(legacy.elasticState, "open");
  assert.equal(legacy.admitted, true);
});

test("R123 scheduler: feedback backoff 45s→90s→180s→cap 300s, remaining-time reason, and expired lock enters half_open", () => {
  const first = [session("e1", "error", T0, { lastError: "HTTP 429 Too Many Requests" })];
  const firstEval = evaluateElasticSchedule({ now: T0, hosts: [host("srv-a", { sessions: first, signal: { sampledAt: T0 } })] }).hosts[0];
  assert.equal(firstEval.elasticState, "backing_off");
  assert.equal(firstEval.reason, "退避中(429,剩45s)");
  assert.equal(firstEval.admitted, false);
  assert.equal(classifyObservedErrorReason("insufficient_quota"), "429");
  assert.equal(classifyObservedErrorReason("rate-limit exceeded"), "429");
  assert.equal(classifyObservedErrorReason("boom C:\\Users\\alice\\token.txt secret=abc"), classifyObservedErrorReason("boom C:\\Users\\alice\\token.txt secret=abc"));
  assert.doesNotMatch(classifyObservedErrorReason("boom C:\\Users\\alice\\token.txt secret=abc"), /alice|token|secret|abc/);

  const durations = [];
  const sessions = [];
  for (let i = 0; i < 5; i += 1) {
    sessions.push(session(`err-${i}`, "error", T0 + i * 1000, { lastError: i === 0 ? "429" : "upstream unavailable" }));
    durations.push(deriveObservedHostFeedback(sessions, T0 + i * 1000).backoffMs);
  }
  assert.deepEqual(durations, [45_000, 90_000, 180_000, 300_000, 300_000]);
  const fifthAt = T0 + 4000;
  const fifth = evaluateElasticSchedule({ now: fifthAt, hosts: [host("srv-b", { sessions, signal: { sampledAt: fifthAt } })] }).hosts[0];
  assert.equal(fifth.elasticState, "backing_off");
  assert.match(fifth.reason, /^退避中\(.+剩300s\)$/);
  assert.equal(deriveObservedHostFeedback(sessions, fifthAt).backoffUntil, T0 + 4000 + 300_000);

  // Exactly at expiry the observed penalty enters half-open and admits one probe.
  const halfOpen = evaluateElasticSchedule({ now: T0 + 45_000, hosts: [host("srv-a", { sessions: first, signal: { sampledAt: T0 + 45_000 } })] }).hosts[0];
  assert.equal(halfOpen.elasticState, "half_open");
  assert.equal(halfOpen.admitted, true);
  assert.match(halfOpen.reason, /^半开试探\(净余/);
  assert.equal(deriveObservedHostFeedback(first, T0 + 45_000).phase, "half_open");
});

test("R123 scheduler: half-open probe is limited to one in flight, success resets to full health, a failed probe escalates again", () => {
  const expiredAt = T0 + 45_000;
  const failed = session("bad", "error", T0, { lastError: "429" });
  const pending = session("probe", "initializing", expiredAt + 1000);
  const probingAt = expiredAt + 5000;
  const pendingFeedback = deriveObservedHostFeedback([failed, pending], probingAt);
  assert.equal(pendingFeedback.phase, "half_open");
  assert.equal(pendingFeedback.probeInFlight, true);
  const occupied = evaluateElasticSchedule({
    now: probingAt,
    hosts: [host("srv-a", { runningCount: 1, running: [{ weight: "heavy" }], sessions: [failed, pending], signal: { sampledAt: probingAt } })],
  }).hosts[0];
  assert.equal(occupied.elasticState, "half_open");
  assert.equal(occupied.admitted, false);
  assert.match(occupied.reason, /试探|等待/);

  // Running/idle success after probe launch resets the observed penalty to full health.
  for (const stable of ["running", "idle"]) {
    const recovered = { ...pending, status: stable, updatedAt: iso(expiredAt + 6000) };
    const fb = deriveObservedHostFeedback([failed, recovered], expiredAt + 6000);
    assert.equal(fb.consecutiveDegradations, 0);
    assert.equal(fb.backoffUntil, null);
    assert.equal(fb.phase, "healthy");
    assert.equal(fb.probeInFlight, false);
  }
  // Once the probe is running and its own 45s pacing lock elapsed, the host is healthy open again.
  const runningProbe = { ...pending, status: "running", updatedAt: iso(expiredAt + 6000) };
  const healthyAt = expiredAt + 1000 + 45_000;
  const healthy = evaluateElasticSchedule({
    now: healthyAt,
    hosts: [host("srv-a", { runningCount: 1, running: [{ weight: "heavy" }], sessions: [failed, runningProbe], signal: { sampledAt: healthyAt } })],
  }).hosts[0];
  assert.equal(healthy.elasticState, "open");
  assert.equal(healthy.admitted, true);

  // Failed half-open probe continues 45→90s sequence.
  const failedProbe = { ...pending, status: "error", updatedAt: iso(expiredAt + 6000), lastError: "429" };
  const again = deriveObservedHostFeedback([failed, failedProbe], expiredAt + 7000);
  assert.equal(again.consecutiveDegradations, 2);
  assert.equal(again.backoffMs, 90_000);
  assert.equal(again.backoffUntil, expiredAt + 6000 + 90_000);
  assert.equal(again.phase, "backing_off");
  // Slow initializing >15s degrades and blocks even with an otherwise open signal.
  const slowAt = T0 + 30_000;
  const slow = evaluateElasticSchedule({
    now: slowAt,
    hosts: [host("slow", { runningCount: 1, running: [{ weight: "light" }], sessions: [session("slow", "initializing", slowAt - 19_001)], signal: { sampledAt: slowAt } })],
  }).hosts[0];
  assert.equal(slow.elasticState, "backing_off");
  assert.match(slow.reason, /^退避中\(上次启动19s,剩45s\)$/);
});

test("R123/R178P3 scheduler: projected net-free-cores + net-free-memory score ranks a high-spec PC first; both absolute cores and post-buffer memory GB matter", () => {
  const now = T0 + 1000;
  const high = evaluateElasticSchedule({ now, hosts: [host("high", { signal: { sampledAt: now, cpuCores: 16, cpuAvg60s: 0.1, availMemMB: 32_768 } })] }).hosts[0];
  // pending heavy task buffer 1024MB is deducted: required=3072+1024=4096; netMem=(32768-4096)/1024=28.0
  assert.equal(high.requiredMemMB, 4096);
  assert.equal(high.netFreeMemGB, 28);
  // R178P3: the pending heavy task's 1 virtual core also enters projectedCpu60s (0.1 + 1/16 = 0.1625),
  // so netFreeCores = 16 × (1 - 0.1625) = 13.4 and score = 13.4 + 28 = 41.4.
  assert.equal(high.projectedCpu60s, 0.1625);
  assert.equal(high.netFreeCores, 13.4);
  assert.equal(high.score, 41.4);
  assert.equal(high.reason, "可承接(净余13.4核/28.0GB)");
  const low = evaluateElasticSchedule({ now, hosts: [host("low", { signal: { sampledAt: now, cpuCores: 4, cpuAvg60s: 0.2, availMemMB: 16_384 } })] }).hosts[0];
  assert.equal(low.netFreeMemGB, 12);
  assert.equal(low.projectedCpu60s, 0.45);
  assert.equal(low.netFreeCores, 2.2);
  assert.equal(low.score, 14.2);
  const both = evaluateElasticSchedule({
    now,
    hosts: [
      host("low", { signal: { sampledAt: now, cpuCores: 4, cpuAvg60s: 0.2, availMemMB: 16_384 } }),
      host("high", { signal: { sampledAt: now, cpuCores: 16, cpuAvg60s: 0.1, availMemMB: 32_768 } }),
    ],
  });
  assert.deepEqual(both.recommendedOrder.map((h) => h.serverId), ["high", "low"]);
  // More cores does not beat much more net memory: memory-heavy PC ranks first.
  const memory = evaluateElasticSchedule({
    now,
    hosts: [
      host("many-cores", { signal: { sampledAt: now, cpuCores: 16, cpuAvg60s: 0.1, availMemMB: 16_384 } }),
      host("many-gb", { signal: { sampledAt: now, cpuCores: 8, cpuAvg60s: 0.2, availMemMB: 32_768 } }),
    ],
  });
  assert.deepEqual(memory.recommendedOrder.map((h) => h.serverId), ["many-gb", "many-cores"]);
  assert.ok(memory.recommendedOrder[0].score > memory.recommendedOrder[1].score);
});

test("R123 scheduler: preferred host wins inside the light-load zone, spills over once over threshold, and requireLocal locks only the preferred host", () => {
  const now = T0 + 1000;
  const strong = host("srv-strong", { signal: { sampledAt: now, cpuCores: 16, cpuAvg60s: 0.1, availMemMB: 32_768 } });
  const preferredLight = host("srv-pref", { runningCount: 1, running: [{ weight: "light" }], signal: { sampledAt: now, cpuCores: 8, cpuAvg60s: 0.2, availMemMB: 32_768 } });
  const warm = evaluateElasticSchedule({ now, hosts: [strong, preferredLight], preferredServerId: "srv-pref" });
  assert.equal(warm.recommendedOrder[0].serverId, "srv-pref", "preferred wins inside light-load zone");
  assert.ok(warm.recommendedOrder[0].score < warm.recommendedOrder[1].score, "affinity can outrank raw score only inside zone");

  // Over threshold by runningCount (>1): spill to higher-score host.
  const preferredBusy = host("srv-pref", { runningCount: 2, running: [{ weight: "heavy" }, { weight: "heavy" }], signal: { sampledAt: now, cpuCores: 8, cpuAvg60s: 0.2, availMemMB: 32_768 } });
  const spilled = evaluateElasticSchedule({ now, hosts: [strong, preferredBusy], preferredServerId: "srv-pref" });
  assert.equal(spilled.recommendedOrder[0].serverId, "srv-strong");
  // Over threshold by CPU: <0.70 required even if the signal still says open.
  const preferredHot = host("srv-pref", { runningCount: 0, signal: { sampledAt: now, state: "open", cpuCores: 8, cpuAvg60s: 0.71, availMemMB: 32_768 } });
  const hot = evaluateElasticSchedule({ now, hosts: [strong, preferredHot], preferredServerId: "srv-pref" });
  assert.equal(hot.recommendedOrder[0].serverId, "srv-strong");

  // requireLocal locks only the preferred host; others stay observable but are blocked with reason.
  const locked = evaluateElasticSchedule({ now, hosts: [strong, preferredLight], preferredServerId: "srv-pref", requireLocal: true });
  assert.deepEqual(locked.recommendedOrder.map((h) => h.serverId), ["srv-pref"]);
  const blocked = locked.hosts.find((h) => h.serverId === "srv-strong");
  assert.equal(blocked.admitted, false);
  assert.equal(blocked.localBlocked, true);
  assert.equal(blocked.reason, "本地限制(非首选机)");
  // Preferred not admissible: no silent spill.
  const none = evaluateElasticSchedule({ now, hosts: [strong, host("srv-pref", { signal: { sampledAt: now, state: "full", cpuAvg60s: 0.9 } })], preferredServerId: "srv-pref", requireLocal: true });
  assert.equal(none.recommendedOrder.length, 0);
  assert.equal(none.hosts.find((h) => h.serverId === "srv-strong").admitted, false);
});

test("R123 scheduler: human-readable one-line summary and per-host reason codes cover every machine", () => {
  const now = T0 + 1000;
  const result = evaluateElasticSchedule({
    now,
    taskWeight: "light",
    hosts: [
      host("able", { label: "能接机", signal: { sampledAt: now, cpuCores: 8, cpuAvg60s: 0.2, availMemMB: 32_768 } }),
      host("full", { label: "满载机", signal: { sampledAt: now, state: "full", cpuAvg60s: 0.92 } }),
      host("off", { label: "离线机", online: false, telemetry: null }),
    ],
  });
  assert.equal(result.taskWeight, "light");
  assert.equal(result.recommendedOrder.length, 1);
  assert.match(result.summary, /^\[弹性调度\] 任务重量:light；推荐:1\.能接机\(可承接/);
  assert.match(result.summary, /能接机:/);
  assert.match(result.summary, /满载机:饱和中\(CPU 92%\)/);
  assert.match(result.summary, /离线机:离线/);
  assert.equal(result.summary.includes("\n"), false, "summary is one line");
  assert.equal(formatElasticScheduleLine(result), result.summary);
  for (const ev of result.hosts) {
    assert.equal(typeof result.reasonCodes[ev.serverId], "string");
    assert.ok(result.reasonCodes[ev.serverId].length > 0);
    assert.ok(ev.reason.length > 0);
  }
});
