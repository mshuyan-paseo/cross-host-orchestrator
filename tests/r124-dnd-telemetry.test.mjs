import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createHostTelemetryPublisher,
  hostTelemetrySignalSchema,
  buildHostTelemetrySignal,
} from "../server/host-telemetry.ts";
import { evaluateElasticSchedule } from "../server/elastic-scheduler.ts";
import {
  crossHostOrchestratorSettingsSchema,
  validateCrossHostSettingsDraft,
  DEFAULT_CROSS_HOST_SETTINGS,
} from "../shared/settings.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const T0 = 1_700_000_000_000;

function cpuSnapshot(busy, idle) {
  return [{ model: "test-cpu", speed: 1000, times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }];
}
function makeFeeder() {
  const counters = { busy: 100, idle: 900 };
  return {
    now: () => cpuSnapshot(counters.busy, counters.idle),
    add(busyDelta, idleDelta) { counters.busy += busyDelta; counters.idle += idleDelta; },
  };
}
function setupPublisher() {
  let now = T0;
  const feed = makeFeeder();
  const writes = [];
  const settingsRef = { value: { hostRole: "interactive", paused: false } };
  let memory = { availMemMB: 20_000, basis: "linux-memavailable", fallback: false };
  const transport = {
    async read() { return null; },
    async write(api, signal) {
      writes.push({ at: now, signal: structuredClone(signal) });
      return true;
    },
  };
  const publisher = createHostTelemetryPublisher({
    serverId: "srv-target",
    transport,
    now: () => now,
    sampleCpuTimes: () => feed.now(),
    sampleMemory: async () => memory,
    getActivity: () => ({ runningCount: 0 }),
    getSettings: () => settingsRef.value,
  });
  const step = async ({ deltaBusy = 30, deltaIdle = 70, advance = 15_000 } = {}) => {
    feed.add(deltaBusy, deltaIdle);
    now += advance;
    return publisher.sampleNow();
  };
  return { get now() { return now; }, advance: (ms) => { now += ms; }, feed, writes, settingsRef, publisher, step, setMemory: (next) => { memory = next; } };
}

test("R124 DND: one-click paused uses the existing settings.paused field (no parallel switch) and validates as a strict boolean", () => {
  assert.equal(DEFAULT_CROSS_HOST_SETTINGS.paused, false);
  assert.equal(crossHostOrchestratorSettingsSchema.parse({ paused: true }).paused, true);
  assert.equal(crossHostOrchestratorSettingsSchema.parse({ paused: false }).paused, false);
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ paused: "true" }).success, false);
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ paused: 1 }).success, false);
  assert.equal(crossHostOrchestratorSettingsSchema.safeParse({ paused: null }).success, false);
  const draft = validateCrossHostSettingsDraft({ enabled: true, paused: true });
  assert.equal(draft.errors, null);
  assert.equal(draft.values.paused, true);
  const off = validateCrossHostSettingsDraft({ enabled: true, paused: false });
  assert.equal(off.values.paused, false);
  assert.equal("doNotDisturb" in DEFAULT_CROSS_HOST_SETTINGS, false, "no parallel DND settings field may exist");
  const schemaKeys = Object.keys(crossHostOrchestratorSettingsSchema.shape);
  assert.equal(schemaKeys.filter((key) => /pause|disturb|dnd|accept/i.test(key)).join(","), "paused", "paused is the only DND/acceptance switch in the single schema");
});

test("R124 DND: enabling paused immediately publishes state:paused without waiting for the 15s sampling tick or 30s CPU dead-band, stays quiet on repeated saves, and unpausing resumes immediately", async () => {
  const h = setupPublisher();
  try {
    // Warm up and publish a normal open signal first.
    await h.publisher.sampleNow();
    for (let i = 0; i < 4; i++) await h.step();
    assert.equal(h.writes.length, 1, "baseline open signal published once after warm-up");
    assert.equal(h.writes[0].signal.state, "open");
    const publishedAtOpen = h.now;
    // Operator flips the one-click paused switch and the saved settings become ready at the SAME instant.
    h.settingsRef.value = { hostRole: "interactive", paused: true };
    const immediate = await h.publisher.onSettingsChanged();
    assert.equal(immediate.published, true, "paused publish must happen immediately, not on the next 15s tick");
    assert.equal(immediate.signal.state, "paused");
    assert.equal(h.publisher.state, "paused");
    assert.equal(h.publisher.lastPublished.state, "paused");
    assert.equal(h.writes.length, 2);
    assert.equal(h.writes[1].at, publishedAtOpen, "no clock advance was needed: state published at the same instant as the save");
    assert.equal(h.writes[1].signal.state, "paused");
    assert.equal(h.writes[1].signal.serverId, "srv-target");
    assert.equal(hostTelemetrySignalSchema.safeParse(h.writes[1].signal).success, true);
    assert.equal(immediate.decision.reasons.includes("state_changed"), true);
    // Repeated saves / callbacks while already paused are dead-band quiet (no metadata write storm).
    const repeated = await h.publisher.onSettingsChanged();
    assert.equal(repeated.published, false);
    await h.publisher.sampleNow();
    assert.equal(h.writes.length, 2, "no extra write while paused state is unchanged");
    // Still paused after one more normal sampling tick (state remains paused).
    h.feed.add(10, 90);
    h.advance(15_000);
    const tick = await h.publisher.sampleNow();
    assert.equal(tick.signal.state, "paused");
    assert.equal(tick.published, false, "no dead-band write inside the minimum publish interval while paused");
    assert.equal(h.writes.length, 2);
    // Unpause: saved settings ready -> immediate non-paused signal, engine can admit again.
    h.settingsRef.value = { hostRole: "interactive", paused: false };
    const resumed = await h.publisher.onSettingsChanged();
    assert.equal(resumed.published, true, "unpausing also takes effect immediately");
    assert.equal(resumed.signal.state, "open");
    assert.equal(h.publisher.state, "open");
    assert.equal(h.writes.length, 3);
    assert.equal(h.writes[2].signal.state, "open");
    assert.ok(h.writes[2].at >= h.writes[1].at);
    const schedule = evaluateElasticSchedule({
      now: h.now,
      hosts: [{ serverId: "srv-target", label: "target", online: true, reachable: true, status: "ok", runningCount: 0, telemetry: h.writes[2].signal }],
    });
    assert.equal(schedule.hosts[0].admitted, true, "after unpausing the fresh open signal admits tasks again");
  } finally {
    h.publisher.dispose();
  }
});

test("R124 DND: paused publishes immediately even during CPU warm-up (unknown baseline stays conservative, never open) and unpausing before ready publishes a conservative non-paused state", async () => {
  const h = setupPublisher();
  try {
    const baseline = await h.publisher.sampleNow();
    assert.equal(baseline.skippedReason, "cpu_warmup");
    assert.equal(h.writes.length, 0);
    h.settingsRef.value = { hostRole: "interactive", paused: true };
    const paused = await h.publisher.onSettingsChanged();
    assert.equal(paused.published, true, "paused bypasses warm-up silence because paused is never admissible");
    assert.equal(paused.signal.state, "paused");
    assert.equal(h.writes.length, 1);
    assert.equal(h.publisher.state, "paused");
    assert.equal(hostTelemetrySignalSchema.safeParse(paused.signal).success, true);
    assert.ok(paused.signal.cpuAvg60s >= 0 && paused.signal.cpuAvg60s <= 1);
    assert.notEqual(paused.signal.state, "open");
    assert.equal((await h.publisher.onSettingsChanged()).published, false, "already acknowledged paused is not rewritten");
    assert.equal(h.writes.length, 1);
    // Unpause while the 60s CPU average is still warming: must clear paused immediately but conservatively stay non-admittable.
    h.settingsRef.value = { hostRole: "interactive", paused: false };
    const resumed = await h.publisher.onSettingsChanged();
    assert.equal(resumed.published, true);
    assert.notEqual(resumed.signal.state, "paused");
    assert.notEqual(resumed.signal.state, "open", "unknown warm-up CPU baseline is never published as open");
    assert.equal(resumed.signal.state, "full");
    assert.equal(h.writes.length, 2);
    assert.equal(h.publisher.lastPublished.state, "full");
  } finally {
    h.publisher.dispose();
  }
});

test("R124 DND engine linkage: fresh paused signal is rejected as 勿扰中/admitted:false while running tasks and other healthy hosts are unaffected", () => {
  const pausedSignal = buildHostTelemetrySignal({
    serverId: "srv-paused", state: "paused", role: "interactive", cpuCores: 16, cpuAvg60s: 0.05, availMemMB: 30_000, sampledAt: T0, ttlMs: 90_000,
  });
  const openSignal = buildHostTelemetrySignal({
    serverId: "srv-open", state: "open", role: "interactive", cpuCores: 16, cpuAvg60s: 0.10, availMemMB: 30_000, sampledAt: T0, ttlMs: 90_000,
  });
  const schedule = evaluateElasticSchedule({
    now: T0 + 1000,
    hosts: [
      { serverId: "srv-paused", label: "勿扰机", online: true, reachable: true, status: "ok", runningCount: 1, running: [{ id: "existing-task", weight: "heavy" }], sessions: [{ id: "existing-task", status: "running", createdAt: T0 - 120_000, updatedAt: T0 - 1000 }], telemetry: pausedSignal },
      { serverId: "srv-open", label: "空闲机", online: true, reachable: true, status: "ok", runningCount: 0, telemetry: openSignal },
    ],
  });
  const paused = schedule.hosts.find((h) => h.serverId === "srv-paused");
  const open = schedule.hosts.find((h) => h.serverId === "srv-open");
  assert.equal(paused.elasticState, "paused");
  assert.equal(paused.admitted, false);
  assert.equal(paused.reason, "勿扰中");
  assert.equal(paused.runningCount, 1, "already-running task observation is untouched by DND");
  assert.equal(open.admitted, true);
  assert.deepEqual(schedule.recommendedOrder.map((h) => h.serverId), ["srv-open"]);
  // Expired paused signal degrades conservatively too; never becomes admissible by staleness.
  const staleSchedule = evaluateElasticSchedule({
    now: T0 + 90_001,
    hosts: [{ serverId: "srv-paused", label: "勿扰机", online: true, reachable: true, status: "ok", runningCount: 1, telemetry: pausedSignal }],
  });
  assert.equal(staleSchedule.hosts[0].admitted, false);
});

test("R124 DND wiring: index.server settings subscription and initial ready read poke the host telemetry publisher immediately, and the settings UI exposes the one-click paused switch", () => {
  const indexSource = readFileSync(join(root, "index.server.ts"), "utf8");
  assert.match(indexSource, /hostTelemetryPublisher\.onSettingsChanged\(\)/, "saved settings changes must immediately notify the telemetry publisher");
  assert.ok((indexSource.match(/hostTelemetryPublisher\.onSettingsChanged\(\)/g) ?? []).length >= 2, "both the subscribe callback and initial settings.read() ready path poke the publisher");
  const uiSource = readFileSync(join(root, "client", "settings.tsx"), "utf8");
  assert.match(uiSource, /label="勿扰 \/ 暂不接单"/);
  assert.match(uiSource, /paused/);
  assert.doesNotMatch(uiSource, /暂勿扰标志（paused）/, "the phase-1 placeholder label is replaced by the real one-click switch");
});
